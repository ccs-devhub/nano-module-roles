import { applyRoleChange } from './apply-role-change.js';
import type { RolesConfig } from './config.js';
import { TEXT_ROLES_MEMBER_FETCH_LIMITED } from './constants.js';
import { dividerDelta } from './dividers.js';
import { memberLedger } from './ledger.js';
import { fetchAllMembersSafe } from './member-fetch.js';
import { memberFacts } from './rule-runtime.js';
import { planRuleChanges } from './rules.js';

import type {
  Client,
  NanoReconcileTask,
  NanoResult,
  ReconcileContext,
  ReconcileReport
} from '@ccs-devhub/nano-core';
import { err, getModuleLogger, ok } from '@ccs-devhub/nano-core';

/**
 * R5, the full sweep: iterate a fetched-at-start id list, re-fetch
 * each member at action time, compute the FINAL desired set in one
 * pure pass (rules, then dividers on the post-rule set) and issue
 * AT MOST ONE PATCH per member through the shared write path. The
 * per-run write cap (PF13) keeps a drifted guild from saturating
 * the member-PATCH bucket; capped members are DEFERRED, visibly.
 * Dry-run returns the full diff with zero writes.
 */

const MODULE_NAME = 'roles';
const DEFAULT_MAX_WRITES = 100;

/* B3/A9: the full sweep registers as a reconcile task but never
   fires itself — boot and enable report deferred; the owner-gated
   manual pass (confirm + run-tag) is the trigger. */
let bot_ref: Client | null = null;

export function initSweep(bot: Client): void {
  bot_ref = bot;
}

export function resetSweep(): void {
  bot_ref = null;
}

export interface SweepMemberDiff {
  user_id: string;
  add: string[];
  remove: string[];
  blocked: { role_id: string; reason: string }[];
}

export interface SweepOptions {
  dry_run?: boolean;
  max_writes?: number;
}

export interface SweepReport extends ReconcileReport {
  diffs: SweepMemberDiff[];
}

interface LiveRoleView {
  permissions: { toArray(): string[] };
}

async function frameCheckedDividers(
  guild: {
    roles: { fetch(id: string): Promise<LiveRoleView | null> };
  },
  add: string[],
  blocked: { role_id: string; reason: string }[]
): Promise<string[]> {
  const SAFE: string[] = [];

  for (const _role_id of add) {
    let live: LiveRoleView | null;

    try {
      live = await guild.roles.fetch(_role_id);
    } catch {
      live = null;
    }

    if (!live) {
      blocked.push({ role_id: _role_id, reason: 'missing' });
      continue;
    }

    if (live.permissions.toArray().length > 0) {
      /* EX7: a divider carrying any permission is never granted. */
      blocked.push({ role_id: _role_id, reason: 'frame' });
      continue;
    }

    SAFE.push(_role_id);
  }
  return SAFE;
}

export async function sweepGuild(
  bot: Client,
  guild_id: string,
  options: SweepOptions = {}
): Promise<NanoResult<SweepReport>> {
  const DATABASE = bot.services.database;

  if (!DATABASE) {
    return err('The roles module needs the database service.');
  }

  const CONFIG = bot.services.guild_store
    .getGuildModuleConfig<RolesConfig>(guild_id, MODULE_NAME);
  const REPORT: SweepReport = {
    checked: 0,
    fixed: 0,
    skipped: 0,
    unrecoverable: 0,
    deferred: 0,
    diffs: [],
  };

  if (
    !CONFIG.enabled ||
    (CONFIG.rules.length === 0 && CONFIG.sections.length === 0)
  ) {
    return ok(REPORT);
  }

  const GUILD = await bot.guilds.fetch(guild_id);
  const MEMBERS = await fetchAllMembersSafe(GUILD);

  if (MEMBERS === null) {
    return err(TEXT_ROLES_MEMBER_FETCH_LIMITED);
  }
  /* The fetched-at-start id list; members are re-fetched at action
     time so a stale entry is a skip, never a wrong write. */
  const MEMBER_IDS = Array.from(MEMBERS.keys()) as string[];
  const NEEDS_LEVEL = CONFIG.rules.some(
    (rule: RolesConfig['rules'][number]): boolean => {
      return rule.when.kind === 'level_at_least';
    }
  );
  const MAX_WRITES = options.max_writes ?? DEFAULT_MAX_WRITES;
  let writes = 0;

  for (const _user_id of MEMBER_IDS) {
    try {
      await GUILD.members.fetch(_user_id);
    } catch {
      /* 10007: left since the list was fetched. */
      REPORT.skipped += 1;
      continue;
    }

    const FACTS = await memberFacts(bot, guild_id, _user_id, NEEDS_LEVEL);
    const SOURCES: Record<string, string> = {};

    for (const _row of memberLedger(
      DATABASE.getDb(),
      guild_id,
      _user_id
    )) {
      SOURCES[_row.role_id] = _row.source;
    }

    const PLAN = planRuleChanges(CONFIG.rules, FACTS, SOURCES);
    /* Dividers follow the POST-RULE set — one pure pass. */
    const FINAL_HELD = FACTS.role_ids
      .filter((role_id: string): boolean => {
        return !PLAN.remove.includes(role_id);
      })
      .concat(PLAN.add);
    const DIVIDERS = dividerDelta(CONFIG.sections, FINAL_HELD);
    const BLOCKED: { role_id: string; reason: string }[] = [];
    const DIVIDER_ADD = await frameCheckedDividers(
      GUILD,
      DIVIDERS.add,
      BLOCKED
    );
    const ADD = [...new Set([...PLAN.add, ...DIVIDER_ADD])];
    const REMOVE = [...new Set([...PLAN.remove, ...DIVIDERS.remove])];

    if (ADD.length === 0 && REMOVE.length === 0 &&
      BLOCKED.length === 0) {
      REPORT.checked += 1;
      continue;
    }

    const DIFF: SweepMemberDiff = {
      user_id: _user_id,
      add: ADD,
      remove: REMOVE,
      blocked: BLOCKED,
    };

    REPORT.diffs.push(DIFF);

    if (options.dry_run) {
      REPORT.checked += 1;
      continue;
    }

    if (ADD.length === 0 && REMOVE.length === 0) {
      REPORT.checked += 1;
      continue;
    }

    if (writes >= MAX_WRITES) {
      REPORT.deferred += 1;
      continue;
    }

    const RESULT = await applyRoleChange(
      bot,
      guild_id,
      _user_id,
      { add: ADD, remove: REMOVE },
      'rule',
      undefined,
      { skip_divider_resync: true }
    );

    if (!RESULT.ok) {
      REPORT.unrecoverable += 1;
      continue;
    }

    /* Unmanageable roles surface as refusals — reported, never
       silently skipped (N9). */
    for (const _refusal of RESULT.data.refused) {
      DIFF.blocked.push({
        role_id: _refusal.role_id,
        reason: _refusal.reason,
      });
    }

    writes += 1;
    REPORT.fixed += 1;
  }

  getModuleLogger(MODULE_NAME).info(
    {
      guild_id,
      checked: REPORT.checked,
      fixed: REPORT.fixed,
      skipped: REPORT.skipped,
      deferred: REPORT.deferred,
      dry_run: options.dry_run === true,
    },
    'Sweep pass finished'
  );
  return ok(REPORT);
}

export const ROLES_SWEEP_TASK: NanoReconcileTask = {
  id: 'full-sweep',
  description:
    'Full member sweep, rules and dividers converge to the desired ' +
    'set. Runs only on the manual owner pass.',
  run: async (
    context: ReconcileContext
  ): Promise<NanoResult<ReconcileReport>> => {
    if (context.reason !== 'manual') {
      /* B3: the first (and every) full run is owner-triggered via
         the confirmed manual reconcile — boot and enable defer. */
      return ok({
        checked: 0,
        fixed: 0,
        skipped: 0,
        unrecoverable: 0,
        deferred: context.guild_ids.length,
      });
    }

    const BOT = bot_ref;

    if (!BOT) {
      return err('The roles module is not enabled.');
    }

    const TOTAL: ReconcileReport = {
      checked: 0,
      fixed: 0,
      skipped: 0,
      unrecoverable: 0,
      deferred: 0,
    };

    for (const _guild_id of context.guild_ids) {
      const RESULT = await sweepGuild(BOT, _guild_id);

      if (!RESULT.ok) {
        TOTAL.unrecoverable += 1;
        continue;
      }

      TOTAL.checked += RESULT.data.checked;
      TOTAL.fixed += RESULT.data.fixed;
      TOTAL.skipped += RESULT.data.skipped;
      TOTAL.unrecoverable += RESULT.data.unrecoverable;
      TOTAL.deferred += RESULT.data.deferred;
    }
    return ok(TOTAL);
  },
};
