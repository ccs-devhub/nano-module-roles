import { getModuleLogger } from '@ccs-devhub/nano-core';

const MODULE_NAME = 'roles';

/**
 * Full member lists ride the gateway (opcode 8) and a busy session
 * consumes that budget quickly - boot reconciles, sweeps and
 * whole-guild commands all want the same list. A rate limit here is
 * a real outcome, not an exception: callers receive null and
 * degrade honestly (tasks defer the guild, commands answer with the
 * retry notice, the sweep errs).
 */
export async function fetchAllMembersSafe<T>(
  guild: { id: string; members: { fetch(): Promise<T> } }
): Promise<T | null> {
  try {
    return await guild.members.fetch();
  } catch (error) {
    getModuleLogger(MODULE_NAME).warn(
      { guild_id: guild.id, err: error },
      'Member fetch failed or rate limited — degrading honestly'
    );
    return null;
  }
}
