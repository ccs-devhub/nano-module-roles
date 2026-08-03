import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Client } from 'discord.js';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';

import { DatabaseService } from '@ccs-devhub/nano-core';
import { ROLES_CONFIG_SCHEMA } from '@modules/roles/config.js';
import {
  handleBanAdd,
  handleMemberRemove,
  initLeavePipeline,
  resetLeavePipeline,
  snapshotRoles
} from '@modules/roles/leave-pipeline.js';
import { memberLedger, recordGrants } from '@modules/roles/ledger.js';
import type { SnapshotRow } from '@modules/roles/snapshots.js';
import { parseSnapshotRoles } from '@modules/roles/snapshots.js';

const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'migrations'
);
const GUILD_ID = 'g1';
const USER_ID = 'u1';
const MOD_ID = 'mod9';
const AUDIT_KICK = 20;
const AUDIT_BAN_ADD = 22;
const STALE_KICK_AGE_MS = 60000;

interface AuditEntrySetup {
  action: number;
  target_id: string;
  executor_id: string;
  created_at: number;
}

interface CacheRole {
  id: string;
  name: string;
  managed: boolean;
}

interface RoleCache {
  map<T>(cb: (role: CacheRole) => T): T[];
}

function roleCache(roles: CacheRole[]): RoleCache {
  return {
    map: <T>(cb: (role: CacheRole) => T): T[] => {
      return roles.map(cb);
    },
  };
}

function openTemp(): DatabaseService {
  const ROOT = mkdtempSync(join(tmpdir(), 'nano-roles-leave-'));
  const RESULT = DatabaseService.open({ driver: 'sqlite' }, ROOT);

  if (!RESULT.ok) {
    throw new Error(RESULT.error);
  }

  const SERVICE = RESULT.data;
  const MIGRATED = SERVICE.runModuleMigrations('roles', MIGRATIONS_DIR);

  if (!MIGRATED.ok) {
    throw new Error(MIGRATED.error);
  }
  return SERVICE;
}

function allSnapshots(service: DatabaseService): SnapshotRow[] {
  return service.getDb().all(sql`
    SELECT guild_id, user_id, taken_at, roles_json, reason,
      actor_id, partial, restore_state, restored_at
    FROM mod_roles_snapshots
    ORDER BY taken_at ASC
  `) as SnapshotRow[];
}

interface HarnessSetup {
  database: DatabaseService;
  audit_entries?: AuditEntrySetup[];
  audit_broken?: boolean;
  member_roles?: CacheRole[];
}

function makeBot(setup: HarnessSetup): Client {
  const CONFIG = ROLES_CONFIG_SCHEMA.parse({});
  const GUILD = {
    id: GUILD_ID,
    members: {
      fetch: async (): Promise<{ roles: { cache: RoleCache } }> => {
        return {
          roles: { cache: roleCache(setup.member_roles ?? []) },
        };
      },
    },
    fetchAuditLogs: async (): Promise<{
      entries: Map<number, {
        action: number;
        targetId: string;
        executorId: string;
        reason: null;
        createdTimestamp: number;
      }>;
    }> => {
      if (setup.audit_broken) {
        throw new Error('Missing Access');
      }

      const ENTRIES = new Map(
        (setup.audit_entries ?? []).map(
          (entry: AuditEntrySetup, index: number): [number, {
            action: number;
            targetId: string;
            executorId: string;
            reason: null;
            createdTimestamp: number;
          }] => {
            return [index, {
              action: entry.action,
              targetId: entry.target_id,
              executorId: entry.executor_id,
              reason: null,
              createdTimestamp: entry.created_at,
            }];
          }
        )
      );
      return { entries: ENTRIES };
    },
  };
  const BOT = {
    guilds: {
      fetch: async (): Promise<typeof GUILD> => {
        return GUILD;
      },
    },
    services: {
      database: setup.database,
      guild_store: {
        getGuildModuleConfig: (): typeof CONFIG => {
          return CONFIG;
        },
      },
    },
  };
  return BOT as unknown as Client;
}

function leaver(roles: CacheRole[]): {
  id: string;
  guild: { id: string };
  roles: { cache: RoleCache };
} {
  return {
    id: USER_ID,
    guild: { id: GUILD_ID },
    roles: { cache: roleCache(roles) },
  };
}

afterEach((): void => {
  resetLeavePipeline();
});

describe('leave snapshot', (): void => {
  it('writes a pending snapshot with managed marked and clears ' +
    'the ledger', async (): Promise<void> => {
    const SERVICE = openTemp();

    recordGrants(SERVICE.getDb(), [{
      guild_id: GUILD_ID,
      user_id: USER_ID,
      role_id: 'a',
      source: 'panel',
      granted_by: null,
      granted_at: 1,
    }]);

    const BOT = makeBot({ database: SERVICE });

    await handleMemberRemove(BOT, leaver([
      { id: 'a', name: 'alpha', managed: false },
      { id: 'boost', name: 'booster', managed: true },
      { id: GUILD_ID, name: 'everyone', managed: false },
    ]));

    const ROWS = allSnapshots(SERVICE);

    expect(ROWS).toHaveLength(1);
    expect(ROWS[0].reason).toBe('leave');
    expect(ROWS[0].actor_id).toBeNull();
    expect(ROWS[0].partial).toBe(0);
    expect(ROWS[0].restore_state).toBe('pending');

    const ROLES = parseSnapshotRoles(ROWS[0].roles_json);

    expect(ROLES).toEqual([
      { id: 'a', name: 'alpha', managed: false },
      { id: 'boost', name: 'booster', managed: true },
    ]);
    expect(memberLedger(SERVICE.getDb(), GUILD_ID, USER_ID))
      .toHaveLength(0);
    SERVICE.close();
  });

  it('snapshots from the ledger when the member is partial',
    async (): Promise<void> => {
      const SERVICE = openTemp();

      recordGrants(SERVICE.getDb(), [{
        guild_id: GUILD_ID,
        user_id: USER_ID,
        role_id: 'a',
        source: 'rule',
        granted_by: null,
        granted_at: 1,
      }]);

      const BOT = makeBot({ database: SERVICE });

      await handleMemberRemove(BOT, {
        id: USER_ID,
        partial: true,
        guild: { id: GUILD_ID },
      });

      const ROWS = allSnapshots(SERVICE);

      expect(ROWS).toHaveLength(1);
      expect(ROWS[0].partial).toBe(1);
      expect(parseSnapshotRoles(ROWS[0].roles_json)).toEqual([
        { id: 'a', name: 'a', managed: false },
      ]);
      SERVICE.close();
    });
});

describe('reason attribution', (): void => {
  it('marks a kick from a fresh audit entry',
    async (): Promise<void> => {
      const SERVICE = openTemp();
      const BOT = makeBot({
        database: SERVICE,
        audit_entries: [{
          action: AUDIT_KICK,
          target_id: USER_ID,
          executor_id: MOD_ID,
          created_at: Date.now(),
        }],
      });

      await handleMemberRemove(BOT, leaver([]));

      const ROWS = allSnapshots(SERVICE);

      expect(ROWS[0].reason).toBe('kick');
      expect(ROWS[0].actor_id).toBe(MOD_ID);
      SERVICE.close();
    });

  it('ignores a stale kick entry and keeps leave',
    async (): Promise<void> => {
      const SERVICE = openTemp();
      const BOT = makeBot({
        database: SERVICE,
        audit_entries: [{
          action: AUDIT_KICK,
          target_id: USER_ID,
          executor_id: MOD_ID,
          created_at: Date.now() - STALE_KICK_AGE_MS,
        }],
      });

      await handleMemberRemove(BOT, leaver([]));

      expect(allSnapshots(SERVICE)[0].reason).toBe('leave');
      SERVICE.close();
    });

  it('records unknown first-class when the audit log is unreadable',
    async (): Promise<void> => {
      const SERVICE = openTemp();
      const BOT = makeBot({ database: SERVICE, audit_broken: true });

      await handleMemberRemove(BOT, leaver([]));

      const ROWS = allSnapshots(SERVICE);

      expect(ROWS[0].reason).toBe('unknown');
      expect(ROWS[0].actor_id).toBeNull();
      SERVICE.close();
    });

  it('marks a ban in either event order', async (): Promise<void> => {
    const SERVICE = openTemp();
    const BOT = makeBot({
      database: SERVICE,
      audit_entries: [{
        action: AUDIT_BAN_ADD,
        target_id: USER_ID,
        executor_id: MOD_ID,
        created_at: Date.now(),
      }],
    });

    /* Ban event FIRST: the marker waits for the remove event. */
    await handleBanAdd(BOT, {
      guild: { id: GUILD_ID },
      user: { id: USER_ID },
    });
    await handleMemberRemove(BOT, leaver([]));

    const FIRST = allSnapshots(SERVICE);

    expect(FIRST).toHaveLength(1);
    expect(FIRST[0].reason).toBe('ban');
    expect(FIRST[0].actor_id).toBe(MOD_ID);

    /* Remove event FIRST for another member state: the later ban
       upserts the row in place. */
    resetLeavePipeline();

    const OTHER = 'u2';

    await handleMemberRemove(BOT, {
      id: OTHER,
      guild: { id: GUILD_ID },
      roles: { cache: roleCache([]) },
    });

    expect(allSnapshots(SERVICE)[1].reason).toBe('leave');

    /* Fresh attributor so the second bot's audit entries are seen
       (the module-owned one caches per guild for its window). */
    resetLeavePipeline();

    const BOT_BAN = makeBot({
      database: SERVICE,
      audit_entries: [{
        action: AUDIT_BAN_ADD,
        target_id: OTHER,
        executor_id: MOD_ID,
        created_at: Date.now(),
      }],
    });

    await handleBanAdd(BOT_BAN, {
      guild: { id: GUILD_ID },
      user: { id: OTHER },
    });

    const SECOND = allSnapshots(SERVICE)[1];

    expect(SECOND.reason).toBe('ban');
    expect(SECOND.actor_id).toBe(MOD_ID);
    SERVICE.close();
  });
});

describe('snapshotRoles provides', (): void => {
  it('writes a pre-sanction history row that restore ignores',
    async (): Promise<void> => {
      const SERVICE = openTemp();
      const BOT = makeBot({
        database: SERVICE,
        member_roles: [
          { id: 'a', name: 'alpha', managed: false },
          { id: GUILD_ID, name: 'everyone', managed: false },
        ],
      });

      initLeavePipeline(BOT);

      const RESULT = await snapshotRoles(GUILD_ID, USER_ID, MOD_ID);

      expect(RESULT.ok).toBe(true);

      if (RESULT.ok) {
        expect(RESULT.data.roles).toBe(1);
      }

      const ROWS = allSnapshots(SERVICE);

      expect(ROWS).toHaveLength(1);
      expect(ROWS[0].reason).toBe('pre_sanction');
      expect(ROWS[0].actor_id).toBe(MOD_ID);
      expect(ROWS[0].restore_state).toBe('none');
      SERVICE.close();
    });

  it('errs honestly when the module is not enabled',
    async (): Promise<void> => {
      const RESULT = await snapshotRoles(GUILD_ID, USER_ID);

      expect(RESULT.ok).toBe(false);
    });
});
