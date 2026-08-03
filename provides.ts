import type { RoleChangeReport } from './apply-role-change.js';
import { applyRoleChange } from './apply-role-change.js';
import type { RolesConfig } from './config.js';
import { resyncMemberDividers } from './divider-runtime.js';
import { activeSanctions, runRestore } from './join-pipeline.js';
import type { LedgerRow } from './ledger.js';
import { memberLedger } from './ledger.js';
import { latestPendingSnapshot } from './snapshots.js';

import type { Client, NanoResult } from '@ccs-devhub/nano-core';
import { err, ok } from '@ccs-devhub/nano-core';

/**
 * The provides surface beyond snapshotRoles: plain ids in, plain
 * JSON out, NanoResult everywhere. Other modules resolve this API
 * lazily via getModuleApi('roles') — never captured at enable.
 */

const MODULE_NAME = 'roles';

let bot_ref: Client | null = null;

export function initProvides(bot: Client): void {
  bot_ref = bot;
}

export function resetProvides(): void {
  bot_ref = null;
}

function requireBot(): NanoResult<Client> {
  if (!bot_ref?.services.database) {
    return err('The roles module is not enabled.');
  }
  return ok(bot_ref);
}

export interface StoredRole {
  role_id: string;
  source: string;
  granted_by: string | null;
  granted_at: number;
}

/** The member's live ledger, plain rows. */
export async function getStoredRoles(
  guild_id: string,
  user_id: string
): Promise<NanoResult<{ roles: StoredRole[] }>> {
  const BOT = requireBot();

  if (!BOT.ok) {
    return BOT;
  }

  const DATABASE = BOT.data.services.database;

  if (!DATABASE) {
    return err('The roles module is not enabled.');
  }

  const ROWS = memberLedger(DATABASE.getDb(), guild_id, user_id).map(
    (row: LedgerRow): StoredRole => {
      return {
        role_id: row.role_id,
        source: row.source,
        granted_by: row.granted_by,
        granted_at: row.granted_at,
      };
    }
  );
  return ok({ roles: ROWS });
}

/** Execute a pending rejoin restore now (the R3 path, no settle). */
export async function restoreRoles(
  guild_id: string,
  user_id: string
): Promise<NanoResult<{ had_snapshot: boolean; completed: boolean }>> {
  const BOT = requireBot();

  if (!BOT.ok) {
    return BOT;
  }

  const DATABASE = BOT.data.services.database;

  if (!DATABASE) {
    return err('The roles module is not enabled.');
  }

  const DB = DATABASE.getDb();

  if (!latestPendingSnapshot(DB, guild_id, user_id)) {
    return ok({ had_snapshot: false, completed: false });
  }

  await runRestore(BOT.data, {
    guild_id,
    user_id,
    rearms_left: 0,
    seen: null,
  });
  return ok({
    had_snapshot: true,
    completed: latestPendingSnapshot(DB, guild_id, user_id) === null,
  });
}

/** Moderation seam: sanction roles pass their own refusal. */
export async function applySanctionRoles(
  guild_id: string,
  user_id: string,
  role_ids: string[],
  actor_id?: string
): Promise<NanoResult<RoleChangeReport>> {
  const BOT = requireBot();

  if (!BOT.ok) {
    return BOT;
  }
  return applyRoleChange(
    BOT.data,
    guild_id,
    user_id,
    { add: role_ids },
    'manual',
    actor_id,
    { allow_sanctions: role_ids }
  );
}

/** Remove every ledgered role (the owner-gated strip tool). */
export async function stripAll(
  guild_id: string,
  user_id: string,
  actor_id?: string
): Promise<NanoResult<RoleChangeReport>> {
  const BOT = requireBot();

  if (!BOT.ok) {
    return BOT;
  }

  const DATABASE = BOT.data.services.database;

  if (!DATABASE) {
    return err('The roles module is not enabled.');
  }

  const ROLE_IDS = memberLedger(
    DATABASE.getDb(),
    guild_id,
    user_id
  ).map((row: LedgerRow): string => {
    return row.role_id;
  });
  return applyRoleChange(
    BOT.data,
    guild_id,
    user_id,
    { remove: ROLE_IDS },
    'manual',
    actor_id
  );
}

/** DIVIDER LAW v22 for one member, on demand. */
export async function syncDividers(
  guild_id: string,
  user_id: string
): Promise<NanoResult<{ synced: boolean }>> {
  const BOT = requireBot();

  if (!BOT.ok) {
    return BOT;
  }

  await resyncMemberDividers(BOT.data, guild_id, user_id);
  return ok({ synced: true });
}

/** Sanction state: configured sanction roles held, or an active
    sanction reported by the moderation module. */
export async function isSanctioned(
  guild_id: string,
  user_id: string
): Promise<NanoResult<{ sanctioned: boolean }>> {
  const BOT = requireBot();

  if (!BOT.ok) {
    return BOT;
  }

  const CONFIG = BOT.data.services.guild_store
    .getGuildModuleConfig<RolesConfig>(guild_id, MODULE_NAME);

  try {
    const GUILD = await BOT.data.guilds.fetch(guild_id);
    const MEMBER = await GUILD.members.fetch(user_id);
    const HELD = MEMBER.roles.cache.map(
      (role: { id: string }): string => {
        return role.id;
      }
    );

    if (HELD.some((role_id: string): boolean => {
      return CONFIG.sanction_roles.includes(role_id);
    })) {
      return ok({ sanctioned: true });
    }
  } catch {
    /* Member unreadable — fall through to the seam. */
  }

  const ACTIVE = await activeSanctions(BOT.data, guild_id, user_id);
  return ok({ sanctioned: ACTIVE.length > 0 });
}

/** One grant through the shared write path, source manual. */
export async function grantRole(
  guild_id: string,
  user_id: string,
  role_id: string,
  actor_id?: string
): Promise<NanoResult<RoleChangeReport>> {
  const BOT = requireBot();

  if (!BOT.ok) {
    return BOT;
  }
  return applyRoleChange(
    BOT.data,
    guild_id,
    user_id,
    { add: [role_id] },
    'manual',
    actor_id
  );
}

/** One revoke through the shared write path, source manual. */
export async function revokeRole(
  guild_id: string,
  user_id: string,
  role_id: string,
  actor_id?: string
): Promise<NanoResult<RoleChangeReport>> {
  const BOT = requireBot();

  if (!BOT.ok) {
    return BOT;
  }
  return applyRoleChange(
    BOT.data,
    guild_id,
    user_id,
    { remove: [role_id] },
    'manual',
    actor_id
  );
}
