import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestDb, seedGame, seedUser, seedUserGame, type TestDb } from '../db/test-helpers';
import { priceAlerts, userGames } from '../db/schema';
import { updateUserGame } from '../db/queries';
import { getSteamClient, type SteamClient } from '../steam/client';
import { syncWishlist } from './wishlist';

// Two syncs can overlap (a scheduled run and a manual one), and a person can
// change a game while a sync waits on Steam. A sync must only remove a game,
// or clear a removal mark, that it judged before its count request.

let db: TestDb;
vi.mock('../db/index', () => ({ getDb: () => db }));
vi.mock('../steam/client', () => ({
  getSteamClient: vi.fn(),
  getAndResetSteamApiCalls: () => 0,
}));
vi.mock('../notifications/dispatch', () => ({ emitNotification: vi.fn() }));

const client = {
  getWishlist: vi.fn(),
  getWishlistItemCount: vi.fn(),
  getAppDetails: vi.fn(),
  getReviewSummary: vi.fn(),
};
const USER = 'fixture-user';
const ANCHOR = 920001;
const GONE = 920002;
const LOST = 920003;
const GAINED = 920004;
const FRESH = 920005;
let anchorId: number;
let goneId: number;
let lostId: number;
let gainedId: number;

function entries(appIds: number[]) {
  return appIds.map((appid) => ({ appid, priority: 0, date_added: 1700000000 }));
}

function state(gameId: number) {
  const membership = db.select().from(userGames)
    .where(and(eq(userGames.gameId, gameId), eq(userGames.userId, USER))).get()!;
  const alert = db.select().from(priceAlerts)
    .where(and(eq(priceAlerts.gameId, gameId), eq(priceAlerts.userId, USER))).get();
  return {
    isWishlisted: membership.isWishlisted,
    isWatchlisted: membership.isWatchlisted,
    wishlistRemovedAt: membership.wishlistRemovedAt,
    alertActive: alert?.isActive ?? null,
  };
}

function sync() {
  return syncWishlist(undefined, undefined, USER);
}

// Drive a run whose detail loop waits on the 3s rate-limit timer.
async function finish<T>(run: Promise<T>): Promise<T> {
  let done = false;
  run.then(() => { done = true; }, () => { done = true; });
  while (!done) await vi.advanceTimersByTimeAsync(1000);
  return run;
}

const kept = { isWishlisted: true, isWatchlisted: true, wishlistRemovedAt: null, alertActive: true };
const removedBySync = { isWishlisted: false, isWatchlisted: false, wishlistRemovedAt: null, alertActive: false };

beforeEach(() => {
  vi.resetAllMocks();
  db = createTestDb();
  seedUser(db, { id: USER, email: 'fixture@example.invalid' });
  anchorId = seedGame(db, { steamAppId: ANCHOR, title: 'Paper Comet' });
  goneId = seedGame(db, { steamAppId: GONE, title: 'Cloud Orchard' });
  lostId = seedGame(db, { steamAppId: LOST, title: 'Salt Harbor' });
  gainedId = seedGame(db, { steamAppId: GAINED, title: 'Tin Lantern' });
  seedUserGame(db, anchorId, { userId: USER, isWishlisted: true });
  seedUserGame(db, goneId, { userId: USER, isWishlisted: true });
  updateUserGame(goneId, { isWatchlisted: true }, USER);
  seedUserGame(db, lostId, { userId: USER, isWishlisted: true });
  // Watched but not wishlisted: the game Steam gains between the two answers.
  seedUserGame(db, gainedId, { userId: USER, isWishlisted: false });
  updateUserGame(gainedId, { isWatchlisted: true }, USER);
  client.getReviewSummary.mockResolvedValue(null);
  vi.mocked(getSteamClient).mockReturnValue(client as unknown as SteamClient);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  db.$client.close();
  vi.restoreAllMocks();
});

describe('overlapping wishlist syncs', () => {
  it('keeps a game a newer sync wishlisted while the older one waited for the count', async () => {
    expect(state(gainedId)).toEqual({ ...kept, isWishlisted: false });
    // The older run saw [ANCHOR, LOST]; Steam then gained GAINED and lost LOST,
    // so the count still equals the older answer's size.
    client.getWishlist
      .mockResolvedValueOnce(entries([ANCHOR, LOST]))
      .mockResolvedValueOnce(entries([ANCHOR, GAINED]));
    client.getWishlistItemCount
      .mockImplementationOnce(async () => {
        await sync();
        return 2;
      })
      // The newer run's own count is unreadable, so only the older run removes.
      .mockResolvedValueOnce(null);

    await sync();

    expect(client.getWishlistItemCount).toHaveBeenCalledTimes(2);
    expect(state(gainedId)).toEqual(kept);
    expect(state(goneId)).toEqual(removedBySync);
  });

  it('keeps a game a newer sync wishlisted during the older run’s detail loop', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    // The older run saw [ANCHOR, FRESH]; FRESH is new to Hoard, so its details
    // are fetched before the count request. Steam then gained GAINED and lost FRESH.
    client.getWishlist
      .mockResolvedValueOnce(entries([ANCHOR, FRESH]))
      .mockResolvedValueOnce(entries([ANCHOR, GAINED]));
    client.getAppDetails.mockImplementationOnce(async () => {
      await finish(sync());
      return { name: 'North Tide' };
    });
    client.getWishlistItemCount
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(2);

    await finish(sync());

    expect(client.getWishlistItemCount).toHaveBeenCalledTimes(2);
    expect(state(gainedId)).toEqual(kept);
    expect(state(goneId)).toEqual(removedBySync);
  });
});

describe('a person’s change during the count request', () => {
  it('keeps a game re-added from the game page, with its watch and alert', async () => {
    updateUserGame(gainedId, { isWishlisted: false }, USER);
    updateUserGame(gainedId, { isWatchlisted: true }, USER);
    expect(state(gainedId).wishlistRemovedAt).not.toBeNull();
    expect(state(gainedId)).toMatchObject({ isWishlisted: false, isWatchlisted: true, alertActive: true });
    client.getWishlist.mockResolvedValueOnce(entries([ANCHOR, LOST, GONE]));
    client.getWishlistItemCount.mockImplementationOnce(async () => {
      // The game page sends only the wishlist flag.
      updateUserGame(gainedId, { isWishlisted: true }, USER);
      return 3;
    });

    await sync();

    expect(client.getWishlistItemCount).toHaveBeenCalledTimes(1);
    expect(state(gainedId)).toEqual(kept);
  });

  it('keeps a removal mark the person set while the sync waited', async () => {
    client.getWishlist.mockResolvedValueOnce(entries([ANCHOR, LOST]));
    let stamp: string | null = null;
    client.getWishlistItemCount.mockImplementationOnce(async () => {
      updateUserGame(goneId, { isWishlisted: false }, USER);
      stamp = state(goneId).wishlistRemovedAt;
      return 2;
    });

    await sync();

    expect(stamp).not.toBeNull();
    expect(state(goneId)).toEqual({
      isWishlisted: false, isWatchlisted: false, wishlistRemovedAt: stamp, alertActive: false,
    });
  });
});

describe('removal with no overlap', () => {
  it('removes absent games and clears marks, including the ones its own removals made', async () => {
    updateUserGame(gainedId, { isWishlisted: false }, USER);
    const localId = seedGame(db, { steamAppId: 920006, title: 'Velvet Satellite' });
    seedUserGame(db, localId, { userId: USER, isWishlisted: true, wishlistedLocally: true });
    const ownedId = seedGame(db, { steamAppId: 920007, title: 'Amber Loom' });
    seedUserGame(db, ownedId, { userId: USER, isOwned: true, wishlistRemovedAt: '2025-01-01T00:00:00.000Z' });
    client.getWishlist.mockResolvedValueOnce(entries([ANCHOR, LOST]));
    client.getWishlistItemCount.mockResolvedValueOnce(2);

    await sync();

    expect(state(goneId)).toEqual(removedBySync);
    expect(state(gainedId)).toEqual(removedBySync);
    expect(state(localId)).toMatchObject({ isWishlisted: true, wishlistRemovedAt: null });
    expect(state(ownedId).wishlistRemovedAt).toBe('2025-01-01T00:00:00.000Z');
    expect(state(anchorId)).toMatchObject({ isWishlisted: true, wishlistRemovedAt: null });
    expect(state(lostId)).toMatchObject({ isWishlisted: true, wishlistRemovedAt: null });
  });
});
