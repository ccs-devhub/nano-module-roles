import type { RolesConfig } from './config.js';
import {
  ROLES_VERSION,
  TEXT_ROLES_CARD_TITLE_CONFIG,
  TEXT_ROLES_CARD_TITLE_DETECT,
  TEXT_ROLES_CARD_TITLE_INSPECT,
  TEXT_ROLES_CARD_TITLE_PANELS,
  TEXT_ROLES_CARD_TITLE_RESTORE,
  TEXT_ROLES_CARD_TITLE_SECTIONS,
  TEXT_ROLES_CARD_TITLE_SYNC,
  TEXT_ROLES_CARD_TITLE_VALIDATE,
  TEXT_ROLES_CONFIG_BAD_VALUE,
  TEXT_ROLES_CONFIG_CONFIRM,
  TEXT_ROLES_CONFIG_OPS_KEY,
  TEXT_ROLES_CONFIG_SET,
  TEXT_ROLES_DETECT_INTRO,
  TEXT_ROLES_DETECT_NONE,
  TEXT_ROLES_GUILD_ONLY,
  TEXT_ROLES_INSPECT_EMPTY,
  TEXT_ROLES_MEMBER_FETCH_LIMITED,
  TEXT_ROLES_PANEL_NONE,
  TEXT_ROLES_PANEL_PUBLISHED,
  TEXT_ROLES_PANEL_REFRESHED,
  TEXT_ROLES_PANEL_UNKNOWN,
  TEXT_ROLES_RESTORE_CONFIRM,
  TEXT_ROLES_RESTORE_DONE,
  TEXT_ROLES_RESTORE_NOTHING,
  TEXT_ROLES_RESTORE_STUCK,
  TEXT_ROLES_SECTIONS_NONE,
  TEXT_ROLES_SECTIONS_VALID,
  TEXT_ROLES_SYNC_CONFIRM,
  TEXT_ROLES_SYNC_DONE,
  TEXT_ROLES_SYNC_SUMMARY
} from './constants.js';
import { resyncMemberDividers } from './divider-runtime.js';
import { runRestore } from './join-pipeline.js';
import { memberLedger } from './ledger.js';
import { fetchAllMembersSafe } from './member-fetch.js';
import { publishPanel, refreshPanel } from './panel-engine.js';
import type { PanelRow } from './panels.js';
import { listPanels } from './panels.js';
import type { LiveRoleInfo } from './sections.js';
import { detectSections, validateSections } from './sections.js';
import { latestPendingSnapshot } from './snapshots.js';

import type {
  ChatInputCommandInteraction,
  EmbedFieldSpec,
  Guild,
  NanoResult
} from '@ccs-devhub/nano-core';
import {
  buildEmbed,
  confirmFlow,
  fillSlots,
  gridFields,
  moduleFooter,
  roleMention,
  TEXT_CONFIRM_CANCELLED,
  userMention
} from '@ccs-devhub/nano-core';

/**
 * The admin surfaces of /roles (box 9): panels, sections, dividers,
 * inspection, manual restore and the tier-1 settings. GR-L2 holds
 * everywhere — the guild is always the interaction's own, never an
 * input. Destructive paths confirm first (GR16).
 */

const MODULE_NAME = 'roles';
const SYNC_WRITE_CAP = 100;
const LIST_FIELD_CAP = 10;

/* The C6 tier map, flattened to the keys /roles config may touch.
   Everything else is operations owned and refused here. */
const DISCORD_KEYS = [
  'enabled',
  'entry_role_id',
  'divider_color',
  'restore.enabled',
  'restore.settle_window_s',
  'restore.max_rearms',
  'restore.notice',
] as const;

export type DiscordConfigKey = (typeof DISCORD_KEYS)[number];

export function discordConfigKeys(): readonly string[] {
  return DISCORD_KEYS;
}

function card(
  interaction: ChatInputCommandInteraction,
  title: string,
  description: string,
  fields?: EmbedFieldSpec[]
): { embeds: unknown[]; content: null } {
  return {
    content: null,
    embeds: [buildEmbed({
      title,
      description,
      thumbnail_url: interaction.client.user?.displayAvatarURL(),
      footer_text: moduleFooter(MODULE_NAME, ROLES_VERSION),
      fields: fields ? gridFields(fields) : undefined,
    })],
  };
}

function guildConfig(
  interaction: ChatInputCommandInteraction,
  guild_id: string
): RolesConfig {
  return interaction.client.services.guild_store
    .getGuildModuleConfig<RolesConfig>(guild_id, MODULE_NAME);
}

async function liveRoleInfos(guild: Guild): Promise<LiveRoleInfo[]> {
  const ROLES = await guild.roles.fetch();
  return Array.from(ROLES.values())
    .filter((role: { id: string }): boolean => {
      return role.id !== guild.id;
    })
    .map((role: {
      id: string;
      name: string;
      hexColor: string;
      position: number;
      managed: boolean;
      permissions: { toArray(): string[] };
    }): LiveRoleInfo => {
      return {
        id: role.id,
        name: role.name,
        color: role.hexColor,
        position: role.position,
        managed: role.managed,
        permissions: role.permissions.toArray(),
      };
    });
}

async function handlePanel(
  interaction: ChatInputCommandInteraction,
  guild_id: string,
  sub: string
): Promise<void> {
  const CONFIG = guildConfig(interaction, guild_id);

  if (sub === 'list') {
    const DATABASE = interaction.client.services.database;
    const ROWS = DATABASE
      ? listPanels(DATABASE.getDb(), guild_id)
      : [];

    if (ROWS.length === 0) {
      await interaction.editReply({ content: TEXT_ROLES_PANEL_NONE });
      return;
    }

    const FIELDS = ROWS.slice(0, LIST_FIELD_CAP).map(
      (row: PanelRow): EmbedFieldSpec => {
        return {
          name: `**${row.panel_id}**`,
          value: `\`${row.surface}\` · \`${row.status}\``,
        };
      }
    );

    await interaction.editReply(card(
      interaction,
      TEXT_ROLES_CARD_TITLE_PANELS,
      `${ROWS.length} panel(s) recorded for this server.`,
      FIELDS
    ) as never);
    return;
  }

  const PANEL_ID = interaction.options.getString('id', true);
  const PANEL = CONFIG.panels.find(
    (panel: RolesConfig['panels'][number]): boolean => {
      return panel.id === PANEL_ID;
    }
  );

  if (!PANEL) {
    await interaction.editReply({ content: TEXT_ROLES_PANEL_UNKNOWN });
    return;
  }

  const RESULT = sub === 'create'
    ? await publishPanel(interaction.client, guild_id, PANEL)
    : await refreshPanel(interaction.client, guild_id, PANEL);

  if (!RESULT.ok) {
    await interaction.editReply({ content: RESULT.error });
    return;
  }

  await interaction.editReply(card(
    interaction,
    TEXT_ROLES_CARD_TITLE_PANELS,
    sub === 'create'
      ? TEXT_ROLES_PANEL_PUBLISHED
      : TEXT_ROLES_PANEL_REFRESHED,
    [
      { name: '**Panel:**', value: `\`${PANEL.id}\`` },
      {
        name: '**Message:**',
        value: `\`${RESULT.data.message_id}\``,
      },
    ]
  ) as never);
}

async function handleSections(
  interaction: ChatInputCommandInteraction,
  guild_id: string,
  sub: string
): Promise<void> {
  const CONFIG = guildConfig(interaction, guild_id);
  const GUILD = interaction.guild as Guild;

  if (sub === 'detect') {
    const REPORT = detectSections(
      await liveRoleInfos(GUILD),
      CONFIG.divider_color
    );

    if (REPORT.proposals.length === 0) {
      await interaction.editReply({ content: TEXT_ROLES_DETECT_NONE });
      return;
    }

    const FIELDS = REPORT.proposals.slice(0, LIST_FIELD_CAP).map(
      (proposal: typeof REPORT.proposals[number]): EmbedFieldSpec => {
        const FRAME = proposal.frame_clean
          ? ''
          : ' · carries permissions';
        return {
          name: `**${proposal.divider_name}**`,
          value: `${proposal.role_names.length} role(s)${FRAME}`,
        };
      }
    );
    const TAIL = REPORT.unsectioned.length > 0
      ? ` ${REPORT.unsectioned.length} role(s) sit above the first ` +
        'divider.'
      : '';

    await interaction.editReply(card(
      interaction,
      TEXT_ROLES_CARD_TITLE_DETECT,
      `${TEXT_ROLES_DETECT_INTRO}${TAIL}`,
      FIELDS
    ) as never);
    return;
  }

  if (CONFIG.sections.length === 0) {
    await interaction.editReply({ content: TEXT_ROLES_SECTIONS_NONE });
    return;
  }

  if (sub === 'show') {
    const FIELDS = CONFIG.sections.slice(0, LIST_FIELD_CAP).map(
      (section: RolesConfig['sections'][number]): EmbedFieldSpec => {
        const DIVIDER = section.divider_role_id
          ? roleMention(section.divider_role_id)
          : 'none';
        return {
          name: `**${section.name}**`,
          value: `\`${section.class}\` · ${section.role_ids.length} ` +
            `role(s) · divider ${DIVIDER}`,
        };
      }
    );

    await interaction.editReply(card(
      interaction,
      TEXT_ROLES_CARD_TITLE_SECTIONS,
      `${CONFIG.sections.length} declared section(s), config order ` +
      'is the stack order.',
      FIELDS
    ) as never);
    return;
  }

  const INFOS = await liveRoleInfos(GUILD);
  const LIVE = new Map<string, LiveRoleInfo>(
    INFOS.map((info: LiveRoleInfo): [string, LiveRoleInfo] => {
      return [info.id, info];
    })
  );
  const VIOLATIONS = validateSections(CONFIG.sections, LIVE);

  await interaction.editReply(card(
    interaction,
    TEXT_ROLES_CARD_TITLE_VALIDATE,
    VIOLATIONS.length === 0
      ? TEXT_ROLES_SECTIONS_VALID
      : VIOLATIONS.slice(0, LIST_FIELD_CAP).join('\n')
  ) as never);
}

async function handleSyncDividers(
  interaction: ChatInputCommandInteraction,
  guild_id: string
): Promise<void> {
  const TARGET = interaction.options.getUser('member');

  if (TARGET) {
    await resyncMemberDividers(
      interaction.client,
      guild_id,
      TARGET.id
    );
    await interaction.editReply(card(
      interaction,
      TEXT_ROLES_CARD_TITLE_SYNC,
      TEXT_ROLES_SYNC_DONE,
      [{ name: '**Member:**', value: userMention(TARGET.id) }]
    ) as never);
    return;
  }

  const CONFIRM = await confirmFlow(interaction, {
    preview: TEXT_ROLES_SYNC_CONFIRM,
  });

  if (!CONFIRM.ok) {
    await interaction.editReply({ content: CONFIRM.error });
    return;
  }

  if (!CONFIRM.data.confirmed) {
    await interaction.editReply({ content: TEXT_CONFIRM_CANCELLED });
    return;
  }

  const GUILD = interaction.guild as Guild;
  const MEMBERS = await fetchAllMembersSafe(GUILD);

  if (MEMBERS === null) {
    await interaction.editReply({
      content: TEXT_ROLES_MEMBER_FETCH_LIMITED,
    });
    return;
  }
  let checked = 0;
  let fixed = 0;
  let deferred = 0;

  for (const _member of MEMBERS.values()) {
    if (fixed >= SYNC_WRITE_CAP) {
      deferred += 1;
      continue;
    }

    const CHANGED = await resyncMemberDividers(
      interaction.client,
      guild_id,
      _member.id
    );

    checked += 1;

    if (CHANGED) {
      fixed += 1;
    }
  }

  await interaction.editReply(card(
    interaction,
    TEXT_ROLES_CARD_TITLE_SYNC,
    fillSlots(TEXT_ROLES_SYNC_SUMMARY, { checked, fixed, deferred }),
    [{ name: '**Run:**', value: `\`${CONFIRM.data.run_tag}\`` }]
  ) as never);
}

async function handleInspect(
  interaction: ChatInputCommandInteraction,
  guild_id: string
): Promise<void> {
  const TARGET = interaction.options.getUser('member', true);
  const DATABASE = interaction.client.services.database;

  if (!DATABASE) {
    await interaction.editReply({ content: TEXT_ROLES_INSPECT_EMPTY });
    return;
  }

  const DB = DATABASE.getDb();
  const ROWS = memberLedger(DB, guild_id, TARGET.id);
  const PENDING = latestPendingSnapshot(DB, guild_id, TARGET.id);

  if (ROWS.length === 0 && !PENDING) {
    await interaction.editReply({ content: TEXT_ROLES_INSPECT_EMPTY });
    return;
  }

  const BY_SOURCE = new Map<string, number>();

  for (const _row of ROWS) {
    BY_SOURCE.set(_row.source, (BY_SOURCE.get(_row.source) ?? 0) + 1);
  }

  const SOURCES = Array.from(BY_SOURCE.entries())
    .map(([source, count]: [string, number]): string => {
      return `${source} ${count}`;
    })
    .join(' · ');

  await interaction.editReply(card(
    interaction,
    TEXT_ROLES_CARD_TITLE_INSPECT,
    `${ROWS.length} ledgered role(s).`,
    [
      { name: '**Member:**', value: userMention(TARGET.id) },
      { name: '**Sources:**', value: SOURCES || 'none' },
      {
        name: '**Pending restore:**',
        value: PENDING ? `\`${PENDING.reason}\`` : '`none`',
      },
    ]
  ) as never);
}

async function handleRestore(
  interaction: ChatInputCommandInteraction,
  guild_id: string
): Promise<void> {
  const TARGET = interaction.options.getUser('member', true);
  const DATABASE = interaction.client.services.database;

  if (!DATABASE) {
    await interaction.editReply({
      content: TEXT_ROLES_RESTORE_NOTHING,
    });
    return;
  }

  const DB = DATABASE.getDb();

  if (!latestPendingSnapshot(DB, guild_id, TARGET.id)) {
    await interaction.editReply({
      content: TEXT_ROLES_RESTORE_NOTHING,
    });
    return;
  }

  const CONFIRM = await confirmFlow(interaction, {
    preview: fillSlots(TEXT_ROLES_RESTORE_CONFIRM, {
      member: userMention(TARGET.id),
    }),
  });

  if (!CONFIRM.ok) {
    await interaction.editReply({ content: CONFIRM.error });
    return;
  }

  if (!CONFIRM.data.confirmed) {
    await interaction.editReply({ content: TEXT_CONFIRM_CANCELLED });
    return;
  }

  await runRestore(interaction.client, {
    guild_id,
    user_id: TARGET.id,
    rearms_left: 0,
    seen: null,
  });

  const COMPLETED =
    latestPendingSnapshot(DB, guild_id, TARGET.id) === null;

  await interaction.editReply(card(
    interaction,
    TEXT_ROLES_CARD_TITLE_RESTORE,
    COMPLETED ? TEXT_ROLES_RESTORE_DONE : TEXT_ROLES_RESTORE_STUCK,
    [
      { name: '**Member:**', value: userMention(TARGET.id) },
      { name: '**Run:**', value: `\`${CONFIRM.data.run_tag}\`` },
    ]
  ) as never);
}

interface ParsedValue {
  ok: boolean;
  value: unknown;
  display: string;
}

/** Parse a raw option string for one tier-1 key. 'none' clears. */
export function parseConfigValue(
  key: DiscordConfigKey,
  raw: string
): ParsedValue {
  const TRIMMED = raw.trim();

  if (key === 'enabled' || key === 'restore.enabled') {
    if (TRIMMED === 'true' || TRIMMED === 'false') {
      return {
        ok: true,
        value: TRIMMED === 'true',
        display: TRIMMED,
      };
    }
    return { ok: false, value: null, display: TRIMMED };
  }

  if (key === 'entry_role_id') {
    if (TRIMMED === 'none') {
      return { ok: true, value: null, display: 'none' };
    }

    const ID = TRIMMED.replace(/[<@&>]/g, '');
    return /^\d{17,20}$/.test(ID)
      ? { ok: true, value: ID, display: ID }
      : { ok: false, value: null, display: TRIMMED };
  }

  if (key === 'divider_color') {
    return /^#[0-9a-f]{6}$/i.test(TRIMMED)
      ? { ok: true, value: TRIMMED, display: TRIMMED }
      : { ok: false, value: null, display: TRIMMED };
  }

  if (
    key === 'restore.settle_window_s' ||
    key === 'restore.max_rearms'
  ) {
    const PARSED = Number(TRIMMED);
    return Number.isInteger(PARSED) && PARSED >= 0
      ? { ok: true, value: PARSED, display: TRIMMED }
      : { ok: false, value: null, display: TRIMMED };
  }

  if (TRIMMED === 'none') {
    return { ok: true, value: null, display: 'none' };
  }
  return { ok: true, value: TRIMMED, display: TRIMMED };
}

function applyConfigKey(
  config: RolesConfig,
  key: DiscordConfigKey,
  value: unknown
): void {
  if (key === 'enabled') {
    config.enabled = value as boolean;
  } else if (key === 'entry_role_id') {
    config.entry_role_id = value as string | null;
  } else if (key === 'divider_color') {
    config.divider_color = value as string;
  } else if (key === 'restore.enabled') {
    config.restore.enabled = value as boolean;
  } else if (key === 'restore.settle_window_s') {
    config.restore.settle_window_s = value as number;
  } else if (key === 'restore.max_rearms') {
    config.restore.max_rearms = value as number;
  } else {
    config.restore.notice = value as string | null;
  }
}

async function handleConfig(
  interaction: ChatInputCommandInteraction,
  guild_id: string,
  sub: string
): Promise<void> {
  const CONFIG = guildConfig(interaction, guild_id);

  if (sub === 'show') {
    await interaction.editReply(card(
      interaction,
      TEXT_ROLES_CARD_TITLE_CONFIG,
      'Tier one settings, operations keys move through the host ' +
      'tooling.',
      [
        { name: '**Enabled:**', value: `\`${CONFIG.enabled}\`` },
        {
          name: '**Entry role:**',
          value: CONFIG.entry_role_id
            ? roleMention(CONFIG.entry_role_id)
            : '`none`',
        },
        {
          name: '**Divider color:**',
          value: `\`${CONFIG.divider_color}\``,
        },
        {
          name: '**Restore:**',
          value: `\`${CONFIG.restore.enabled}\` · settle ` +
            `\`${CONFIG.restore.settle_window_s}s\` · rearms ` +
            `\`${CONFIG.restore.max_rearms}\``,
        },
        {
          name: '**Panels:**',
          value: `\`${CONFIG.panels.length}\``,
        },
        {
          name: '**Sections:**',
          value: `\`${CONFIG.sections.length}\` · rules ` +
            `\`${CONFIG.rules.length}\``,
        },
      ]
    ) as never);
    return;
  }

  const KEY = interaction.options.getString('key', true);
  const RAW = interaction.options.getString('value', true);

  if (!DISCORD_KEYS.includes(KEY as DiscordConfigKey)) {
    await interaction.editReply({ content: TEXT_ROLES_CONFIG_OPS_KEY });
    return;
  }

  const PARSED = parseConfigValue(KEY as DiscordConfigKey, RAW);

  if (!PARSED.ok) {
    await interaction.editReply({
      content: fillSlots(TEXT_ROLES_CONFIG_BAD_VALUE, { key: KEY }),
    });
    return;
  }

  const CONFIRM = await confirmFlow(interaction, {
    preview: fillSlots(TEXT_ROLES_CONFIG_CONFIRM, {
      key: KEY,
      value: PARSED.display,
    }),
  });

  if (!CONFIRM.ok) {
    await interaction.editReply({ content: CONFIRM.error });
    return;
  }

  if (!CONFIRM.data.confirmed) {
    await interaction.editReply({ content: TEXT_CONFIRM_CANCELLED });
    return;
  }

  /* getGuildModuleConfig returns a CLONE — mutate it, then persist
     the whole document through the validating writer. */
  applyConfigKey(CONFIG, KEY as DiscordConfigKey, PARSED.value);

  const SAVED: NanoResult<Record<string, unknown>> =
    interaction.client.services.guild_store.setGuildModuleConfig(
      guild_id,
      MODULE_NAME,
      CONFIG as unknown as Record<string, unknown>
    );

  if (!SAVED.ok) {
    await interaction.editReply({ content: SAVED.error });
    return;
  }

  await interaction.editReply(card(
    interaction,
    TEXT_ROLES_CARD_TITLE_CONFIG,
    fillSlots(TEXT_ROLES_CONFIG_SET, {
      key: KEY,
      value: PARSED.display,
    }),
    [{ name: '**Run:**', value: `\`${CONFIRM.data.run_tag}\`` }]
  ) as never);
}

/** The admin dispatcher: everything except grant and revoke. */
export async function executeAdmin(
  interaction: ChatInputCommandInteraction,
  group: string | null,
  sub: string
): Promise<void> {
  const GUILD_ID = interaction.guild?.id;

  if (!GUILD_ID) {
    await interaction.editReply({ content: TEXT_ROLES_GUILD_ONLY });
    return;
  }

  if (group === 'panel') {
    await handlePanel(interaction, GUILD_ID, sub);
    return;
  }

  if (group === 'sections') {
    await handleSections(interaction, GUILD_ID, sub);
    return;
  }

  if (group === 'config') {
    await handleConfig(interaction, GUILD_ID, sub);
    return;
  }

  if (sub === 'sync-dividers') {
    await handleSyncDividers(interaction, GUILD_ID);
    return;
  }

  if (sub === 'inspect') {
    await handleInspect(interaction, GUILD_ID);
    return;
  }

  if (sub === 'restore') {
    await handleRestore(interaction, GUILD_ID);
  }
}
