import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Client } from 'discord.js';
import { afterEach, describe, expect, it } from 'vitest';

import type { ReconcileContext } from '@ccs-devhub/nano-core';
import { DatabaseService } from '@ccs-devhub/nano-core';
import { ROLES_SUPPRESSION } from '@modules/roles/apply-role-change.js';
import { ROLES_CONFIG_SCHEMA } from '@modules/roles/config.js';
import {
  memberLedger,
  recordGrants
} from '@modules/roles/ledger.js';
import { listPanels, upsertPanel } from '@modules/roles/panels.js';
import {
  DRIFT_ADOPTION_TASK,
  initReconcileTasks,
  JOIN_CATCHUP_TASK,
  MISSED_LEAVES_TASK,
  PANEL_DIFF_TASK,
  resetReconcileTasks
} from '@modules/roles/reconcile-tasks.js';
import { latestPendingSnapshot } from '@modules/roles/snapshots.js';

const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'migrations'
);
const GUILD_ID = 'g1';
const CHANNEL_ID = 'c1';
const MESSAGE_ID = 'm1';
const ROLE_A = '100000000000000401';
const ROLE_B = '100000000000000402';
const ENTRY_ROLE = '100000000000000403';
const MANAGED_ROLE = '100000000000000404';
const BOT_TOP = 9;
const DOWN_MS = 60000;
const OLD_JOIN_AGE_MS = 600000;

function openTemp(): DatabaseService {
  const ROOT = mkdtempSync(join(tmpdir(), 'nano-roles-tasks-'));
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

function makeContext(
  overrides: Partial<ReconcileContext['downtime']> = {}
): ReconcileContext {
  return {
    reason: 'boot',
    downtime: {
      last_alive_at: Date.now() - DOWN_MS,
      down_ms: DOWN_MS,
      first_boot: false,
      ...overrides,
    },
    guild_ids: [GUILD_ID],
  };
}

interface SetCall {
  user_id: string;
  target: string[];
}

interface MemberSetup {
  held: string[];
  joined_ago_ms?: number;
}

interface IdCollection {
  map<T>(callback: (role: { id: string }) => T): T[];
}

function idCollection(ids: string[]): IdCollection {
  return {
    map: <T>(callback: (role: { id: string }) => T): T[] => {
      return ids.map((id: string): T => {
        return callback({ id });
      });
    },
  };
}

interface ReactionSetup {
  emoji: { id: string | null; name: string | null };
  users: string[];
}

interface HarnessSetup {
  database: DatabaseService;
  config?: Record<string, unknown>;
  members?: Record<string, MemberSetup>;
  reactions?: ReactionSetup[];
  message_missing?: boolean;
  members_fetch_error?: boolean;
}

interface Harness {
  bot: Client;
  set_calls: SetCall[];
  dm_sent: string[];
  reaction_removals: string[];
}

function makeBot(setup: HarnessSetup): Harness {
  const SET_CALLS: SetCall[] = [];
  const DM_SENT: string[] = [];
  const REACTION_REMOVALS: string[] = [];
  const NOW = Date.now();
  const HELD = new Map<string, string[]>(
    Object.entries(setup.members ?? {}).map(
      ([user_id, member]: [string, MemberSetup]):
      [string, string[]] => {
        return [user_id, [...member.held]];
      }
    )
  );
  const MEMBERS = new Map(
    Object.entries(setup.members ?? {}).map(
      ([user_id, member]: [string, MemberSetup]): [string, {
        id: string;
        user: { bot: boolean; createdTimestamp: number };
        joinedTimestamp: number;
        roles: {
          cache: IdCollection;
          set(role_ids: string[]): Promise<{
            roles: { cache: IdCollection };
          }>;
        };
      }] => {
        return [user_id, {
          id: user_id,
          user: { bot: false, createdTimestamp: 0 },
          joinedTimestamp: NOW - (member.joined_ago_ms ?? 0),
          roles: {
            get cache(): IdCollection {
              return idCollection(HELD.get(user_id) ?? []);
            },
            set: async (role_ids: string[]): Promise<{
              roles: { cache: IdCollection };
            }> => {
              SET_CALLS.push({ user_id, target: role_ids });
              HELD.set(user_id, [...role_ids]);
              return { roles: { cache: idCollection(role_ids) } };
            },
          },
        }];
      }
    )
  );
  const REACTIONS = (setup.reactions ?? []).map(
    (reaction: ReactionSetup): {
      emoji: { id: string | null; name: string | null };
      users: {
        fetch(): Promise<{
          size: number;
          last(): { id: string } | undefined;
          map<T>(cb: (user: { id: string }) => T): T[];
        }>;
        remove(user_id: string): Promise<void>;
      };
    } => {
      return {
        emoji: reaction.emoji,
        users: {
          fetch: async (): Promise<{
            size: number;
            last(): { id: string } | undefined;
            map<T>(cb: (user: { id: string }) => T): T[];
          }> => {
            return {
              size: reaction.users.length,
              last: (): { id: string } | undefined => {
                return undefined;
              },
              map: <T>(cb: (user: { id: string }) => T): T[] => {
                return reaction.users.map((id: string): T => {
                  return cb({ id });
                });
              },
            };
          },
          remove: async (user_id: string): Promise<void> => {
            REACTION_REMOVALS.push(
              `${reaction.emoji.id ?? reaction.emoji.name}:${user_id}`
            );
          },
        },
      };
    }
  );
  const MESSAGE = {
    reactions: {
      cache: {
        values: (): IterableIterator<unknown> => {
          return REACTIONS.values();
        },
      },
      resolve: (emoji: string): unknown => {
        return REACTIONS.find(
          (reaction: { emoji: { id: string | null;
            name: string | null; }; }): boolean => {
            return reaction.emoji.id === emoji ||
              reaction.emoji.name === emoji;
          }
        ) ?? null;
      },
    },
  };
  const CHANNEL = {
    isTextBased: (): boolean => {
      return true;
    },
    messages: {
      fetch: async (): Promise<typeof MESSAGE> => {
        if (setup.message_missing) {
          throw new Error('Unknown Message');
        }
        return MESSAGE;
      },
    },
  };
  const ROLE_MAP = new Map(
    [ROLE_A, ROLE_B, ENTRY_ROLE, MANAGED_ROLE].map(
      (id: string): [string, {
        id: string;
        managed: boolean;
        position: number;
      }] => {
        return [id, {
          id,
          managed: id === MANAGED_ROLE,
          position: 1,
        }];
      }
    )
  );
  const GUILD = {
    id: GUILD_ID,
    roles: {
      cache: ROLE_MAP,
      fetch: async (id: string): Promise<unknown> => {
        return ROLE_MAP.get(id) ?? null;
      },
    },
    members: {
      fetch: async (id?: string): Promise<unknown> => {
        if (id === undefined) {
          if (setup.members_fetch_error) {
            throw new Error(
              'Request with opcode 8 was rate limited. ' +
              'Retry after 28 seconds.'
            );
          }
          return MEMBERS;
        }

        const MEMBER = MEMBERS.get(id);

        if (!MEMBER) {
          throw new Error('Unknown Member');
        }
        return MEMBER;
      },
      me: { roles: { highest: { position: BOT_TOP } } },
    },
    fetchAuditLogs: async (): Promise<{
      entries: Map<number, never>;
    }> => {
      return { entries: new Map<number, never>() };
    },
  };
  const CONFIG = ROLES_CONFIG_SCHEMA.parse(setup.config ?? {});
  const BOT = {
    user: { id: 'bot1' },
    nano: {
      getModuleApi: (): undefined => {
        return undefined;
      },
    },
    users: {
      fetch: async (): Promise<{
        send(payload: { content?: string } | string): Promise<{
          id: string;
        }>;
      }> => {
        return {
          send: async (
            payload: { content?: string } | string
          ): Promise<{ id: string }> => {
            DM_SENT.push(
              typeof payload === 'string'
                ? payload
                : payload.content ?? ''
            );
            return { id: 'dm1' };
          },
        };
      },
    },
    channels: {
      fetch: async (): Promise<typeof CHANNEL> => {
        return CHANNEL;
      },
    },
    guilds: {
      fetch: async (): Promise<typeof GUILD> => {
        return GUILD;
      },
    },
    services: {
      database: setup.database,
      scheduler: {
        scheduleOnce: (): { ok: true; data: string } => {
          return { ok: true, data: 'job' };
        },
      },
      guild_store: {
        getGuildModuleConfig: (): typeof CONFIG => {
          return CONFIG;
        },
      },
    },
  };
  return {
    bot: BOT as unknown as Client,
    set_calls: SET_CALLS,
    dm_sent: DM_SENT,
    reaction_removals: REACTION_REMOVALS,
  };
}

function insertPanel(
  service: DatabaseService,
  exclusive: boolean
): void {
  upsertPanel(service.getDb(), {
    guild_id: GUILD_ID,
    panel_id: 'picker',
    channel_id: CHANNEL_ID,
    message_id: MESSAGE_ID,
    surface: 'reaction',
    config_json: JSON.stringify({
      id: 'picker',
      surface: 'reaction',
      exclusive,
      max: null,
      gates: {
        min_account_age_days: 0,
        min_guild_tenure_minutes: 0,
        refuse_sanctioned: true,
      },
      map: [
        {
          role_id: ROLE_A,
          emoji_slot: 'apple',
          label: null,
          description: null,
        },
        {
          role_id: ROLE_B,
          emoji_slot: 'pear',
          label: null,
          description: null,
        },
      ],
    }),
    status: 'active',
    updated_at: 1,
  });
}

afterEach((): void => {
  ROLES_SUPPRESSION.clear();
  resetReconcileTasks();
});

describe('panel-diff task', (): void => {
  it('heals both directions and resolves exclusives without ' +
    'timestamps', async (): Promise<void> => {
    const SERVICE = openTemp();

    insertPanel(SERVICE, true);
    recordGrants(SERVICE.getDb(), [{
      guild_id: GUILD_ID,
      user_id: 'u2',
      role_id: ROLE_B,
      source: 'panel',
      granted_by: null,
      granted_at: 1,
    }]);

    const HARNESS = makeBot({
      database: SERVICE,
      members: {
        u1: { held: [] },
        u2: { held: [ROLE_B] },
        u3: { held: [] },
      },
      reactions: [
        {
          emoji: { id: null, name: 'apple' },
          users: ['u1', 'u3'],
        },
        {
          emoji: { id: null, name: 'pear' },
          users: ['u3'],
        },
      ],
    });

    initReconcileTasks(HARNESS.bot);

    const RESULT = await PANEL_DIFF_TASK.run(makeContext());

    expect(RESULT.ok).toBe(true);

    /* u3 held two mapped reactions: first map entry wins, the
       pear reaction is undone with a notice. */
    expect(HARNESS.reaction_removals).toEqual(['pear:u3']);
    expect(HARNESS.dm_sent).toHaveLength(1);

    /* u1 and u3 gain the apple role; u2's stale ledger row is
       revoked. */
    const LEDGER_U1 = memberLedger(SERVICE.getDb(), GUILD_ID, 'u1');
    const LEDGER_U3 = memberLedger(SERVICE.getDb(), GUILD_ID, 'u3');

    expect(LEDGER_U1.map((row: { role_id: string }): string => {
      return row.role_id;
    })).toEqual([ROLE_A]);
    expect(LEDGER_U3.map((row: { role_id: string }): string => {
      return row.role_id;
    })).toEqual([ROLE_A]);
    expect(memberLedger(SERVICE.getDb(), GUILD_ID, 'u2'))
      .toHaveLength(0);
    SERVICE.close();
  });

  it('marks a vanished panel message broken (B12)',
    async (): Promise<void> => {
      const SERVICE = openTemp();

      insertPanel(SERVICE, false);

      const HARNESS = makeBot({
        database: SERVICE,
        message_missing: true,
      });

      initReconcileTasks(HARNESS.bot);

      const RESULT = await PANEL_DIFF_TASK.run(makeContext());

      expect(RESULT.ok).toBe(true);
      expect(listPanels(SERVICE.getDb(), GUILD_ID)[0].status)
        .toBe('broken');
      SERVICE.close();
    });
});

describe('join-catchup task', (): void => {
  it('seeds silently on first boot', async (): Promise<void> => {
    const SERVICE = openTemp();
    const HARNESS = makeBot({
      database: SERVICE,
      config: { entry_role_id: ENTRY_ROLE },
      members: { u1: { held: [] } },
    });

    initReconcileTasks(HARNESS.bot);

    const RESULT = await JOIN_CATCHUP_TASK.run(makeContext({
      first_boot: true,
      last_alive_at: null,
      down_ms: null,
    }));

    expect(RESULT.ok).toBe(true);

    if (RESULT.ok) {
      expect(RESULT.data.fixed).toBe(0);
    }

    expect(HARNESS.set_calls).toHaveLength(0);
    SERVICE.close();
  });

  it('replays the join pipeline for downtime joiners',
    async (): Promise<void> => {
      const SERVICE = openTemp();
      const HARNESS = makeBot({
        database: SERVICE,
        config: { entry_role_id: ENTRY_ROLE },
        members: {
          u_new: { held: [] },
          u_old: { held: [], joined_ago_ms: OLD_JOIN_AGE_MS },
          u_ok: { held: [ENTRY_ROLE] },
        },
      });

      initReconcileTasks(HARNESS.bot);

      const RESULT = await JOIN_CATCHUP_TASK.run(makeContext());

      expect(RESULT.ok).toBe(true);

      if (RESULT.ok) {
        expect(RESULT.data.fixed).toBe(1);
      }

      expect(HARNESS.set_calls).toHaveLength(1);
      expect(HARNESS.set_calls[0].user_id).toBe('u_new');
      expect(HARNESS.set_calls[0].target).toEqual([ENTRY_ROLE]);
      SERVICE.close();
    });
});

describe('missed-leaves task', (): void => {
  it('snapshots gone members from the ledger and prunes the rows',
    async (): Promise<void> => {
      const SERVICE = openTemp();

      recordGrants(SERVICE.getDb(), [
        {
          guild_id: GUILD_ID,
          user_id: 'u_gone',
          role_id: ROLE_A,
          source: 'panel',
          granted_by: null,
          granted_at: 1,
        },
        {
          guild_id: GUILD_ID,
          user_id: 'u_here',
          role_id: ROLE_B,
          source: 'manual',
          granted_by: null,
          granted_at: 1,
        },
      ]);

      const HARNESS = makeBot({
        database: SERVICE,
        members: { u_here: { held: [ROLE_B] } },
      });

      initReconcileTasks(HARNESS.bot);

      const RESULT = await MISSED_LEAVES_TASK.run(makeContext());

      expect(RESULT.ok).toBe(true);

      if (RESULT.ok) {
        expect(RESULT.data.fixed).toBe(1);
        expect(RESULT.data.checked).toBe(1);
      }

      const SNAPSHOT = latestPendingSnapshot(
        SERVICE.getDb(),
        GUILD_ID,
        'u_gone'
      );

      expect(SNAPSHOT).not.toBeNull();
      expect(SNAPSHOT?.reason).toBe('unknown');
      expect(SNAPSHOT?.partial).toBe(1);
      expect(memberLedger(SERVICE.getDb(), GUILD_ID, 'u_gone'))
        .toHaveLength(0);
      expect(memberLedger(SERVICE.getDb(), GUILD_ID, 'u_here'))
        .toHaveLength(1);
      SERVICE.close();
    });
});

describe('drift-adoption task', (): void => {
  it('adopts unledgered holds and releases stale rows, DB only',
    async (): Promise<void> => {
      const SERVICE = openTemp();

      recordGrants(SERVICE.getDb(), [{
        guild_id: GUILD_ID,
        user_id: 'u1',
        role_id: ROLE_B,
        source: 'rule',
        granted_by: null,
        granted_at: 1,
      }]);

      const HARNESS = makeBot({
        database: SERVICE,
        members: { u1: { held: [ROLE_A, MANAGED_ROLE] } },
      });

      initReconcileTasks(HARNESS.bot);

      const RESULT = await DRIFT_ADOPTION_TASK.run(makeContext());

      expect(RESULT.ok).toBe(true);

      if (RESULT.ok) {
        expect(RESULT.data.fixed).toBe(1);
      }

      const ROWS = memberLedger(SERVICE.getDb(), GUILD_ID, 'u1');

      expect(ROWS).toHaveLength(1);
      expect(ROWS[0].role_id).toBe(ROLE_A);
      expect(ROWS[0].source).toBe('manual');
      expect(ROWS[0].granted_by).toBeNull();
      expect(HARNESS.set_calls).toHaveLength(0);
      SERVICE.close();
    });

  it('defers the guild when the member fetch is rate limited',
    async (): Promise<void> => {
      const SERVICE = openTemp();

      recordGrants(SERVICE.getDb(), [{
        guild_id: GUILD_ID,
        user_id: 'u1',
        role_id: ROLE_B,
        source: 'rule',
        granted_by: null,
        granted_at: 1,
      }]);

      const HARNESS = makeBot({
        database: SERVICE,
        members: { u1: { held: [ROLE_A] } },
        members_fetch_error: true,
      });

      initReconcileTasks(HARNESS.bot);

      const RESULT = await DRIFT_ADOPTION_TASK.run(makeContext());

      expect(RESULT.ok).toBe(true);

      if (RESULT.ok) {
        expect(RESULT.data.deferred).toBe(1);
        expect(RESULT.data.checked).toBe(0);
        expect(RESULT.data.fixed).toBe(0);
      }

      const ROWS = memberLedger(SERVICE.getDb(), GUILD_ID, 'u1');

      expect(ROWS).toHaveLength(1);
      expect(ROWS[0].role_id).toBe(ROLE_B);
      SERVICE.close();
    });
});
