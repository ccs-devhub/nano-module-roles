import { getModuleLogger } from '@ccs-devhub/nano-core';

const MODULE_NAME = 'roles';
const CACHE_TTL_MS = 60000;
const RETRY_JITTER_MS = 500;
const MAX_RETRY_WAIT_S = 60;
const MAX_ATTEMPTS = 2;
const MS_PER_S = 1000;

/**
 * The member-fetch discipline (the opcode-8 law): full member
 * lists ride the gateway and share one small send budget per
 * connection, so the module treats them as a scarce resource at
 * ANY guild count.
 *
 * - ONE fetch at a time: every full fetch serializes behind a
 *   module-wide queue - parallel tasks and commands never race the
 *   budget.
 * - ONE fetch per guild per minute: results cache per guild object
 *   (WeakMap - garbage collected with the guild, leak-free in
 *   tests and at runtime), so the four catch-up tasks share one
 *   fetch instead of spending four.
 * - The gateway's own pacing is obeyed: a rate limit that names
 *   retry_after waits it out once (bounded, jittered) and retries;
 *   anything else degrades to null and the caller answers honestly
 *   (tasks defer the guild, commands send the retry notice, the
 *   sweep errs).
 */

interface FetchableGuild {
  id: string;
  members: { fetch(): Promise<unknown> };
}

interface CacheEntry {
  at: number;
  value: unknown;
}

const CACHE = new WeakMap<FetchableGuild, CacheEntry>();

let fetch_queue: Promise<unknown> = Promise.resolve();

function retryAfterSeconds(error: unknown): number | null {
  const DATA = (error as { data?: { retry_after?: number } }).data;
  return typeof DATA?.retry_after === 'number' ? DATA.retry_after : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve: () => void): void => {
    setTimeout(resolve, ms);
  });
}

async function fetchWithRetry(
  guild: FetchableGuild
): Promise<unknown | null> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const VALUE = await guild.members.fetch();

      CACHE.set(guild, { at: Date.now(), value: VALUE });
      return VALUE;
    } catch (error) {
      const WAIT_S = retryAfterSeconds(error);
      const RETRYABLE = attempt < MAX_ATTEMPTS &&
        WAIT_S !== null &&
        WAIT_S <= MAX_RETRY_WAIT_S;

      if (!RETRYABLE) {
        getModuleLogger(MODULE_NAME).warn(
          { guild_id: guild.id, err: error },
          'Member fetch failed or rate limited — degrading honestly'
        );
        return null;
      }

      getModuleLogger(MODULE_NAME).info(
        { guild_id: guild.id, wait_s: WAIT_S },
        'Member fetch rate limited — honoring retry_after'
      );
      await sleep(WAIT_S * MS_PER_S + RETRY_JITTER_MS);
    }
  }
  return null;
}

export async function fetchAllMembersSafe<T>(
  guild: { id: string; members: { fetch(): Promise<T> } }
): Promise<T | null> {
  const TARGET = guild as FetchableGuild;
  const HIT = CACHE.get(TARGET);

  if (HIT && Date.now() - HIT.at < CACHE_TTL_MS) {
    return HIT.value as T;
  }

  const RUN = fetch_queue.then(async (): Promise<T | null> => {
    /* A queued sibling may have filled the cache while waiting. */
    const FRESH = CACHE.get(TARGET);

    if (FRESH && Date.now() - FRESH.at < CACHE_TTL_MS) {
      return FRESH.value as T;
    }
    return await fetchWithRetry(TARGET) as T | null;
  });

  fetch_queue = RUN.then(
    (): void => {
      return undefined;
    },
    (): void => {
      return undefined;
    }
  );
  return RUN;
}
