import { describe, it, expect } from 'vitest';
import { buildBacklogFilters } from './pageFilters';

describe('buildBacklogFilters', () => {
  it('hides Done games even when the URL omits hideDone', () => {
    expect(buildBacklogFilters({}).hideDone).toBe(true);
  });

  it('keeps hiding Done games under every playtime filter, and a URL cannot turn it off', () => {
    for (const playtime of ['unplayed', 'underplayed', 'backlog', 'play-again']) {
      const filters = buildBacklogFilters({ playtime, hideDone: 'false' });
      expect(filters.playtimeStatus).toBe(playtime);
      expect(filters.hideDone).toBe(true);
    }
  });

  it('keeps the page defaults and the showMissing toggle', () => {
    expect(buildBacklogFilters({})).toMatchObject({
      view: 'library',
      strictFilters: true,
      sortBy: 'valueWaiting',
      sortOrder: 'desc',
      playtimeStatus: 'backlog',
    });
    expect(buildBacklogFilters({ showMissing: 'true' }).strictFilters).toBe(false);
  });
});
