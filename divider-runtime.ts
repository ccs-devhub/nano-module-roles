import { applyRoleChange, setDividerResync } from './apply-role-change.js';
import type { RolesConfig } from './config.js';
import { dividerDelta } from './dividers.js';

import type { Client } from '@ccs-devhub/nano-core';
import { getModuleLogger } from '@ccs-devhub/nano-core';

/**
 * The single-member divider resync (DIVIDER LAW v22, the box-2
 * seam's twin of the R5 sweep). Runs after every applied change,
 * computes the corrective delta pure, frame-checks each grant
 * (EX7) and applies through the shared write path with the skip
 * flag so the chain terminates.
 */

const MODULE_NAME = 'roles';

export async function resyncMemberDividers(
  bot: Client,
  guild_id: string,
  user_id: string
): Promise<boolean> {
  const CONFIG = bot.services.guild_store
    .getGuildModuleConfig<RolesConfig>(guild_id, MODULE_NAME);

  if (!CONFIG.enabled || CONFIG.sections.length === 0) {
    return false;
  }

  const LOGGER = getModuleLogger(MODULE_NAME);

  let held: string[];
  let guild: {
    roles: {
      fetch(id: string): Promise<{
        permissions: { toArray(): string[] };
      } | null>;
    };
  };

  try {
    const GUILD = await bot.guilds.fetch(guild_id);
    const MEMBER = await GUILD.members.fetch(user_id);

    guild = GUILD;
    held = MEMBER.roles.cache.map(
      (role: { id: string }): string => {
        return role.id;
      }
    );
  } catch {
    /* 10007: the member left between the change and the resync. */
    return false;
  }

  const DELTA = dividerDelta(CONFIG.sections, held);

  if (DELTA.add.length === 0 && DELTA.remove.length === 0) {
    return false;
  }

  /* EX7: a divider must carry ZERO permissions — one with any
     permission bit mass-grants a whole section and is never
     granted, only reported. */
  const ADD: string[] = [];

  for (const _role_id of DELTA.add) {
    let live: { permissions: { toArray(): string[] } } | null;

    try {
      live = await guild.roles.fetch(_role_id);
    } catch {
      live = null;
    }

    if (!live) {
      LOGGER.warn(
        { guild_id, user_id, role_id: _role_id },
        'Divider role missing, skipped and reported'
      );
      continue;
    }

    if (live.permissions.toArray().length > 0) {
      LOGGER.warn(
        { guild_id, user_id, role_id: _role_id },
        'Divider carries permissions, refused by the frame check'
      );
      continue;
    }

    ADD.push(_role_id);
  }

  if (ADD.length === 0 && DELTA.remove.length === 0) {
    return false;
  }

  const RESULT = await applyRoleChange(
    bot,
    guild_id,
    user_id,
    { add: ADD, remove: DELTA.remove },
    'rule',
    undefined,
    { skip_divider_resync: true }
  );

  if (!RESULT.ok) {
    LOGGER.warn(
      { guild_id, user_id, error: RESULT.error },
      'Divider resync could not apply its delta'
    );
    return false;
  }
  return true;
}

/* Wire the box-2 seam the moment this file loads with the module. */
setDividerResync(resyncMemberDividers);
