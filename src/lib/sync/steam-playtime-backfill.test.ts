import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, seedGame, seedPriceSnapshot, seedUser, seedUserGame, type TestDb } from '../db/test-helpers';
import * as schema from '../db/schema';
import type { ReviewPlaytimeRead } from '../steam/client';

// The real batch query, sampler and writers over an in-memory SQLite; only the
// Steam reviews endpoint is faked.
let db: TestDb;
vi.mock('../db/index', () => ({ getDb: () => db }));
const readReviewPlaytimes = vi.fn<(appId: number) => Promise<ReviewPlaytimeRead>>();
vi.mock('../steam/client', () => ({
  getSteamClient: () => ({ readReviewPlaytimes }),
  getAndResetSteamApiCalls: () => 0,
}));

import {
  getGamesForSteamPlaytimeSync,
  getLatestPriceSnapshots,
  getSetting,
  recordSteamPlaytimeFailure,
  setSetting,
  updateGameSteamPlaytime,
} from '../db/queries';
import { syncSteamPlaytime } from './steam-playtime';
import { getSteamPlaytimeHealth } from './steam-playtime-health';
import { readPlaytimeObservation } from './steam-playtime-state';
import { STEAM_PLAYTIME_CATCH_UP_PER_RUN, STEAM_PLAYTIME_OWNED_SLOTS } from '../freshness';

const NOW = new Date('2026-12-20T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const usable = (n = 25): ReviewPlaytimeRead => ({ status: 'complete', playtimes: Array.from({ length: n }, () => 120) });

let nextAppId = 1;
function game(
  title: string,
  overrides: Partial<typeof schema.games.$inferInsert> = {},
  ...memberships: Array<Partial<typeof schema.userGames.$inferInsert>>
): number {
  const id = seedGame(db, { steamAppId: nextAppId++, title, isReleased: true, ...overrides });
  for (const membership of memberships) seedUserGame(db, id, { userId: 'alice', ...membership });
  return id;
}

function setGame(id: number, values: Partial<typeof schema.games.$inferInsert>) {
  db.update(schema.games).set(values).where(eq(schema.games.id, id)).run();
}

function readGame(id: number) {
  return db.select().from(schema.games).where(eq(schema.games.id, id)).get()!;
}

function titles(now: Date = NOW, batchSize?: number): string[] {
  return getGamesForSteamPlaytimeSync(now, batchSize).map((g) => g.title);
}

/** A game whose misses were all counted before attempts were recorded (the outage era). */
function parkedBeforeTheFix(title: string, misses = 3, membership: Partial<typeof schema.userGames.$inferInsert> = { isWishlisted: true }): number {
  const id = game(title, { steamPlaytimeMissCount: misses }, membership);
  setGame(id, { steamPlaytimeUpdatedAt: new Date(NOW.getTime() - 5 * DAY).toISOString() });
  return id;
}

async function runSync() {
  const run = syncSteamPlaytime();
  await vi.advanceTimersByTimeAsync(200_000);
  return run;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  db = createTestDb();
  nextAppId = 1;
  for (const id of ['alice', 'bob', 'carol']) seedUser(db, { id, email: `${id}@example.test` });
  readReviewPlaytimes.mockReset().mockResolvedValue(usable());
});
afterEach(() => {
  vi.useRealTimers();
  db.$client.close();
});

describe('Steam playtime batch selection', () => {
  it('lists a game held by several users and collections once, as a wishlist game', () => {
    const shared = game('Shared', {}, { isWishlisted: true }, { userId: 'bob', isWishlisted: true }, { userId: 'carol', isOwned: true });

    const batch = getGamesForSteamPlaytimeSync(NOW);

    expect(batch).toEqual([{ id: shared, title: 'Shared', steamAppId: expect.any(Number), reason: 'missing' }]);
  });

  it('samples owned games, and skips confirmed-unreleased, locally removed and watch-only games', () => {
    game('Owned', {}, { isOwned: true });
    game('Owned unreleased', { isReleased: false }, { isOwned: true });
    game('Owned unknown release', { isReleased: null }, { isOwned: true });
    game('Removed', {}, { isWishlisted: true, wishlistRemovedAt: NOW.toISOString() });
    game('Watch only', {}, { isWatchlisted: true });

    expect(titles().sort()).toEqual(['Owned', 'Owned unknown release']);
  });

  it('keeps owned games moving under wishlist pressure, spread through the batch', () => {
    for (let i = 0; i < 70; i++) game(`Wish ${i}`, { reviewCount: 1000 - i }, { isWishlisted: true });
    for (let i = 0; i < 3; i++) game(`Owned ${i}`, {}, { isOwned: true });

    const batch = titles();

    expect(batch).toHaveLength(50);
    expect(new Set(batch).size).toBe(50);
    expect(batch.filter((t) => t.startsWith('Owned'))).toEqual(['Owned 0', 'Owned 1', 'Owned 2']);
    // The first owned game sits early in the run, so a throttled or cancelled
    // run still reaches it; the wishlist head still goes first.
    expect(batch[0]).toBe('Wish 0');
    expect(batch.slice(0, 15).some((t) => t.startsWith('Owned'))).toBe(true);
  });

  it(`holds at most ${STEAM_PLAYTIME_OWNED_SLOTS} places for owned games, and gives unused places to the wishlist`, () => {
    for (let i = 0; i < 60; i++) game(`Wish ${i}`, {}, { isWishlisted: true });
    for (let i = 0; i < 60; i++) game(`Owned ${i}`, {}, { isOwned: true });

    expect(titles().filter((t) => t.startsWith('Owned'))).toHaveLength(STEAM_PLAYTIME_OWNED_SLOTS);

    db.delete(schema.userGames).where(eq(schema.userGames.isWishlisted, true)).run();
    expect(titles()).toHaveLength(50);
  });

  it('moves games that keep failing behind games that have not been tried', () => {
    const a = game('A', { reviewCount: 300 }, { isWishlisted: true });
    const b = game('B', { reviewCount: 200 }, { isWishlisted: true });
    game('C', { reviewCount: 100 }, { isWishlisted: true });
    expect(titles(NOW, 2)).toEqual(['A', 'B']);

    recordSteamPlaytimeFailure(a);
    recordSteamPlaytimeFailure(b);

    expect(titles(NOW, 2)).toEqual(['C', 'A']);
  });

  it('matches the Wishlist and Library coverage denominators', () => {
    game('Wish', {}, { isWishlisted: true });
    game('Owned', {}, { isOwned: true });
    game('Both', {}, { isWishlisted: true, isOwned: true });
    game('Unknown release', { isReleased: null }, { isOwned: true });
    game('Unreleased', { isReleased: false }, { isWishlisted: true, isOwned: true });
    game('Removed', {}, { isWishlisted: true, wishlistRemovedAt: NOW.toISOString() });
    game('Watch only', {}, { isWatchlisted: true });

    const health = getSteamPlaytimeHealth('alice', NOW);
    const [wishlist, library] = health.collections;
    const batch = getGamesForSteamPlaytimeSync(NOW);

    // Nothing has a sample yet, so every eligible game is due: the batch is
    // exactly the union of the two denominators.
    expect(wishlist.eligible + library.eligible - 1).toBe(batch.length); // 'Both' counts in each
    expect(batch.map((g) => g.title).sort()).toEqual(['Both', 'Owned', 'Unknown release', 'Wish']);
  });
});

describe('catch-up for misses counted before unreadable responses stopped counting', () => {
  it('gives a parked game one early attempt, and respects the backoff of a real small sample', () => {
    parkedBeforeTheFix('Parked');
    const sparse = parkedBeforeTheFix('Sparse');
    // Sparse's last miss was a readable answer with too few reviews.
    vi.setSystemTime(new Date(NOW.getTime() - 5 * DAY));
    updateGameSteamPlaytime(sparse, null);
    vi.setSystemTime(NOW);

    expect(getGamesForSteamPlaytimeSync(NOW)).toEqual([expect.objectContaining({ title: 'Parked', reason: 'catch_up' })]);
  });

  it(`takes at most ${STEAM_PLAYTIME_CATCH_UP_PER_RUN} catch-up games per run, alongside regular work`, () => {
    for (let i = 0; i < 15; i++) parkedBeforeTheFix(`Parked ${i}`);
    game('New', {}, { isWishlisted: true });

    const batch = getGamesForSteamPlaytimeSync(NOW);

    expect(batch.filter((g) => g.reason === 'catch_up')).toHaveLength(STEAM_PLAYTIME_CATCH_UP_PER_RUN);
    expect(batch.map((g) => g.title)).toContain('New');
  });

  it('reserves catch-up capacity for owned games only while regular owned work leaves reserved slots unfilled', () => {
    for (let i = 0; i < 10; i++) parkedBeforeTheFix(`Wish catch-up ${i}`);
    const owned = parkedBeforeTheFix('Owned catch-up', 3, { isOwned: true });

    const batch = getGamesForSteamPlaytimeSync(NOW);
    expect(batch.map((g) => g.id)).toContain(owned);
    expect(batch.filter((g) => g.reason === 'catch_up')).toHaveLength(STEAM_PLAYTIME_CATCH_UP_PER_RUN);
    expect(batch.filter((g) => g.title.startsWith('Wish catch-up')).map((g) => g.title))
      .toEqual(Array.from({ length: 9 }, (_, i) => `Wish catch-up ${i}`));

    for (let i = 0; i < STEAM_PLAYTIME_OWNED_SLOTS - 1; i++) game(`Owned regular ${i}`, {}, { isOwned: true });
    expect(getGamesForSteamPlaytimeSync(NOW).map((g) => g.id)).toContain(owned);

    game('Owned regular last', {}, { isOwned: true });
    const filled = getGamesForSteamPlaytimeSync(NOW);
    expect(filled.filter((g) => g.title.startsWith('Wish catch-up'))).toHaveLength(10);
    expect(filled.filter((g) => g.title.startsWith('Owned regular'))).toHaveLength(STEAM_PLAYTIME_OWNED_SLOTS);
    expect(filled.map((g) => g.id)).not.toContain(owned);
  });

  it('applies to owned games too, and to cached medians held back by old misses', () => {
    parkedBeforeTheFix('Owned parked', 3, { isOwned: true });
    const cached = parkedBeforeTheFix('Cached', 3);
    setGame(cached, { steamPlaytimeMedian: 7, steamPlaytimeSampleSize: 40 });

    expect(getGamesForSteamPlaytimeSync(NOW).map((g) => [g.title, g.reason])).toEqual([
      ['Cached', 'catch_up'],
      ['Owned parked', 'catch_up'],
    ]);
  });

  it('ends after a readable answer, survives a failed attempt, and never resets the miss count', async () => {
    const recovered = parkedBeforeTheFix('Recovered');
    const small = parkedBeforeTheFix('Small');
    const failing = parkedBeforeTheFix('Failing');
    readReviewPlaytimes.mockImplementation(async (appId) => {
      if (appId === readGame(recovered).steamAppId) return usable(30);
      if (appId === readGame(small).steamAppId) return { status: 'complete', playtimes: [60, 60] };
      return { status: 'unavailable' };
    });

    const result = await runSync();

    expect(result.stats).toEqual({ attempted: 3, succeeded: 1, failed: 1, skipped: 1 });
    expect(readGame(recovered)).toMatchObject({ steamPlaytimeMedian: 2, steamPlaytimeMissCount: 0 });
    expect(readGame(small).steamPlaytimeMissCount).toBe(4);
    expect(readGame(failing)).toMatchObject({ steamPlaytimeMissCount: 3, steamPlaytimeUpdatedAt: new Date(NOW.getTime() - 5 * DAY).toISOString() });

    // Next day: only the failed one is still owed its catch-up attempt.
    expect(getGamesForSteamPlaytimeSync(new Date(NOW.getTime() + DAY)).map((g) => [g.title, g.reason])).toEqual([['Failing', 'catch_up']]);
  });
});

describe('failures keep good data, and a later run rescores', () => {
  it('keeps the cached median, its date and the miss count through throttling, then rescores on the next good read', async () => {
    const sampledAt = new Date(NOW.getTime() - 100 * DAY).toISOString();
    const id = game('Cached', { hltbMain: 10, reviewScore: 90, reviewCount: 1000, releaseDate: 'Jan 1, 2020' }, { isWishlisted: true, playtimeSource: 'steam_reviews' });
    const later = game('Later', { reviewCount: 1, releaseDate: 'Jan 1, 2020' }, { isWishlisted: true });
    vi.setSystemTime(new Date(sampledAt));
    updateGameSteamPlaytime(id, { medianHours: 5, sampleSize: 40 });
    updateGameSteamPlaytime(later, { medianHours: 3, sampleSize: 40 });
    vi.setSystemTime(NOW);
    seedPriceSnapshot(db, id, { priceCurrent: 20, priceRegular: 40, historicalLowPrice: 20, isHistoricalLow: true, dealScore: 0 });
    readReviewPlaytimes.mockResolvedValue({ status: 'throttled' });

    const throttled = await runSync();

    expect(throttled.message).toContain('stopped: Steam throttled');
    expect(readReviewPlaytimes).toHaveBeenCalledTimes(1);
    expect(readGame(id)).toMatchObject({
      steamPlaytimeMedian: 5, steamPlaytimeSampleSize: 40, steamPlaytimeMissCount: 0, steamPlaytimeUpdatedAt: sampledAt,
    });
    expect(readPlaytimeObservation(getSetting(`steam_playtime_observation:${id}`))).toMatchObject({ outcome: 'failure', sampledAt });
    // The run stopped before the next game: it is untouched and still due.
    expect(readGame(later)).toMatchObject({ steamPlaytimeMedian: 3, steamPlaytimeUpdatedAt: sampledAt });
    expect(readPlaytimeObservation(getSetting(`steam_playtime_observation:${later}`))?.outcome).toBe('sample');
    expect(getLatestPriceSnapshots([id]).get(id)?.dealScore).toBe(0);

    vi.setSystemTime(new Date(NOW.getTime() + DAY));
    readReviewPlaytimes.mockResolvedValue({ status: 'complete', playtimes: Array.from({ length: 30 }, () => 2400) });
    const recovered = await runSync();

    expect(recovered.stats).toMatchObject({ succeeded: 2, failed: 0 });
    expect(readGame(id)).toMatchObject({ steamPlaytimeMedian: 40, steamPlaytimeSampleSize: 30, steamPlaytimeMissCount: 0 });
    expect(readPlaytimeObservation(getSetting(`steam_playtime_observation:${id}`))).toMatchObject({ outcome: 'sample', failurePending: false });
    expect(getLatestPriceSnapshots([id]).get(id)?.dealScore).toBeGreaterThan(0);
  });

  it('records readAt only for readable answers, and keeps it through a later failure', () => {
    const id = game('Tracked', {}, { isWishlisted: true });
    updateGameSteamPlaytime(id, null);
    const readAt = NOW.toISOString();
    vi.setSystemTime(new Date(NOW.getTime() + DAY));
    recordSteamPlaytimeFailure(id);

    expect(readPlaytimeObservation(getSetting(`steam_playtime_observation:${id}`))).toMatchObject({ outcome: 'failure', readAt });

    // An observation written before readAt existed still proves a read when
    // its last outcome was a small sample.
    const legacy = game('Legacy', {}, { isWishlisted: true });
    setSetting(`steam_playtime_observation:${legacy}`, JSON.stringify({ attemptedAt: readAt, sampledAt: null, outcome: 'small', failurePending: false }));
    recordSteamPlaytimeFailure(legacy);
    expect(readPlaytimeObservation(getSetting(`steam_playtime_observation:${legacy}`))?.readAt).toBe(readAt);
  });

  it('derives legacy readAt from readable outcomes, but never from a failed attempt', () => {
    const attemptedAt = new Date(NOW.getTime() - 5 * DAY).toISOString();
    const ids = new Map<string, number>();
    for (const outcome of ['sample', 'small', 'failure'] as const) {
      const id = parkedBeforeTheFix(`Legacy ${outcome}`);
      ids.set(outcome, id);
      setSetting(`steam_playtime_observation:${id}`, JSON.stringify({
        attemptedAt, sampledAt: outcome === 'sample' ? attemptedAt : null,
        outcome, failurePending: outcome === 'failure',
      }));

      recordSteamPlaytimeFailure(id);
      expect(readPlaytimeObservation(getSetting(`steam_playtime_observation:${id}`))?.readAt)
        .toBe(outcome === 'failure' ? null : attemptedAt);

      // A second outage must retain the original readable date, not replace it
      // with the more recent failed attempt.
      vi.setSystemTime(new Date(NOW.getTime() + DAY));
      recordSteamPlaytimeFailure(id);
      expect(readPlaytimeObservation(getSetting(`steam_playtime_observation:${id}`))?.readAt)
        .toBe(outcome === 'failure' ? null : attemptedAt);
      vi.setSystemTime(NOW);
    }

    expect(getGamesForSteamPlaytimeSync(NOW).map((g) => g.id)).toEqual([ids.get('failure')]);
  });
});
