import { describe, expect, it } from 'vitest';

import { fetchAllMembersSafe } from '@modules/roles/member-fetch.js';

const RETRY_AFTER_S = 0.01;

interface FakeGuild {
  id: string;
  members: { fetch(): Promise<string[]> };
}

function countingGuild(
  id: string,
  behaviors: (() => Promise<string[]>)[]
): { guild: FakeGuild; calls: () => number } {
  let calls = 0;
  return {
    guild: {
      id,
      members: {
        fetch: async (): Promise<string[]> => {
          const BEHAVIOR = behaviors[Math.min(calls, behaviors.length - 1)];

          calls += 1;
          return BEHAVIOR();
        },
      },
    },
    calls: (): number => {
      return calls;
    },
  };
}

function rateLimited(): Promise<string[]> {
  const ERROR = new Error(
    'Request with opcode 8 was rate limited.'
  ) as Error & { data: { retry_after: number } };

  ERROR.data = { retry_after: RETRY_AFTER_S };
  return Promise.reject(ERROR);
}

describe('fetchAllMembersSafe', (): void => {
  it('caches per guild so sibling tasks share one fetch',
    async (): Promise<void> => {
      const { guild: GUILD, calls: CALLS } = countingGuild('g1', [
        (): Promise<string[]> => {
          return Promise.resolve(['a', 'b']);
        },
      ]);

      const FIRST = await fetchAllMembersSafe(GUILD);
      const SECOND = await fetchAllMembersSafe(GUILD);

      expect(FIRST).toEqual(['a', 'b']);
      expect(SECOND).toEqual(['a', 'b']);
      expect(CALLS()).toBe(1);
    });

  it('honors retry_after once and succeeds on the retry',
    async (): Promise<void> => {
      const { guild: GUILD, calls: CALLS } = countingGuild('g2', [
        rateLimited,
        (): Promise<string[]> => {
          return Promise.resolve(['c']);
        },
      ]);

      const RESULT = await fetchAllMembersSafe(GUILD);

      expect(RESULT).toEqual(['c']);
      expect(CALLS()).toBe(2);
    });

  it('returns null without retry when the failure names no wait',
    async (): Promise<void> => {
      const { guild: GUILD, calls: CALLS } = countingGuild('g3', [
        (): Promise<string[]> => {
          return Promise.reject(new Error('Missing Access'));
        },
      ]);

      const RESULT = await fetchAllMembersSafe(GUILD);

      expect(RESULT).toBeNull();
      expect(CALLS()).toBe(1);
    });

  it('gives up honestly when the rate limit repeats',
    async (): Promise<void> => {
      const { guild: GUILD, calls: CALLS } = countingGuild('g4', [
        rateLimited,
        rateLimited,
      ]);

      const RESULT = await fetchAllMembersSafe(GUILD);

      expect(RESULT).toBeNull();
      expect(CALLS()).toBe(2);
    });
});
