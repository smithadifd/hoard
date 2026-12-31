import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixtureContext } from '../test/test-mode-context';

const calls = vi.hoisted(() => ({
  register: vi.fn(), start: vi.fn(), open: vi.fn(), cleanup: vi.fn(() => ({ changes: 1 })),
  backfill: vi.fn(), set: vi.fn(), notice: vi.fn(), initialize: vi.fn(),
}));
vi.mock('@/lib/scheduler', () => ({ registerTask: calls.register, startScheduler: calls.start, getTaskStatus: () => [] }));
vi.mock('@/lib/config', () => ({ getEffectiveConfig: () => ({}) }));
vi.mock('@/lib/db', () => ({ getDb: calls.open }));
vi.mock('@/lib/db/queries', () => ({ getSetting: () => null, setSetting: calls.set, recomputeAllLatestDealScores: calls.backfill }));
vi.mock('@/lib/discord/client', () => ({ getDiscordClient: () => ({ sendOperationalAlert: calls.notice }) }));
vi.mock('@/lib/sync/steam-playtime-health', () => ({ initializeSteamPlaytimeSchedule: calls.initialize, checkSteamPlaytimeHealth: vi.fn() }));
vi.mock('@/lib/sync/drain', () => ({ isDraining: () => false }));
vi.mock('@/lib/sync/prices', () => ({ syncPrices: vi.fn() }));
vi.mock('@/lib/sync/library', () => ({ syncLibrary: vi.fn() }));
vi.mock('@/lib/sync/wishlist', () => ({ syncWishlist: vi.fn() }));
vi.mock('@/lib/sync/reviews', () => ({ syncReviews: vi.fn() }));
vi.mock('@/lib/sync/steam-playtime', () => ({ syncSteamPlaytime: vi.fn() }));
vi.mock('@/lib/sync/price-history-backfill', () => ({ syncPriceHistoryBackfill: vi.fn() }));
vi.mock('@/lib/sync/metadata', () => ({ refreshMetadata: vi.fn() }));
vi.mock('@/lib/sync/backup', () => ({ runDatabaseBackup: vi.fn() }));
vi.mock('@/lib/notifications/dispatch', () => ({ emitNotification: vi.fn() }));

const originalFetch = globalThis.fetch;
const fixture = fixtureContext();
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('DATABASE_URL', undefined);
  vi.stubEnv('DEMO_MODE', 'false');
  vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', 'false');
  for (const [key, value] of Object.entries(fixture.env)) vi.stubEnv(key, value);
  vi.stubEnv('NEXT_RUNTIME', 'nodejs');
  vi.stubEnv('HOARD_BUILD_TEST_MODE', 'true');
  calls.open.mockReturnValue({ run: calls.cleanup });
  Reflect.deleteProperty(globalThis, Symbol.for('hoard.test.fetch'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  globalThis.fetch = originalFetch;
  Reflect.deleteProperty(globalThis, Symbol.for('hoard.test.fetch'));
});

describe('test-mode startup', () => {
  it.each([
    ['registration', 'register'], ['scheduler start', 'start'], ['database open', 'open'],
    ['abandoned-row cleanup', 'cleanup'], ['deal-score backfill', 'backfill'],
    ['backfill marker', 'set'], ['start notice', 'notice'], ['playtime initialization', 'initialize'],
  ] as const)('does no %s', async (_name, key) => {
    const { register } = await import('./instrumentation');
    await register();
    expect(calls[key], `startup must not perform ${key}`).not.toHaveBeenCalled();
  });
  it('refuses direct application entry without launcher context', async () => {
    vi.stubEnv('HOARD_TEST_CONTEXT', undefined);
    const { register } = await import('./instrumentation');
    await expect(register()).rejects.toThrow('Test mode requires the launcher context');
    expect(calls.open).not.toHaveBeenCalled();
  });
  it.each([['true', 'false'], ['false', 'true']])('refuses a %s build served with test mode %s', async (build, mode) => {
    vi.stubEnv('HOARD_BUILD_TEST_MODE', build);
    vi.stubEnv('HOARD_TEST_MODE', mode);
    const { register } = await import('./instrumentation');
    await expect(register()).rejects.toThrow('Build mode and serving mode differ');
    expect(calls.open).not.toHaveBeenCalled();
  });
});
