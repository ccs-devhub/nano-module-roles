import type { RolesConfig } from './config.js';
import { memberLedger } from './ledger.js';
import { forgetMemberLedger } from './rule-runtime.js';
import type { SnapshotReason, SnapshotRole } from './snapshots.js';
import { updateSnapshotReason, writeSnapshot } from './snapshots.js';

import type { Client, NanoResult } from '@ccs-devhub/nano-core';
import {
  AuditAttributor,
  auditEntriesFetcher,
  err,
  getModuleLogger,
  ok
} from '@ccs-devhub/nano-core';

/**
 * R4, the leave pipeline: every departure writes one snapshot row
 * (history, restore_state pending for R3) and the member's ledger
 * rows leave with them (ledger = live state, snapshot = history).
 * Reason attribution never guesses: 'leave' by default, 'ban' from
 * the order-tolerant guildBanAdd marker, 'kick' from a fresh audit
 * entry, and 'unknown' FIRST-CLASS when the audit log cannot be
 * read. STRUCTURAL B1: only mod_roles_* tables are touched.
 */

const MODULE_NAME = 'roles';
const AUDIT_MEMBER_KICK = 20;
const AUDIT_MEMBER_BAN_ADD = 22;
const BAN_MARKER_WINDOW_MS = 10000;
const KICK_AUDIT_MAX_AGE_MS = 5000;

export interface LeaveMemberLike {
  id: string;
  partial?: boolean;
  guild: { id: string };
  roles?: {
    cache: {
      map<T>(
        cb: (role: { id: string; name: string; managed: boolean }) => T
      ): T[];
    };
  };
}

export interface BanLike {
  guild: { id: string };
  user: { id: string };
}

interface BanMarker {
  actor_id: string | null;
  at: number;
}

/* Module-owned state (PF4), cleared on disable (PF17). */
let bot_ref: Client | null = null;
let attributor: AuditAttributor | null = null;
const PENDING_BANS = new Map<string, BanMarker>();

export function initLeavePipeline(bot: Client): void {
  bot_ref = bot;
}

export function resetLeavePipeline(): void {
  bot_ref = null;
  attributor = null;
  PENDING_BANS.clear();
}

function pruneExpiredMarkers(now: number): void {
  for (const [_key, _marker] of PENDING_BANS.entries()) {
    if (now - _marker.at > BAN_MARKER_WINDOW_MS) {
      PENDING_BANS.delete(_key);
    }
  }
}

function takePendingBan(
  guild_id: string,
  user_id: string,
  now: number
): BanMarker | null {
  pruneExpiredMarkers(now);

  const KEY = `${guild_id}:${user_id}`;
  const MARKER = PENDING_BANS.get(KEY) ?? null;

  PENDING_BANS.delete(KEY);
  return MARKER;
}

async function banActor(
  bot: Client,
  guild_id: string,
  user_id: string
): Promise<string | null> {
  attributor ??= new AuditAttributor(auditEntriesFetcher(bot));

  const ENTRY = await attributor.attribute(
    guild_id,
    AUDIT_MEMBER_BAN_ADD,
    user_id
  );

  if (ENTRY.ok && ENTRY.data) {
    return ENTRY.data.executor_id;
  }
  return null;
}

/**
 * guildBanAdd, order-tolerant: when the leave snapshot already
 * exists (the remove event won the race) its reason is upserted to
 * 'ban'; otherwise a marker waits for the remove event, bounded by
 * the 10 s window.
 */
export async function handleBanAdd(
  bot: Client,
  ban: BanLike
): Promise<void> {
  const DATABASE = bot.services.database;

  if (!DATABASE) {
    return;
  }

  const GUILD_ID = ban.guild.id;
  const CONFIG = bot.services.guild_store
    .getGuildModuleConfig<RolesConfig>(GUILD_ID, MODULE_NAME);

  if (!CONFIG.enabled) {
    return;
  }

  const NOW = Date.now();
  const ACTOR = await banActor(bot, GUILD_ID, ban.user.id);
  const UPDATED = updateSnapshotReason(
    DATABASE.getDb(),
    GUILD_ID,
    ban.user.id,
    'ban',
    ACTOR,
    BAN_MARKER_WINDOW_MS,
    NOW
  );

  if (!UPDATED) {
    pruneExpiredMarkers(NOW);
    PENDING_BANS.set(`${GUILD_ID}:${ban.user.id}`, {
      actor_id: ACTOR,
      at: NOW,
    });
  }

  getModuleLogger(MODULE_NAME).info(
    { guild_id: GUILD_ID, user_id: ban.user.id, upserted: UPDATED },
    'Ban recorded for snapshot attribution'
  );
}

interface LeaveReason {
  reason: SnapshotReason;
  actor_id: string | null;
}

async function attributeLeave(
  bot: Client,
  guild_id: string,
  user_id: string,
  now: number
): Promise<LeaveReason> {
  const MARKER = takePendingBan(guild_id, user_id, now);

  if (MARKER) {
    return { reason: 'ban', actor_id: MARKER.actor_id };
  }

  attributor ??= new AuditAttributor(auditEntriesFetcher(bot));

  const KICK = await attributor.attribute(
    guild_id,
    AUDIT_MEMBER_KICK,
    user_id
  );

  if (!KICK.ok) {
    /* The audit log could not be read — say so, never guess. */
    return { reason: 'unknown', actor_id: null };
  }

  if (KICK.data && now - KICK.data.created_at <= KICK_AUDIT_MAX_AGE_MS) {
    return { reason: 'kick', actor_id: KICK.data.executor_id };
  }
  return { reason: 'leave', actor_id: null };
}

/**
 * guildMemberRemove: snapshot held roles minus @everyone with
 * managed roles INCLUDED but MARKED (honest history — B14 excludes
 * them at restore, not here). A partial member snapshots FROM THE
 * LEDGER with partial marked, unledgered roles honestly lost. The
 * ledger rows leave with the member afterwards.
 */
export async function handleMemberRemove(
  bot: Client,
  member: LeaveMemberLike
): Promise<void> {
  const DATABASE = bot.services.database;

  if (!DATABASE) {
    return;
  }

  const GUILD_ID = member.guild.id;
  const CONFIG = bot.services.guild_store
    .getGuildModuleConfig<RolesConfig>(GUILD_ID, MODULE_NAME);

  if (!CONFIG.enabled) {
    return;
  }

  const DB = DATABASE.getDb();
  const LIVE_ROLES = member.partial === true ? undefined : member.roles;
  const IS_PARTIAL = !LIVE_ROLES;
  const ROLES: SnapshotRole[] = LIVE_ROLES
    ? LIVE_ROLES.cache.map(
      (role: { id: string; name: string; managed: boolean }):
      SnapshotRole => {
        return { id: role.id, name: role.name, managed: role.managed };
      }
    ).filter((role: SnapshotRole): boolean => {
      return role.id !== GUILD_ID;
    })
    : memberLedger(DB, GUILD_ID, member.id).map(
      (row: { role_id: string }): SnapshotRole => {
        return { id: row.role_id, name: row.role_id, managed: false };
      }
    );

  const NOW = Date.now();
  const ATTRIBUTED = await attributeLeave(
    bot,
    GUILD_ID,
    member.id,
    NOW
  );

  writeSnapshot(DB, {
    guild_id: GUILD_ID,
    user_id: member.id,
    taken_at: NOW,
    roles: ROLES,
    reason: ATTRIBUTED.reason,
    actor_id: ATTRIBUTED.actor_id,
    partial: IS_PARTIAL,
    restore_state: 'pending',
  });

  const CLEARED = forgetMemberLedger(bot, GUILD_ID, member.id);

  getModuleLogger(MODULE_NAME).info(
    {
      guild_id: GUILD_ID,
      user_id: member.id,
      reason: ATTRIBUTED.reason,
      roles: ROLES.length,
      partial: IS_PARTIAL,
      ledger_cleared: CLEARED,
    },
    'Leave snapshot written'
  );
}

/**
 * The provides surface: a history snapshot of a member's CURRENT
 * roles (reason 'pre_sanction', restore_state 'none' — pure record,
 * R3 never restores from it). The moderation module calls this
 * before applying a sanction.
 */
export async function snapshotRoles(
  guild_id: string,
  user_id: string,
  actor_id?: string
): Promise<NanoResult<{ roles: number; taken_at: number }>> {
  const BOT = bot_ref;

  if (!BOT?.services.database) {
    return err('The roles module is not enabled.');
  }

  try {
    const GUILD = await BOT.guilds.fetch(guild_id);
    const MEMBER = await GUILD.members.fetch(user_id);
    const ROLES: SnapshotRole[] = MEMBER.roles.cache.map(
      (role: { id: string; name: string; managed: boolean }):
      SnapshotRole => {
        return { id: role.id, name: role.name, managed: role.managed };
      }
    ).filter((role: SnapshotRole): boolean => {
      return role.id !== guild_id;
    });
    const NOW = Date.now();

    writeSnapshot(BOT.services.database.getDb(), {
      guild_id,
      user_id,
      taken_at: NOW,
      roles: ROLES,
      reason: 'pre_sanction',
      actor_id: actor_id ?? null,
      partial: false,
      restore_state: 'none',
    });
    return ok({ roles: ROLES.length, taken_at: NOW });
  } catch (error: unknown) {
    return err(String(error));
  }
}
