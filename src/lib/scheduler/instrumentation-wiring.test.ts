import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * Drives the real register() from instrumentation.ts, the real draining
 * wrapper and the real scheduler: a scheduled task that returns below-threshold
 * stats must reach evaluateSyncHealth. The wrapper used to drop the task's
 * result, which silently disabled every threshold alert.
 */

const evaluateSyncHealth = vi.fn().mockResolvedValue(undefined);
const syncHltb = vi.fn();
const isDraining = vi.fn().mockReturnValue(false);

vi.mock('@/lib/sync/health', () => ({ evaluateSyncHealth: (...a: unknown[]) => evaluateSyncHealth(...a) }));
vi.mock('@/lib/sync/hltb', () => ({ syncHltb: () => syncHltb() }));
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
    cronHltbSync: '0 0 1 1 *',
    cronReviewSync: '0 0 1 1 *',
    cronSteamPlaytimeSync: '0 0 1 1 *',
    cronPriceHistoryBackfill: '0 0 1 1 *',
    cronMetadataRefresh: '0 0 1 1 *',
    cronBackup: '0 0 1 1 *',
  }),
}));
vi.mock('@/lib/sync/prices', () => ({ syncPrices: vi.fn() }));
vi.mock('@/lib/sync/library', () => ({ syncLibrary: vi.fn() }));
vi.mock('@/lib/sync/wishlist', () => ({ syncWishlist: vi.fn() }));
vi.mock('@/lib/sync/reviews', () => ({ syncReviews: vi.fn() }));
vi.mock('@/lib/sync/steam-playtime', () => ({ syncSteamPlaytime: vi.fn() }));
vi.mock('@/lib/sync/price-history-backfill', () => ({ syncPriceHistoryBackfill: vi.fn() }));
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
    syncHltb.mockReset();
    isDraining.mockReturnValue(false);
  });

  afterEach(() => {
    clearSharedRegistry();
    vi.unstubAllEnvs();
  });

  it('passes a task result through to evaluateSyncHealth', async () => {
    const stats = { attempted: 20, succeeded: 0, failed: 0, skipped: 20 };
    syncHltb.mockResolvedValue({ stats, syncLogId: 1 });

    const { register } = await import('@/instrumentation');
    await register();
    const { runTaskNow } = await import('./index');
    await runTaskNow('hltb-sync');

    expect(evaluateSyncHealth).toHaveBeenCalledWith('hltb', stats);
  });

  it('does not run the task or evaluate health while the onboarding drain is running', async () => {
    isDraining.mockReturnValue(true);
    syncHltb.mockResolvedValue({ stats: { attempted: 20, succeeded: 0, failed: 0, skipped: 20 }, syncLogId: 1 });

    const { register } = await import('@/instrumentation');
    await register();
    const { runTaskNow } = await import('./index');
    await runTaskNow('hltb-sync');

    expect(syncHltb).not.toHaveBeenCalled();
    expect(evaluateSyncHealth).not.toHaveBeenCalled();
  });
});
