import type { RolesConfig } from './config.js';
import { TEXT_ROLES_PICK_EXCLUSIVE_RESOLVED } from './constants.js';
import { executePick } from './events.js';
import { handleMemberAdd } from './join-pipeline.js';
import {
  clearMemberLedger,
  ledgerMembers,
  memberLedger,
  recordGrants,
  removeGrants,
  roleLedger
} from './ledger.js';
import type { ResolvedPanel, ResolvedPanelEntry } from './panels.js';
import {
  listPanels,
  matchPanelEntry,
  parseResolvedPanel,
  setPanelStatus
} from './panels.js';
import { latestPendingSnapshot, writeSnapshot } from './snapshots.js';

import type {
  Client,
  NanoReconcileTask,
  NanoResult,
  ReconcileContext,
  ReconcileReport
} from '@ccs-devhub/nano-core';
import {
  auditEntriesFetcher,
  err,
  getModuleLogger,
  ok,
  removeUserReaction,
  sendMemberNotice
} from '@ccs-devhub/nano-core';

/**
 * The four catch-up tasks (the RECOVERABILITY REGISTER): state
 * diffs against Discord-now that heal through the SAME write paths
 * the live handlers use. Unlike the B3-gated full sweep these run
 * at every boot and enable — they are the downtime healers. Writes
 * per run are capped (PF13); the overflow defers visibly.
 */

const MODULE_NAME = 'roles';
const TASK_WRITE_CAP = 100;
const REACTION_PAGE = 100;
const AUDIT_MEMBER_KICK = 20;
const AUDIT_MEMBER_BAN_ADD = 22;
const CONFLICT_MINIMUM = 2;

/* Module-owned bot ref (ReconcileContext carries no client). */
let bot_ref: Client | null = null;

export function initReconcileTasks(bot: Client): void {
  bot_ref = bot;
}

export function resetReconcileTasks(): void {
  bot_ref = null;
}

function emptyReport(): ReconcileReport {
  return { checked: 0, fixed: 0, skipped: 0, unrecoverable: 0, deferred: 0 };
}

function guildConfig(bot: Client, guild_id: string): RolesConfig {
  return bot.services.guild_store
    .getGuildModuleConfig<RolesConfig>(guild_id, MODULE_NAME);
}

/**
 * Full member lists ride the gateway (opcode 8) and boot reconciles
 * several guilds back to back, so a gateway rate limit here is a
 * real outcome, not an exception: the guild defers to the next
 * reconcile pass instead of aborting the whole task.
 */
async function fetchAllMembersSafe<T>(
  guild: { id: string; members: { fetch(): Promise<T> } }
): Promise<T | null> {
  try {
    return await guild.members.fetch();
  } catch (error) {
    getModuleLogger(MODULE_NAME).warn(
      { guild_id: guild.id, err: error },
      'Member fetch failed or rate limited — guild deferred to the ' +
      'next reconcile pass'
    );
    return null;
  }
}

interface ReactionLikeView {
  emoji: { id: string | null; name: string | null };
  users: {
    fetch(options: { limit: number; after?: string }): Promise<{
      last(): { id: string } | undefined;
      size: number;
      map<T>(cb: (user: { id: string; bot?: boolean }) => T): T[];
    }>;
  };
}

interface PanelMessageView {
  reactions: {
    cache: { values(): IterableIterator<ReactionLikeView> };
  };
}

async function panelMessage(
  bot: Client,
  channel_id: string,
  message_id: string
): Promise<PanelMessageView | null> {
  try {
    const CHANNEL = await bot.channels.fetch(channel_id);

    if (!CHANNEL || !CHANNEL.isTextBased()) {
      return null;
    }
    return await CHANNEL.messages.fetch(message_id) as
      unknown as PanelMessageView;
  } catch {
    return null;
  }
}

/** Every reactor per mapped role, bot itself excluded, paginated. */
async function panelReactors(
  bot: Client,
  panel: ResolvedPanel,
  message: PanelMessageView
): Promise<Map<string, Set<string>>> {
  const REACTORS = new Map<string, Set<string>>();

  for (const _reaction of message.reactions.cache.values()) {
    const ENTRY = matchPanelEntry(panel, _reaction.emoji);

    if (!ENTRY) {
      continue;
    }

    const USERS = REACTORS.get(ENTRY.role_id) ?? new Set<string>();

    REACTORS.set(ENTRY.role_id, USERS);

    let after: string | undefined;

    for (;;) {
      const PAGE = await _reaction.users.fetch({
        limit: REACTION_PAGE,
        after,
      });

      PAGE.map((user: { id: string; bot?: boolean }): void => {
        if (user.id !== bot.user?.id) {
          USERS.add(user.id);
        }
      });

      if (PAGE.size < REACTION_PAGE) {
        break;
      }

      after = PAGE.last()?.id;

      if (!after) {
        break;
      }
    }
  }
  return REACTORS;
}

/**
 * Exclusive panels after downtime carry NO reaction timestamps, so
 * a member holding several mapped reactions resolves
 * DETERMINISTICALLY: the ledgered pick wins, else the first entry
 * in map order; every loser's reaction is undone with a notice.
 */
async function resolveExclusive(
  bot: Client,
  panel: ResolvedPanel,
  channel_id: string,
  message_id: string,
  reactors: Map<string, Set<string>>,
  ledgered: Map<string, Set<string>>
): Promise<number> {
  const BY_USER = new Map<string, string[]>();

  for (const _entry of panel.map) {
    for (const _user of reactors.get(_entry.role_id) ?? []) {
      const ROLES = BY_USER.get(_user) ?? [];

      ROLES.push(_entry.role_id);
      BY_USER.set(_user, ROLES);
    }
  }

  let undone = 0;

  for (const [_user, _roles] of BY_USER.entries()) {
    if (_roles.length < CONFLICT_MINIMUM) {
      continue;
    }

    const WINNER = _roles.find((role_id: string): boolean => {
      return ledgered.get(role_id)?.has(_user) === true;
    }) ?? _roles[0];

    for (const _loser of _roles) {
      if (_loser === WINNER) {
        continue;
      }

      const ENTRY = panel.map.find(
        (entry: ResolvedPanelEntry): boolean => {
          return entry.role_id === _loser;
        }
      );

      if (ENTRY?.emoji_slot) {
        await removeUserReaction(
          bot,
          channel_id,
          message_id,
          ENTRY.emoji_slot,
          _user
        );
      }

      reactors.get(_loser)?.delete(_user);
      undone += 1;
    }

    await sendMemberNotice(
      bot,
      _user,
      TEXT_ROLES_PICK_EXCLUSIVE_RESOLVED
    );
  }
  return undone;
}

/** (a) Panel reactions while down: diff reactions vs the ledger. */
export const PANEL_DIFF_TASK: NanoReconcileTask = {
  id: 'panel-diff',
  description:
    'Diffs live panel reactions against the ledger and heals both ' +
    'directions through the live pick path.',
  run: async (
    context: ReconcileContext
  ): Promise<NanoResult<ReconcileReport>> => {
    const BOT = bot_ref;

    if (!BOT?.services.database) {
      return err('The roles module is not enabled.');
    }

    const DB = BOT.services.database.getDb();
    const REPORT = emptyReport();
    let writes = 0;

    for (const _guild_id of context.guild_ids) {
      const CONFIG = guildConfig(BOT, _guild_id);

      if (!CONFIG.enabled) {
        continue;
      }

      const PANELS = listPanels(DB, _guild_id).filter(
        (row: { status: string; surface: string;
          message_id: string | null; }): boolean => {
          return row.status === 'active' &&
            row.surface === 'reaction' &&
            row.message_id !== null;
        }
      );

      for (const _row of PANELS) {
        const PARSED = parseResolvedPanel(_row.config_json);

        if (!PARSED.ok) {
          REPORT.unrecoverable += 1;
          continue;
        }

        const MESSAGE = await panelMessage(
          BOT,
          _row.channel_id,
          _row.message_id as string
        );

        if (!MESSAGE) {
          /* B12: a vanished message degrades, never hides. */
          setPanelStatus(
            DB,
            _guild_id,
            _row.panel_id,
            'broken',
            Date.now()
          );
          REPORT.fixed += 1;
          continue;
        }

        const REACTORS = await panelReactors(BOT, PARSED.data, MESSAGE);
        const LEDGERED = new Map<string, Set<string>>();

        for (const _entry of PARSED.data.map) {
          LEDGERED.set(_entry.role_id, new Set(
            roleLedger(DB, _guild_id, _entry.role_id)
              .filter((ledger_row: { source: string }): boolean => {
                return ledger_row.source === 'panel';
              })
              .map((ledger_row: { user_id: string }): string => {
                return ledger_row.user_id;
              })
          ));
        }

        if (PARSED.data.exclusive) {
          writes += await resolveExclusive(
            BOT,
            PARSED.data,
            _row.channel_id,
            _row.message_id as string,
            REACTORS,
            LEDGERED
          );
        }

        for (const _entry of PARSED.data.map) {
          const PRESENT = REACTORS.get(_entry.role_id) ?? new Set();
          const KNOWN = LEDGERED.get(_entry.role_id) ?? new Set();

          for (const _user of PRESENT) {
            if (KNOWN.has(_user)) {
              continue;
            }

            if (writes >= TASK_WRITE_CAP) {
              REPORT.deferred += 1;
              continue;
            }

            await executePick(
              BOT,
              _guild_id,
              _user,
              PARSED.data,
              _entry.role_id,
              'add',
              {
                channel_id: _row.channel_id,
                message_id: _row.message_id as string,
                emoji: _entry.emoji_slot ?? '',
              }
            );
            writes += 1;
            REPORT.fixed += 1;
          }

          for (const _user of KNOWN) {
            if (PRESENT.has(_user)) {
              continue;
            }

            if (writes >= TASK_WRITE_CAP) {
              REPORT.deferred += 1;
              continue;
            }

            await executePick(
              BOT,
              _guild_id,
              _user,
              PARSED.data,
              _entry.role_id,
              'remove',
              null
            );
            writes += 1;
            REPORT.fixed += 1;
          }
        }

        REPORT.checked += 1;
      }
    }
    return ok(REPORT);
  },
};

/** (b) Joins while down: a missed guildMemberAdd armed nothing. */
export const JOIN_CATCHUP_TASK: NanoReconcileTask = {
  id: 'join-catchup',
  description:
    'Replays the join pipeline for members who joined while the ' +
    'bot was down.',
  run: async (
    context: ReconcileContext
  ): Promise<NanoResult<ReconcileReport>> => {
    const BOT = bot_ref;

    if (!BOT?.services.database) {
      return err('The roles module is not enabled.');
    }

    const REPORT = emptyReport();

    /* DB2-5: no downtime ledger means SEED, never flood. */
    if (
      context.downtime.first_boot ||
      context.downtime.down_ms === null
    ) {
      return ok(REPORT);
    }

    const DB = BOT.services.database.getDb();
    const WINDOW_START = Date.now() - context.downtime.down_ms;
    let writes = 0;

    for (const _guild_id of context.guild_ids) {
      const CONFIG = guildConfig(BOT, _guild_id);

      if (!CONFIG.enabled) {
        continue;
      }

      const GUILD = await BOT.guilds.fetch(_guild_id);
      const MEMBERS = await fetchAllMembersSafe(GUILD);

      if (MEMBERS === null) {
        REPORT.deferred += 1;
        continue;
      }

      for (const _member of MEMBERS.values()) {
        if ((_member.joinedTimestamp ?? 0) < WINDOW_START) {
          continue;
        }

        const HELD = _member.roles.cache.map(
          (role: { id: string }): string => {
            return role.id;
          }
        );
        const NEEDS_RESTORE = CONFIG.restore.enabled &&
          latestPendingSnapshot(DB, _guild_id, _member.id) !== null;
        const NEEDS_ENTRY = CONFIG.entry_role_id !== null &&
          !HELD.includes(CONFIG.entry_role_id);

        if (!NEEDS_RESTORE && !NEEDS_ENTRY) {
          REPORT.checked += 1;
          continue;
        }

        if (writes >= TASK_WRITE_CAP) {
          REPORT.deferred += 1;
          continue;
        }

        await handleMemberAdd(BOT, {
          id: _member.id,
          guild: { id: _guild_id },
          roles: _member.roles,
        });
        writes += 1;
        REPORT.fixed += 1;
      }
    }
    return ok(REPORT);
  },
};

/** (c) Leaves while down: our ledger knows, Discord no longer does. */
export const MISSED_LEAVES_TASK: NanoReconcileTask = {
  id: 'missed-leaves',
  description:
    'Snapshots members who left while the bot was down from the ' +
    'ledger and releases their rows.',
  run: async (
    context: ReconcileContext
  ): Promise<NanoResult<ReconcileReport>> => {
    const BOT = bot_ref;

    if (!BOT?.services.database) {
      return err('The roles module is not enabled.');
    }

    const DB = BOT.services.database.getDb();
    const REPORT = emptyReport();

    for (const _guild_id of context.guild_ids) {
      const CONFIG = guildConfig(BOT, _guild_id);

      if (!CONFIG.enabled) {
        continue;
      }

      const GUILD = await BOT.guilds.fetch(_guild_id);
      let audit_entries: {
        type: number;
        target_id: string | null;
        executor_id: string | null;
        created_at: number;
      }[] | null = null;
      let audit_loaded = false;

      for (const _user_id of ledgerMembers(DB, _guild_id)) {
        try {
          await GUILD.members.fetch(_user_id);
          REPORT.checked += 1;
          continue;
        } catch {
          /* Gone — the missed leave this task exists for. */
        }

        if (!audit_loaded) {
          audit_loaded = true;

          const FETCHED = await auditEntriesFetcher(BOT)(_guild_id);

          audit_entries = FETCHED.ok ? FETCHED.data : null;
        }

        const SINCE = context.downtime.last_alive_at ?? 0;
        const ENTRY = audit_entries?.find(
          (entry: { type: number; target_id: string | null;
            created_at: number; }): boolean => {
            return (entry.type === AUDIT_MEMBER_KICK ||
              entry.type === AUDIT_MEMBER_BAN_ADD) &&
              entry.target_id === _user_id &&
              entry.created_at >= SINCE;
          }
        ) ?? null;
        let reason: 'ban' | 'kick' | 'unknown' = 'unknown';

        if (ENTRY) {
          reason = ENTRY.type === AUDIT_MEMBER_BAN_ADD
            ? 'ban'
            : 'kick';
        }
        const ROLES = memberLedger(DB, _guild_id, _user_id).map(
          (row: { role_id: string }): {
            id: string;
            name: string;
            managed: boolean;
          } => {
            return {
              id: row.role_id,
              name: row.role_id,
              managed: false,
            };
          }
        );

        /* The unledgered part is honestly lost — partial says so. */
        writeSnapshot(DB, {
          guild_id: _guild_id,
          user_id: _user_id,
          taken_at: Date.now(),
          roles: ROLES,
          reason,
          actor_id: ENTRY?.executor_id ?? null,
          partial: true,
          restore_state: 'pending',
        });
        clearMemberLedger(DB, _guild_id, _user_id);
        REPORT.fixed += 1;
      }
    }
    return ok(REPORT);
  },
};

/** (d) Manual changes while down: converge the ledger, DB only. */
export const DRIFT_ADOPTION_TASK: NanoReconcileTask = {
  id: 'drift-adoption',
  description:
    'Adopts held roles the ledger missed and releases stale rows ' +
    'for every member.',
  run: async (
    context: ReconcileContext
  ): Promise<NanoResult<ReconcileReport>> => {
    const BOT = bot_ref;

    if (!BOT?.services.database) {
      return err('The roles module is not enabled.');
    }

    const DB = BOT.services.database.getDb();
    const REPORT = emptyReport();

    for (const _guild_id of context.guild_ids) {
      const CONFIG = guildConfig(BOT, _guild_id);

      if (!CONFIG.enabled) {
        continue;
      }

      const GUILD = await BOT.guilds.fetch(_guild_id);
      const MEMBERS = await fetchAllMembersSafe(GUILD);

      if (MEMBERS === null) {
        REPORT.deferred += 1;
        continue;
      }

      for (const _member of MEMBERS.values()) {
        const HELD = _member.roles.cache.map(
          (role: { id: string }): string => {
            return role.id;
          }
        ).filter((role_id: string): boolean => {
          if (role_id === _guild_id) {
            return false;
          }

          const LIVE = GUILD.roles.cache.get(role_id) as
            { managed?: boolean } | undefined;
          return LIVE?.managed !== true;
        });
        const ROWS = memberLedger(DB, _guild_id, _member.id);
        const LEDGERED = ROWS.map(
          (row: { role_id: string }): string => {
            return row.role_id;
          }
        );
        const ADOPT = HELD.filter((role_id: string): boolean => {
          return !LEDGERED.includes(role_id);
        });
        const RELEASE = LEDGERED.filter(
          (role_id: string): boolean => {
            return !HELD.includes(role_id);
          }
        );

        if (ADOPT.length === 0 && RELEASE.length === 0) {
          REPORT.checked += 1;
          continue;
        }

        const NOW = Date.now();

        /* Boot-old drift has no attributable actor — first-class
           null, never a guess. Rule application stays with the
           events and the owner-run sweep (raid posture, PF13). */
        recordGrants(DB, ADOPT.map((role_id: string): {
          guild_id: string;
          user_id: string;
          role_id: string;
          source: 'manual';
          granted_by: null;
          granted_at: number;
        } => {
          return {
            guild_id: _guild_id,
            user_id: _member.id,
            role_id,
            source: 'manual',
            granted_by: null,
            granted_at: NOW,
          };
        }));
        removeGrants(DB, _guild_id, _member.id, RELEASE);
        REPORT.fixed += 1;
      }
    }

    getModuleLogger(MODULE_NAME).info(
      { fixed: REPORT.fixed, checked: REPORT.checked },
      'Drift adoption pass finished'
    );
    return ok(REPORT);
  },
};
