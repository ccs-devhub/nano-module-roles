import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Client } from 'discord.js';
import { afterEach, describe, expect, it } from 'vitest';

import { DatabaseService } from '@ccs-devhub/nano-core';
import { ROLES_SUPPRESSION } from '@modules/roles/apply-role-change.js';
import { parseConfigValue } from '@modules/roles/command-admin.js';
import { ROLES_CONFIG_SCHEMA } from '@modules/roles/config.js';
import { memberLedger, recordGrants } from '@modules/roles/ledger.js';
import {
  getStoredRoles,
  grantRole,
  initProvides,
  isSanctioned,
  resetProvides,
  stripAll
} from '@modules/roles/provides.js';
import type { LiveRoleInfo } from '@modules/roles/sections.js';
import {
  detectSections,
  validateSections
} from '@modules/roles/sections.js';

const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'migrations'
);
const GUILD_ID = 'g1';
const USER_ID = 'u1';
const DIVIDER_COLOR = '#232428';
const ROLE_A = '100000000000000501';
const ROLE_B = '100000000000000502';
const SANCTION_ROLE = '100000000000000503';
const BOT_TOP = 9;
const SETTLE_VALUE = 90;

function role(
  id: string,
  name: string,
  position: number,
  color: string = '#ff0000',
  permissions: string[] = [],
  managed: boolean = false
): LiveRoleInfo {
  return { id, name, color, position, managed, permissions };
}

function openTemp(): DatabaseService {
  const ROOT = mkdtempSync(join(tmpdir(), 'nano-roles-prov-'));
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

interface IdCollection {
  map<T>(callback: (cb: { id: string }) => T): T[];
}

function idCollection(ids: string[]): IdCollection {
  return {
    map: <T>(callback: (cb: { id: string }) => T): T[] => {
      return ids.map((id: string): T => {
        return callback({ id });
      });
    },
  };
}

function makeBot(setup: {
  database: DatabaseService;
  held: string[];
  config?: Record<string, unknown>;
}): { bot: Client; set_calls: string[][] } {
  const SET_CALLS: string[][] = [];
  let held = [...setup.held];
  const MEMBER = {
    roles: {
      get cache(): IdCollection {
        return idCollection(held);
      },
      set: async (role_ids: string[]): Promise<{
        roles: { cache: IdCollection };
      }> => {
        SET_CALLS.push(role_ids);
        held = [...role_ids];
        return { roles: { cache: idCollection(held) } };
      },
    },
  };
  const ROLE_MAP = new Map(
    [ROLE_A, ROLE_B, SANCTION_ROLE].map((id: string): [string, {
      id: string;
      managed: boolean;
      position: number;
    }] => {
      return [id, { id, managed: false, position: 1 }];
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
      fetch: async (): Promise<typeof MEMBER> => {
        return MEMBER;
      },
      me: { roles: { highest: { position: BOT_TOP } } },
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
  resetProvides();
});

describe('section detector (read only)', (): void => {
  it('proposes sections from divider colored roles', (): void => {
    const REPORT = detectSections([
      role('top1', 'floating', 6),
      role('d1', 'alpha divider', 5, DIVIDER_COLOR),
      role('a1', 'alpha one', 4),
      role('a2', 'alpha two', 3, '#00ff00', [], true),
      role('d2', 'beta divider', 2, DIVIDER_COLOR, ['ManageGuild']),
      role('b1', 'beta one', 1),
    ], DIVIDER_COLOR);

    expect(REPORT.unsectioned).toEqual(['floating']);
    expect(REPORT.proposals).toHaveLength(2);
    expect(REPORT.proposals[0].divider_name).toBe('alpha divider');
    expect(REPORT.proposals[0].role_ids).toEqual(['a1', 'a2']);
    expect(REPORT.proposals[0].frame_clean).toBe(true);
    expect(REPORT.proposals[1].frame_clean).toBe(false);
  });
});

describe('section validator', (): void => {
  it('reports frame, order and existence violations', (): void => {
    const LIVE = new Map<string, LiveRoleInfo>([
      ['d1', role('d1', 'alpha divider', 5, DIVIDER_COLOR)],
      ['a1', role('a1', 'alpha one', 4)],
      ['d2', role(
        'd2',
        'beta divider',
        6,
        DIVIDER_COLOR,
        ['ManageGuild']
      )],
      ['b1', role('b1', 'beta one', 1)],
    ]);
    const VIOLATIONS = validateSections([
      {
        name: 'alpha',
        divider_role_id: 'd1',
        role_ids: ['a1'],
        class: 'tag',
      },
      {
        name: 'beta',
        divider_role_id: 'd2',
        role_ids: ['b1', 'gone'],
        class: 'tag',
      },
    ], LIVE);

    expect(VIOLATIONS).toContain(
      'Section beta divider carries permissions.'
    );
    expect(VIOLATIONS).toContain(
      'Section beta lists a role that no longer exists.'
    );
    expect(VIOLATIONS).toContain(
      'Sections alpha and beta are out of order against the live ' +
      'stack.'
    );

    const CLEAN = validateSections([
      {
        name: 'alpha',
        divider_role_id: 'd1',
        role_ids: ['a1'],
        class: 'tag',
      },
    ], LIVE);

    expect(CLEAN).toEqual([]);
  });
});

describe('config value parsing (tier one)', (): void => {
  it('parses each key shape and refuses misfits', (): void => {
    expect(parseConfigValue('enabled', 'true').value).toBe(true);
    expect(parseConfigValue('enabled', 'sí').ok).toBe(false);
    expect(parseConfigValue('entry_role_id', 'none').value)
      .toBeNull();
    expect(
      parseConfigValue('entry_role_id', `<@&${ROLE_A}>`).value
    ).toBe(ROLE_A);
    expect(parseConfigValue('entry_role_id', 'abc').ok).toBe(false);
    expect(parseConfigValue('divider_color', '#232428').ok)
      .toBe(true);
    expect(parseConfigValue('divider_color', 'gray').ok).toBe(false);
    expect(
      parseConfigValue(
        'restore.settle_window_s',
        String(SETTLE_VALUE)
      ).value
    ).toBe(SETTLE_VALUE);
    expect(parseConfigValue('restore.max_rearms', '-1').ok)
      .toBe(false);
    expect(parseConfigValue('restore.notice', 'none').value)
      .toBeNull();
    expect(parseConfigValue('restore.notice', 'Back, {dropped}.').ok)
      .toBe(true);
  });
});

describe('provides', (): void => {
  it('errs honestly while the module is not enabled',
    async (): Promise<void> => {
      const RESULT = await getStoredRoles(GUILD_ID, USER_ID);

      expect(RESULT.ok).toBe(false);
    });

  it('reads, grants and strips through the shared write path',
    async (): Promise<void> => {
      const SERVICE = openTemp();
      /* ROLE_B is held AND ledgered so the strip removes both. */
      const HARNESS = makeBot({ database: SERVICE, held: [ROLE_B] });

      initProvides(HARNESS.bot);

      const GRANTED = await grantRole(
        GUILD_ID,
        USER_ID,
        ROLE_A,
        'mod1'
      );

      expect(GRANTED.ok).toBe(true);

      const STORED = await getStoredRoles(GUILD_ID, USER_ID);

      expect(STORED.ok).toBe(true);

      if (STORED.ok) {
        expect(STORED.data.roles).toHaveLength(1);
        expect(STORED.data.roles[0].role_id).toBe(ROLE_A);
        expect(STORED.data.roles[0].granted_by).toBe('mod1');
      }

      recordGrants(SERVICE.getDb(), [{
        guild_id: GUILD_ID,
        user_id: USER_ID,
        role_id: ROLE_B,
        source: 'rule',
        granted_by: null,
        granted_at: 1,
      }]);

      const STRIPPED = await stripAll(GUILD_ID, USER_ID, 'mod1');

      expect(STRIPPED.ok).toBe(true);
      expect(memberLedger(SERVICE.getDb(), GUILD_ID, USER_ID))
        .toHaveLength(0);
      SERVICE.close();
    });

  it('answers sanction state from held roles',
    async (): Promise<void> => {
      const SERVICE = openTemp();
      const HARNESS = makeBot({
        database: SERVICE,
        held: [SANCTION_ROLE],
        config: { sanction_roles: [SANCTION_ROLE] },
      });

      initProvides(HARNESS.bot);

      const RESULT = await isSanctioned(GUILD_ID, USER_ID);

      expect(RESULT.ok).toBe(true);

      if (RESULT.ok) {
        expect(RESULT.data.sanctioned).toBe(true);
      }
      SERVICE.close();
    });
});
