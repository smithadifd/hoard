import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * Drives the real register() from instrumentation.ts, the real draining
 * wrapper and the real scheduler: a scheduled task that returns below-threshold
 * stats must reach evaluateSyncHealth. The wrapper used to drop the task's
 * result, which silently disabled every threshold alert.
 */

const evaluateSyncHealth = vi.fn().mockResolvedValue(undefined);
const syncReviews = vi.fn();
const syncPrices = vi.fn();
const syncPriceHistoryBackfill = vi.fn();
const isDraining = vi.fn().mockReturnValue(false);

vi.mock('@/lib/sync/health', () => ({ evaluateSyncHealth: (...a: unknown[]) => evaluateSyncHealth(...a) }));
vi.mock('@/lib/sync/steam-playtime-health', () => ({
  checkSteamPlaytimeHealth: vi.fn(),
  initializeSteamPlaytimeSchedule: vi.fn(),
}));
vi.mock('@/lib/sync/drain', () => ({ isDraining: () => isDraining() }));
vi.mock('@/lib/config', () => ({
  getEffectiveConfig: () => ({
    cronPriceCheck: '0 0 1 1 *',
    cronLibrarySync: '0 0 1 1 *',
    cronWishlistSync: '0 0 1 1 *',
    cronReviewSync: '0 0 1 1 *',
    cronSteamPlaytimeSync: '0 0 1 1 *',
    cronPriceHistoryBackfill: '0 0 1 1 *',
    cronMetadataRefresh: '0 0 1 1 *',
    cronBackup: '0 0 1 1 *',
  }),
}));
vi.mock('@/lib/sync/prices', () => ({ syncPrices: () => syncPrices() }));
vi.mock('@/lib/sync/library', () => ({ syncLibrary: vi.fn() }));
vi.mock('@/lib/sync/wishlist', () => ({ syncWishlist: vi.fn() }));
vi.mock('@/lib/sync/reviews', () => ({ syncReviews: () => syncReviews() }));
vi.mock('@/lib/sync/steam-playtime', () => ({ syncSteamPlaytime: vi.fn() }));
vi.mock('@/lib/sync/price-history-backfill', () => ({ syncPriceHistoryBackfill: () => syncPriceHistoryBackfill() }));
vi.mock('@/lib/sync/metadata', () => ({ refreshMetadata: vi.fn() }));
vi.mock('@/lib/sync/backup', () => ({ runDatabaseBackup: vi.fn() }));
vi.mock('@/lib/notifications/dispatch', () => ({ emitNotification: vi.fn() }));
vi.mock('@/lib/discord/client', () => ({
  getDiscordClient: () => ({ sendOperationalAlert: vi.fn().mockResolvedValue(true) }),
}));
vi.mock('@/lib/db', () => ({ getDb: () => ({ run: () => ({ changes: 0 }) }) }));
vi.mock('@/lib/db/queries', () => ({
  getSetting: () => 'done',
  setSetting: vi.fn(),
  recomputeAllLatestDealScores: vi.fn(),
  getRecentSyncStats: () => [],
}));

const SCHEDULER_TASKS_KEY = Symbol.for('hoard.scheduler.tasks');

function clearSharedRegistry() {
  const store = globalThis as unknown as Record<
    symbol,
    Map<string, { task?: { stop?: () => void; destroy?: () => void } }> | undefined
  >;
  const existing = store[SCHEDULER_TASKS_KEY];
  if (existing) {
    for (const info of existing.values()) {
      try {
        info.task?.stop?.();
        info.task?.destroy?.();
      } catch {
        // best-effort teardown
      }
    }
    existing.clear();
  }
  delete store[SCHEDULER_TASKS_KEY];
}

describe('instrumentation -> scheduler -> sync health', () => {
  beforeEach(() => {
    vi.resetModules();
    clearSharedRegistry();
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    vi.stubEnv('DEMO_MODE', 'false');
    evaluateSyncHealth.mockClear();
    syncReviews.mockReset();
    isDraining.mockReturnValue(false);
  });

  afterEach(() => {
    clearSharedRegistry();
    vi.unstubAllEnvs();
  });

  it('passes a task result through to evaluateSyncHealth', async () => {
    const stats = { attempted: 20, succeeded: 0, failed: 20, skipped: 0 };
    syncReviews.mockResolvedValue({ stats, syncLogId: 1 });

    const { register } = await import('@/instrumentation');
    await register();
    const { runTaskNow } = await import('./index');
    await runTaskNow('review-enrichment');

    expect(evaluateSyncHealth).toHaveBeenCalledWith('reviews', stats, 1);
  });

  // The look at the run before starts from the run's own row.
  it.each([
    ['price-check', 'itad_prices', syncPrices],
    ['price-history-backfill', 'price-history-backfill', syncPriceHistoryBackfill],
  ])('passes the sync_log id of the %s run', async (task, source, job) => {
    const stats = { attempted: 1, succeeded: 0, failed: 1, skipped: 0 };
    job.mockResolvedValueOnce({ stats, syncLogId: 42 });

    const { register } = await import('@/instrumentation');
    await register();
    const { runTaskNow } = await import('./index');
    await runTaskNow(task);

    expect(evaluateSyncHealth).toHaveBeenCalledExactlyOnceWith(source, stats, 42);
  });

  it('schedules no HLTB task and keeps the Steam reviewer-hours tasks', async () => {
    const { register } = await import('@/instrumentation');
    await register();
    const { getTaskStatus, runTaskNow } = await import('./index');
    const names = getTaskStatus().map((task) => task.name);

    expect(names.filter((name) => /hltb/i.test(name))).toEqual([]);
    expect(names).toEqual(expect.arrayContaining(['steam-playtime', 'steam-playtime-health', 'review-enrichment']));
    expect(await runTaskNow('hltb-sync')).toBe(false);
  });

  it('does not run the task or evaluate health while the onboarding drain is running', async () => {
    isDraining.mockReturnValue(true);
    syncReviews.mockResolvedValue({ stats: { attempted: 20, succeeded: 0, failed: 20, skipped: 0 }, syncLogId: 1 });

    const { register } = await import('@/instrumentation');
    await register();
    const { runTaskNow } = await import('./index');
    await runTaskNow('review-enrichment');

    expect(syncReviews).not.toHaveBeenCalled();
    expect(evaluateSyncHealth).not.toHaveBeenCalled();
  });
});
