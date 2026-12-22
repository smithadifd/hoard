import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { createTestDb, seedGame, seedUser, seedUserGame, type TestDb } from '../db/test-helpers';
import * as schema from '../db/schema';

let db: TestDb;
vi.mock('../db/index', () => ({ getDb: () => db }));
vi.mock('node-cron', () => ({ default: {
  createTask: (_schedule: string, fn: () => Promise<void>) => ({
    start: vi.fn(), stop: vi.fn(), destroy: vi.fn(), execute: fn,
    getNextRun: () => new Date(Date.now() + 24 * 60 * 60 * 1000),
  }),
} }));
vi.mock('../discord/client', () => ({ getDiscordClient: () => ({ sendOperationalAlert: vi.fn().mockResolvedValue(false) }) }));
// The fixtures speak in sampled playtimes (or null for an unreadable response);
// the client reports them as a complete read or an unavailable one.
vi.mock('../steam/client', () => ({
  getSteamClient: () => ({
    readReviewPlaytimes: async () => {
      const playtimes = await fetchPlaytimes();
      return playtimes === null ? { status: 'unavailable' } : { status: 'complete', playtimes };
    },
  }),
  getAndResetSteamApiCalls: () => 0,
}));
vi.mock('@/lib/auth-helpers', () => ({ requireUserIdFromRequest: vi.fn() }));

import { requireUserIdFromRequest } from '../auth-helpers';
import { countGames, getGamesForSteamPlaytimeSync, getSetting, setSetting, updateGameSteamPlaytime, recordSteamPlaytimeFailure, createSyncLog, completeSyncLog } from '../db/queries';
import * as queries from '../db/queries';
import { registerTask, runTaskNow } from '../scheduler';
import { skipWhileDraining } from '../scheduler/skip-while-draining';
import { syncSteamPlaytime } from './steam-playtime';
import { sendWeeklyHealthSummary } from './health';
import * as discordClient from '../discord/client';
import type { DiscordClient } from '../discord/client';
import * as notificationCreation from '../notifications/create';
import { DEFAULT_PREFERENCES } from '../notifications/preferences';
import { GET as sourcesGet } from '../../app/api/sync/sources/route';
import { GET as publicHealthGet } from '../../app/api/health/route';
import { checkSteamPlaytimeHealth, getSteamPlaytimeHealth, initializeSteamPlaytimeSchedule, recordSteamPlaytimeScheduledRun } from './steam-playtime-health';
import { PLAYTIME_SCHEDULE_KEY, PLAYTIME_SCHEDULE_GRACE_MS } from './steam-playtime-state';

const NOW = new Date('2026-12-20T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const fetchPlaytimes = vi.fn<() => Promise<number[] | null>>();
const registry = globalThis as unknown as Record<symbol, Map<string, unknown>>;

function game(appId: number, overrides: Partial<typeof schema.games.$inferInsert> = {}, membership: Partial<typeof schema.userGames.$inferInsert> = {}): number {
  const id = seedGame(db, { steamAppId: appId, title: `Game ${appId}`, isReleased: true, ...overrides });
  seedUserGame(db, id, { userId: 'alice', isWishlisted: true, ...membership });
  return id;
}

function notices() {
  return db.select().from(schema.notifications).all();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv('DEMO_MODE', 'false');
  db = createTestDb();
  seedUser(db, { id: 'alice', email: 'alice@example.test' });
  seedUser(db, { id: 'bob', email: 'bob@example.test' });
  setSetting('notification_preferences', JSON.stringify({ ...DEFAULT_PREFERENCES, categories: { ...DEFAULT_PREFERENCES.categories, system: { inApp: true, discord: false } } }));
  registry[Symbol.for('hoard.scheduler.tasks')]?.clear();
  fetchPlaytimes.mockReset().mockResolvedValue(null);
  vi.mocked(requireUserIdFromRequest).mockResolvedValue('alice');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  registry[Symbol.for('hoard.scheduler.tasks')]?.clear();
  db.$client.close();
});

describe('Steam reviewer-hour coverage', () => {
  it('counts supported collections privately and never advances sample freshness on a miss or a failed fetch', () => {
    const covered = game(1, {}, { isOwned: true, isWatchlisted: true });
    updateGameSteamPlaytime(covered, { medianHours: 12, sampleSize: 20 });
    const pending = game(2);
    const small = game(3);
    game(4, { isReleased: false });
    game(5, {}, { wishlistRemovedAt: NOW.toISOString() });
    const other = game(6, {}, { userId: 'bob' });
    updateGameSteamPlaytime(other, { medianHours: 99, sampleSize: 200 });
    vi.setSystemTime(new Date(NOW.getTime() + DAY));
    updateGameSteamPlaytime(small, null);
    updateGameSteamPlaytime(covered, null);
    recordSteamPlaytimeFailure(pending);
    const health = getSteamPlaytimeHealth('alice');
    expect(health.collections[0]).toMatchObject({ eligible: 3, covered: 1, pending: 2, smallSamples: 2, fetchFailures: 1, lastSampleAt: NOW.toISOString() });
    for (const collection of health.collections.slice(1)) expect(collection).toMatchObject({ eligible: 1, covered: 1 });
    expect(health.lastSampleAt).toBe(NOW.toISOString());
    expect(getSteamPlaytimeHealth('bob').collections[0]).toMatchObject({ eligible: 1, covered: 1, pending: 0 });
  });

  it('matches smart-backlog collection membership for heavily and barely played games', () => {
    game(1, { hltbMain: 10 }, { isOwned: true, playtimeMinutes: 6000 });
    expect(countGames({ view: 'library', playtimeStatus: 'backlog' }, 'alice')).toBe(0);
    expect(getSteamPlaytimeHealth('alice').collections[2].eligible).toBe(0);
    game(2, { hltbMain: 10 }, { isOwned: true, playtimeMinutes: 30 });
    expect(countGames({ view: 'library', playtimeStatus: 'backlog' }, 'alice')).toBe(1);
    expect(getSteamPlaytimeHealth('alice').collections[2].eligible).toBe(1);
  });

  it('counts queued catch-up games as due and warns on an overdue run without bypassing readable-sample backoff', () => {
    const parked = { steamPlaytimeMissCount: 3 };
    const wish = game(1, parked);
    const owned = game(2, parked, { isWishlisted: false, isOwned: true });
    const sparse = game(3, parked);
    game(4, { ...parked, isReleased: false }, { isOwned: true });
    game(5, parked, { wishlistRemovedAt: NOW.toISOString() });
    game(6, parked, { userId: 'bob' });
    db.update(schema.games).set({ steamPlaytimeUpdatedAt: new Date(NOW.getTime() - 5 * DAY).toISOString() }).run();
    vi.setSystemTime(new Date(NOW.getTime() - 5 * DAY));
    updateGameSteamPlaytime(sparse, null);
    vi.setSystemTime(NOW);
    setSetting(PLAYTIME_SCHEDULE_KEY, JSON.stringify({
      expectedAt: new Date(NOW.getTime() - DAY).toISOString(), missedAt: null,
    }));

    expect(getGamesForSteamPlaytimeSync(NOW).filter((g) => g.id === wish || g.id === owned).map((g) => g.reason))
      .toEqual(['catch_up', 'catch_up']);
    const health = getSteamPlaytimeHealth('alice', NOW);
    expect(health.collections[0]).toMatchObject({ eligible: 2, pending: 2, due: 1 });
    expect(health.collections[1]).toMatchObject({ eligible: 1, pending: 1, due: 1 });
    expect(health).toMatchObject({ state: 'stale', warning: { affected: 1 } });
  });

  it('keeps unknown history unknown, small titles quiet, and idle queues quiet', async () => {
    const id = game(1);
    expect(getSteamPlaytimeHealth('alice')).toMatchObject({ state: 'unknown', lastSampleAt: null, warning: null });
    updateGameSteamPlaytime(id, null);
    updateGameSteamPlaytime(id, null);
    expect(getSteamPlaytimeHealth('alice')).toMatchObject({ state: 'insufficient_reviews', warning: null, lastSampleAt: null });
    expect(getSteamPlaytimeHealth('bob')).toMatchObject({ state: 'no_eligible_work', warning: null });
    await checkSteamPlaytimeHealth();
    expect(notices()).toEqual([]);
    db.update(schema.games).set({ steamPlaytimeMedian: 2, steamPlaytimeSampleSize: 3 }).where(eq(schema.games.id, id)).run();
    expect(getSteamPlaytimeHealth('alice').collections[0].covered).toBe(0);
    db.update(schema.games).set({ steamPlaytimeSampleSize: 30 }).where(eq(schema.games.id, id)).run();
    setSetting(`steam_playtime_observation:${id}`, 'invalid json');
    expect(getSteamPlaytimeHealth('alice').lastSampleAt).toBeNull();
  });

  it('persists missed-schedule warnings without Discord; no-op and all-skipped runs cannot clear them', async () => {
    const id = game(1);
    registerTask('steam-playtime', '30 2 * * *', async () => undefined);
    initializeSteamPlaytimeSchedule();
    vi.setSystemTime(new Date(NOW.getTime() + DAY + PLAYTIME_SCHEDULE_GRACE_MS + 1));
    await checkSteamPlaytimeHealth();
    expect(getSteamPlaytimeHealth('alice')).toMatchObject({ state: 'stale', warning: { affected: 1 } });
    expect(notices()).toMatchObject([{ userId: 'alice', type: 'system', link: '/settings/system' }]);
    recordSteamPlaytimeScheduledRun({ attempted: 0, succeeded: 0, failed: 0, skipped: 0 });
    expect(getSteamPlaytimeHealth('alice').warning?.affected).toBe(1);
    updateGameSteamPlaytime(id, null);
    recordSteamPlaytimeScheduledRun({ attempted: 1, succeeded: 0, failed: 0, skipped: 1 });
    await checkSteamPlaytimeHealth();
    expect(getSteamPlaytimeHealth('alice').warning?.affected).toBe(1);
    expect(notices()).toHaveLength(1);
    updateGameSteamPlaytime(id, { medianHours: 2, sampleSize: 25 });
    await checkSteamPlaytimeHealth();
    expect(getSteamPlaytimeHealth('alice').warning).toBeNull();
    expect(getSteamPlaytimeHealth('alice').lastSampleAt).toBe(new Date().toISOString());
  });

  it('detects repeated zero yield only for previously sampleable games and keeps cached hours during recovery', async () => {
    const id = game(1);
    const sparse = game(2);
    vi.setSystemTime(new Date(NOW.getTime() - 91 * DAY));
    updateGameSteamPlaytime(id, { medianHours: 9, sampleSize: 25 });
    vi.setSystemTime(NOW);
    updateGameSteamPlaytime(sparse, null);
    fetchPlaytimes.mockResolvedValue([]);
    registerTask('steam-playtime', '30 2 * * *', skipWhileDraining(() => false, 'steam-playtime', () => syncSteamPlaytime()));
    await runTaskNow('steam-playtime');
    expect(getSteamPlaytimeHealth('alice').warning).toBeNull();
    vi.setSystemTime(new Date(NOW.getTime() + 2 * DAY));
    // Model the intervening idle monitor ticks; this case guards yield, not a
    // missed cron occurrence.
    setSetting(PLAYTIME_SCHEDULE_KEY, JSON.stringify({ expectedAt: new Date(Date.now() + DAY).toISOString(), missedAt: null }));
    const run = runTaskNow('steam-playtime');
    await vi.advanceTimersByTimeAsync(3000);
    await run;
    expect(getSteamPlaytimeHealth('alice')).toMatchObject({ state: 'stale', warning: { affected: 1 } });
    expect(getSteamPlaytimeHealth('alice').collections[0]).toMatchObject({ covered: 1, zeroYield: 1, smallSamples: 2 });
    expect(notices()[0].body).toContain('1 wishlist game');
    const second = game(3);
    updateGameSteamPlaytime(second, { medianHours: 3, sampleSize: 20 });
    expect(getSteamPlaytimeHealth('alice').state).toBe('recovering');
    updateGameSteamPlaytime(id, { medianHours: 10, sampleSize: 30 });
    expect(getSteamPlaytimeHealth('alice').warning).toBeNull();
  });

  it('delivers a real in-app notification through the scheduled wrapper, sampler and dispatcher when results are dropped upstream', async () => {
    const id = game(1);
    registerTask('steam-playtime', '30 2 * * *', skipWhileDraining(() => false, 'steam-playtime', () => syncSteamPlaytime()));
    await runTaskNow('steam-playtime');
    expect(notices()).toMatchObject([{ userId: 'alice', title: 'Steam playtime sampling needs attention' }]);
    expect(getSteamPlaytimeHealth('alice')).toMatchObject({ state: 'failure', warning: { affected: 1 }, lastSampleAt: null });
    expect(db.select().from(schema.games).where(eq(schema.games.id, id)).get()?.steamPlaytimeMissCount).toBe(0);
    expect(db.select().from(schema.syncLog).all()[0]).toMatchObject({ status: 'partial', itemsProcessed: 0, itemsFailed: 1 });
    await runTaskNow('steam-playtime');
    expect(notices()).toHaveLength(1);
    fetchPlaytimes.mockResolvedValue([]);
    await runTaskNow('steam-playtime');
    expect(getSteamPlaytimeHealth('alice').warning?.affected).toBe(1);
    vi.setSystemTime(new Date(NOW.getTime() + 2 * DAY));
    fetchPlaytimes.mockResolvedValue(Array.from({ length: 20 }, () => 120));
    await runTaskNow('steam-playtime');
    expect(getSteamPlaytimeHealth('alice').warning).toBeNull();
    expect(getSteamPlaytimeHealth('alice').collections[0].covered).toBe(1);
  });

  it('serializes sampler and independent monitor delivery for the same recipient', async () => {
    game(1);
    vi.spyOn(queries, 'getNotificationPreferences').mockReturnValue({ ...DEFAULT_PREFERENCES, categories: { ...DEFAULT_PREFERENCES.categories, system: { inApp: true, discord: true } } });
    const { promise: delivery, resolve: finish } = Promise.withResolvers<boolean>();
    const send = vi.fn(() => delivery);
    vi.spyOn(discordClient, 'getDiscordClient').mockReturnValue({ sendOperationalAlert: send } as unknown as DiscordClient);
    registerTask('steam-playtime', '30 2 * * *', skipWhileDraining(() => false, 'steam-playtime', () => syncSteamPlaytime()));
    registerTask('steam-playtime-health', '0 * * * *', checkSteamPlaytimeHealth);
    const sampler = runTaskNow('steam-playtime');
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const monitor = runTaskNow('steam-playtime-health');
    await vi.advanceTimersByTimeAsync(0);
    finish(true);
    await Promise.all([sampler, monitor]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(notices()).toMatchObject([{ userId: 'alice', title: 'Steam playtime sampling needs attention' }]);
    expect(notices()).toHaveLength(1);
    expect(getSetting('sync_health_alerted_at:steam_playtime_coverage:alice')).not.toBeNull();
  });

  it('retries undelivered warnings without starting cooldown, and respects system routing and demo restrictions', async () => {
    game(1, { steamPlaytimeMedian: 5, steamPlaytimeSampleSize: 20, steamPlaytimeMissCount: 2 });
    const create = vi.spyOn(notificationCreation, 'createNotification').mockReturnValue(null);
    await checkSteamPlaytimeHealth();
    const cooldown = 'sync_health_alerted_at:steam_playtime_coverage:alice';
    expect(getSetting(cooldown)).toBeNull();
    expect(getSteamPlaytimeHealth('alice').warning?.affected).toBe(1);
    create.mockRestore();
    await checkSteamPlaytimeHealth();
    expect(notices()).toHaveLength(1);
    expect(getSetting(cooldown)).toBe(NOW.toISOString());
    vi.setSystemTime(new Date(NOW.getTime() + 7 * DAY));
    await checkSteamPlaytimeHealth();
    expect(notices()).toHaveLength(2);
    vi.stubEnv('DEMO_MODE', 'true');
    vi.setSystemTime(new Date(NOW.getTime() + 14 * DAY));
    await checkSteamPlaytimeHealth();
    expect(notices()).toHaveLength(2);
    vi.stubEnv('DEMO_MODE', 'false');
    setSetting('notification_preferences', JSON.stringify({ ...DEFAULT_PREFERENCES, categories: { ...DEFAULT_PREFERENCES.categories, system: { inApp: false, discord: false } } }));
    await checkSteamPlaytimeHealth();
    expect(notices()).toHaveLength(2);
    expect(getSetting(cooldown)).toBe(new Date(NOW.getTime() + 7 * DAY).toISOString());
  });

  it('returns only signed-in collection counts, separates skip availability from yield, and keeps public health free of collection data', async () => {
    const id = game(1);
    game(2, {}, { userId: 'bob' });
    updateGameSteamPlaytime(id, null);
    completeSyncLog(createSyncLog('steam_playtime'), 'success', 0, undefined, 1, 0, 1);
    registerTask('steam-playtime', '30 2 * * *', async () => undefined);
    initializeSteamPlaytimeSchedule();
    const request = new NextRequest('http://localhost/api/sync/sources');
    const response = await sourcesGet(request);
    const body = await response.json();
    const playtime = body.data.sources.find((source: { source: string }) => source.source === 'steam_playtime');
    expect(playtime).toMatchObject({ source: 'steam_playtime', health: 'healthy', task: { name: 'steam-playtime' }, playtime: { state: 'insufficient_reviews', collections: [{ eligible: 1, covered: 0, smallSamples: 1 }, {}, {}, {}] } });
    vi.mocked(requireUserIdFromRequest).mockResolvedValue('bob');
    const bob = await (await sourcesGet(request)).json();
    expect(bob.data.sources.find((source: { source: string }) => source.source === 'steam_playtime').playtime.collections[0]).toMatchObject({ eligible: 1, smallSamples: 0 });
    vi.mocked(requireUserIdFromRequest).mockRejectedValue(new Error('No session'));
    expect((await sourcesGet(request)).status).toBe(401);
    const publicBody = await (await publicHealthGet()).json();
    expect(publicBody.checks).not.toHaveProperty('collections');
    expect(JSON.stringify(publicBody)).not.toContain('eligible');
  });

  it('sends weekly run statistics before any user has been set up', async () => {
    db.delete(schema.user).run();
    completeSyncLog(createSyncLog('steam_playtime'), 'partial', 0, undefined, 1, 1, 1);
    const send = vi.fn().mockResolvedValue(false);
    vi.spyOn(discordClient, 'getDiscordClient').mockReturnValue({ sendOperationalAlert: send } as unknown as DiscordClient);
    await sendWeeklyHealthSummary();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ fields: expect.arrayContaining([
      expect.objectContaining({ name: 'steam_playtime', value: 'Sampling: unknown; 0 usable samples / 1 attempts; 1 fetch failures' }),
      expect.objectContaining({ name: 'steam_library' }),
    ]) }));
  });

  it('makes the weekly summary show standing coverage warnings even without a run, rather than reporting healthy availability as useful yield', async () => {
    game(1, { steamPlaytimeMedian: 5, steamPlaytimeSampleSize: 20, steamPlaytimeMissCount: 2 });
    game(2, {}, { userId: 'bob' });
    const send = vi.fn().mockResolvedValue(false);
    vi.spyOn(discordClient, 'getDiscordClient').mockReturnValue({ sendOperationalAlert: send } as unknown as DiscordClient);
    await sendWeeklyHealthSummary();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ color: 0xf59e0b, fields: expect.arrayContaining([
      expect.objectContaining({ name: 'steam_playtime', value: expect.stringContaining('Wishlist: 1/1 covered') }),
      expect.objectContaining({ name: 'steam_playtime', value: expect.stringContaining('0 usable samples / 0 attempts') }),
      expect.objectContaining({ name: 'steam_playtime', value: expect.stringContaining('Refresh from Steam') }),
    ]) }));
  });
});
