import { describe, expect, it } from 'vitest';
import { buildFetchUrl } from './pickFetchUrl';

const origin = 'http://localhost:3000';

describe('Pick For Me fetch URL', () => {
  it.each(['unplayed', 'underplayed'] as const)('forwards hideDone under %s on every page', (playtimeStatus) => {
    for (const page of [1, 2]) {
      const url = new URL(buildFetchUrl({ view: 'library', playtimeStatus, hideDone: true }, page), origin);
      expect(url.searchParams.get('hideDone')).toBe('true');
      expect(url.searchParams.get('playtimeStatus')).toBe(playtimeStatus);
      expect(url.searchParams.get('page')).toBe(String(page));
    }
  });

  it.each([undefined, false])('omits hideDone when not enabled (%s)', (hideDone) => {
    const url = new URL(buildFetchUrl({ view: 'library', hideDone }, 1), origin);
    expect(url.searchParams.has('hideDone')).toBe(false);
  });
});
