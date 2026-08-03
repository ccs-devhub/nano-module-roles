import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Client } from 'discord.js';
import { afterEach, describe, expect, it } from 'vitest';

import '@modules/roles/rule-runtime.js';

import { DatabaseService } from '@ccs-devhub/nano-core';
import {
  applyRoleChange,
  ROLES_SUPPRESSION
} from '@modules/roles/apply-role-change.js';
import type { RolesSection } from '@modules/roles/config.js';
import { ROLES_CONFIG_SCHEMA } from '@modules/roles/config.js';
import { resyncMemberDividers } from '@modules/roles/divider-runtime.js';
import {
  desiredDividers,
  dividerDelta
} from '@modules/roles/dividers.js';
import { memberLedger } from '@modules/roles/ledger.js';
import {
  ROLES_SWEEP_TASK,
  sweepGuild
} from '@modules/roles/reconcile-sweep.js';

const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'migrations'
);
const GUILD_ID = 'g1';
const BOT_TOP = 9;
const ROLE_A = '100000000000000301';
const ROLE_B = '100000000000000302';
const DIVIDER_A = '100000000000000311';
const DIVIDER_B = '100000000000000312';
const KEY_ROLE = '100000000000000321';
const DERIVED_ROLE = '100000000000000322';

function section(
  name: string,
  divider_role_id: string | null,
  role_ids: string[],
  klass: 'tag' | 'simple' = 'tag'
): RolesSection {
  return { name, divider_role_id, role_ids, class: klass };
}

function openTemp(): DatabaseService {
  const ROOT = mkdtempSync(join(tmpdir(), 'nano-roles-sweep-'));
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

interface SetCall {
  user_id: string;
  target: string[];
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

interface HarnessSetup {
  database: DatabaseService;
  config: Record<string, unknown>;
  members: Record<string, string[]>;
  role_perms?: Record<string, string[]>;
  members_fetch_error?: boolean;
}

function makeBot(
  setup: HarnessSetup
): { bot: Client; set_calls: SetCall[] } {
  const SET_CALLS: SetCall[] = [];
  const HELD = new Map<string, string[]>(
    Object.entries(setup.members)
  );
  const MEMBERS = new Map(
    Object.keys(setup.members).map((user_id: string): [string, {
      user: { bot: boolean };
      roles: {
        cache: IdCollection;
        set(role_ids: string[]): Promise<{
          roles: { cache: IdCollection };
        }>;
      };
    }] => {
      return [user_id, {
        user: { bot: false },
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
    })
  );
  const ALL_ROLE_IDS = new Set<string>();

  for (const _held of HELD.values()) {
    _held.forEach((id: string): void => {
      ALL_ROLE_IDS.add(id);
    });
  }

  [
    ROLE_A, ROLE_B, DIVIDER_A, DIVIDER_B, KEY_ROLE, DERIVED_ROLE,
  ].forEach((id: string): void => {
    ALL_ROLE_IDS.add(id);
  });

  const ROLE_MAP = new Map(
    Array.from(ALL_ROLE_IDS).map((id: string): [string, {
      id: string;
      managed: boolean;
      position: number;
      permissions: { toArray(): string[] };
    }] => {
      return [id, {
        id,
        managed: false,
        position: 1,
        permissions: {
          toArray: (): string[] => {
            return setup.role_perms?.[id] ?? [];
          },
        },
      }];
    })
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
              'Retry after 14 seconds.'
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
  };
  const CONFIG = ROLES_CONFIG_SCHEMA.parse(setup.config);
  const BOT = {
    user: { id: 'bot1' },
    nano: {
      getModuleApi: (): undefined => {
        return undefined;
      },
    },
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
  return { bot: BOT as unknown as Client, set_calls: SET_CALLS };
}

afterEach((): void => {
  ROLES_SUPPRESSION.clear();
});

describe('divider law v22 (pure)', (): void => {
  it('holds N-1 dividers, topmost tag section skipped', (): void => {
    const SECTIONS = [
      section('alpha', 'd1', ['a']),
      section('beta', 'd2', ['b']),
      section('gamma', 'd3', ['c']),
    ];

    expect(desiredDividers(SECTIONS, ['a', 'b', 'c']))
      .toEqual(['d2', 'd3']);
    expect(desiredDividers(SECTIONS, ['b', 'c'])).toEqual(['d3']);
    expect(desiredDividers(SECTIONS, ['c'])).toEqual([]);
    expect(desiredDividers(SECTIONS, [])).toEqual([]);
  });

  it('counts managed roles for membership (N9)', (): void => {
    const SECTIONS = [
      section('sponsors', 'd1', ['booster']),
      section('beta', 'd2', ['b']),
    ];

    /* The managed booster role IS membership — its section is the
       member's topmost, so only the lower divider is held. */
    expect(desiredDividers(SECTIONS, ['booster', 'b']))
      .toEqual(['d2']);
  });

  it('simple sections never claim the colour skip', (): void => {
    const SECTIONS = [
      section('machinery', 'd1', ['s'], 'simple'),
      section('beta', 'd2', ['b']),
    ];

    /* The tag section is the colour holder — ITS divider is the
       skipped one; the simple section keeps its separator. */
    expect(desiredDividers(SECTIONS, ['s', 'b'])).toEqual(['d1']);
    /* Only simple sections held: still N-1, topmost skipped. */
    expect(desiredDividers(SECTIONS, ['s'])).toEqual([]);
  });

  it('removes stale dividers including a held topmost', (): void => {
    const SECTIONS = [
      section('alpha', 'd1', ['a']),
      section('beta', 'd2', ['b']),
    ];
    const DELTA = dividerDelta(SECTIONS, ['a', 'b', 'd1']);

    expect(DELTA.add).toEqual(['d2']);
    expect(DELTA.remove).toEqual(['d1']);
  });
});

describe('queue reentry regression', (): void => {
  it('a matching rule cascade completes through the write path',
    async (): Promise<void> => {
      const SERVICE = openTemp();
      const { bot: BOT, set_calls: CALLS } = makeBot({
        database: SERVICE,
        config: {
          rules: [{
            when: { kind: 'holds_any', role_ids: [KEY_ROLE] },
            then: { action: 'grant', role_id: DERIVED_ROLE },
          }],
        },
        members: { u1: [] },
      });

      /* Before the box-7 restructure this awaited its own queue
         chain and hung forever. */
      const RESULT = await applyRoleChange(
        BOT,
        GUILD_ID,
        'u1',
        { add: [KEY_ROLE] },
        'manual',
        'mod1'
      );

      expect(RESULT.ok).toBe(true);
      expect(CALLS).toHaveLength(2);
      expect(CALLS[1].target).toContain(DERIVED_ROLE);

      const SOURCES = memberLedger(SERVICE.getDb(), GUILD_ID, 'u1')
        .map((row: { role_id: string; source: string }): string => {
          return `${row.role_id}:${row.source}`;
        })
        .sort();

      expect(SOURCES).toEqual([
        `${KEY_ROLE}:manual`,
        `${DERIVED_ROLE}:rule`,
      ]);
      SERVICE.close();
    });
});

describe('single-member divider resync', (): void => {
  it('corrects dividers and refuses a permission-carrying one (EX7)',
    async (): Promise<void> => {
      const SERVICE = openTemp();
      const SECTIONS_CONFIG = {
        sections: [
          {
            name: 'alpha',
            divider_role_id: DIVIDER_A,
            role_ids: [ROLE_A],
          },
          {
            name: 'beta',
            divider_role_id: DIVIDER_B,
            role_ids: [ROLE_B],
          },
        ],
      };
      const BROKEN = makeBot({
        database: SERVICE,
        config: SECTIONS_CONFIG,
        members: { u1: [ROLE_A, ROLE_B, DIVIDER_A] },
        role_perms: { [DIVIDER_B]: ['ManageGuild'] },
      });

      await resyncMemberDividers(BROKEN.bot, GUILD_ID, 'u1');

      /* The frame-violating divider is never granted; the wrongly
         held topmost divider still comes off. */
      expect(BROKEN.set_calls).toHaveLength(1);
      expect([...BROKEN.set_calls[0].target].sort())
        .toEqual([ROLE_A, ROLE_B].sort());

      const CLEAN = makeBot({
        database: SERVICE,
        config: SECTIONS_CONFIG,
        members: { u2: [ROLE_A, ROLE_B, DIVIDER_A] },
      });

      await resyncMemberDividers(CLEAN.bot, GUILD_ID, 'u2');

      expect(CLEAN.set_calls).toHaveLength(1);
      expect([...CLEAN.set_calls[0].target].sort())
        .toEqual([ROLE_A, ROLE_B, DIVIDER_B].sort());
      SERVICE.close();
    });
});

describe('sweepGuild', (): void => {
  const SWEEP_CONFIG = {
    rules: [{
      when: { kind: 'holds_any', role_ids: [KEY_ROLE] },
      then: { action: 'grant', role_id: DERIVED_ROLE },
    }],
    sections: [
      { name: 'alpha', divider_role_id: DIVIDER_A, role_ids: [ROLE_A] },
      { name: 'beta', divider_role_id: DIVIDER_B, role_ids: [ROLE_B] },
    ],
  };

  it('errs honestly when the member fetch is rate limited',
    async (): Promise<void> => {
      const SERVICE = openTemp();
      const { bot: BOT, set_calls: CALLS } = makeBot({
        database: SERVICE,
        config: SWEEP_CONFIG,
        members: { u1: [ROLE_A] },
        members_fetch_error: true,
      });

      const RESULT = await sweepGuild(BOT, GUILD_ID, {});

      expect(RESULT.ok).toBe(false);

      if (!RESULT.ok) {
        expect(RESULT.error).toContain('rate limiting');
      }

      expect(CALLS).toHaveLength(0);
      SERVICE.close();
    });

  it('dry run returns the full diff with zero writes',
    async (): Promise<void> => {
      const SERVICE = openTemp();
      const { bot: BOT, set_calls: CALLS } = makeBot({
        database: SERVICE,
        config: SWEEP_CONFIG,
        members: {
          u1: [ROLE_A, ROLE_B],
          u2: [KEY_ROLE],
        },
      });

      const RESULT = await sweepGuild(BOT, GUILD_ID, {
        dry_run: true,
      });

      expect(RESULT.ok).toBe(true);

      if (RESULT.ok) {
        expect(RESULT.data.diffs).toHaveLength(2);
        expect(RESULT.data.fixed).toBe(0);
        expect(RESULT.data.checked).toBe(2);

        const BY_USER = new Map(RESULT.data.diffs.map(
          (diff: { user_id: string; add: string[] }):
          [string, string[]] => {
            return [diff.user_id, diff.add];
          }
        ));

        expect(BY_USER.get('u1')).toEqual([DIVIDER_B]);
        expect(BY_USER.get('u2')).toEqual([DERIVED_ROLE]);
      }

      expect(CALLS).toHaveLength(0);
      SERVICE.close();
    });

  it('applies under the per-run write cap', async (): Promise<void> => {
    const SERVICE = openTemp();
    const { bot: BOT, set_calls: CALLS } = makeBot({
      database: SERVICE,
      config: SWEEP_CONFIG,
      members: {
        u1: [ROLE_A, ROLE_B],
        u2: [KEY_ROLE],
      },
    });

    const RESULT = await sweepGuild(BOT, GUILD_ID, { max_writes: 1 });

    expect(RESULT.ok).toBe(true);

    if (RESULT.ok) {
      expect(RESULT.data.fixed).toBe(1);
      expect(RESULT.data.deferred).toBe(1);
    }

    expect(CALLS).toHaveLength(1);
    SERVICE.close();
  });

  it('defers the reconcile task on boot (B3)',
    async (): Promise<void> => {
      const RESULT = await ROLES_SWEEP_TASK.run({
        reason: 'boot',
        downtime: {
          last_alive_at: null,
          down_ms: null,
          first_boot: true,
        },
        guild_ids: [GUILD_ID],
      });

      expect(RESULT.ok).toBe(true);

      if (RESULT.ok) {
        expect(RESULT.data.deferred).toBe(1);
        expect(RESULT.data.fixed).toBe(0);
      }
    });
});
