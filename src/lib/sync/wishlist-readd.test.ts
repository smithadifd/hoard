import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestDb, seedGame, seedUser, seedUserGame, type TestDb } from '../db/test-helpers';
import { userGames } from '../db/schema';
import { updateUserGame } from '../db/queries';
import { getSteamClient, type SteamClient } from '../steam/client';
import { syncLibrary } from './library';
import { syncWishlist } from './wishlist';

let db: TestDb;
vi.mock('../db/index', () => ({ getDb: () => db }));
vi.mock('../steam/client', () => ({
  getSteamClient: vi.fn(),
  getAndResetSteamApiCalls: () => 0,
}));
vi.mock('../notifications/dispatch', () => ({ emitNotification: vi.fn() }));
vi.mock('./net-new-prices', () => ({ fetchNetNewPrices: vi.fn() }));

const client = {
  getWishlist: vi.fn(),
  getWishlistItemCount: vi.fn(),
  getOwnedGames: vi.fn(),
};
const USER = 'fixture-user';
const OTHER = 'fixture-other';
const TARGET = 910001;
const ANCHOR = 910002;
let targetId: number;

function answer(appIds: number[], count: number | null = new Set(appIds).size): void {
  client.getWishlist.mockResolvedValue(appIds.map((appid) => ({ appid, priority: 0, date_added: 1700000000 })));
  client.getWishlistItemCount.mockResolvedValue(count);
}

function row(gameId = targetId, userId = USER) {
  return db.select().from(userGames)
    .where(and(eq(userGames.gameId, gameId), eq(userGames.userId, userId))).get()!;
}

function sync(signal?: AbortSignal) {
  return syncWishlist(undefined, signal, USER);
}

beforeEach(() => {
  vi.resetAllMocks();
  db = createTestDb();
  seedUser(db, { id: USER, email: 'fixture@example.invalid' });
  seedUser(db, { id: OTHER, email: 'other@example.invalid' });
  targetId = seedGame(db, { steamAppId: TARGET, title: 'Cloud Orchard' });
  const anchorId = seedGame(db, { steamAppId: ANCHOR, title: 'Paper Comet' });
  seedUserGame(db, targetId, { userId: USER, isWishlisted: true });
  seedUserGame(db, anchorId, { userId: USER, isWishlisted: true });
  vi.mocked(getSteamClient).mockReturnValue(client as unknown as SteamClient);
});

afterEach(() => {
  db.$client.close();
  vi.restoreAllMocks();
});

describe('wishlist removal reconciliation', () => {
  it('re-adds a sync-removed game after a complete answer, using distinct app ids', async () => {
    answer([ANCHOR, ANCHOR], 1);
    await sync();
    expect(row()).toMatchObject({ isWishlisted: false, wishlistRemovedAt: null });
    answer([TARGET, ANCHOR]);
    const result = await sync();
    expect(row()).toMatchObject({ isWishlisted: true, wishlistRemovedAt: null });
    expect(result.stats).toEqual({ attempted: 2, succeeded: 2, failed: 0, skipped: 0 });
  });

  it('re-adds a Hoard-removed game only after a complete answer omits it', async () => {
    updateUserGame(targetId, { isWishlisted: false }, USER);
    db.update(userGames).set({ isOwned: null }).where(eq(userGames.gameId, targetId)).run();
    answer([ANCHOR]);
    await sync();
    expect(row()).toMatchObject({ isWishlisted: false, wishlistRemovedAt: null, isOwned: null });
    answer([TARGET, ANCHOR]);
    const result = await sync();
    expect(row()).toMatchObject({ isWishlisted: true, wishlistRemovedAt: null });
    expect(result.stats.skipped).toBe(0);
  });

  it('keeps a Hoard removal while Steam still lists the game over two more syncs', async () => {
    updateUserGame(targetId, { isWishlisted: false }, USER);
    const stamp = row().wishlistRemovedAt;
    answer([TARGET, ANCHOR]);
    for (let run = 0; run < 2; run++) {
      const result = await sync();
      expect(row()).toMatchObject({ isWishlisted: false, wishlistRemovedAt: stamp });
      expect(result.stats.skipped).toBe(1);
    }
    expect(client.getWishlistItemCount).not.toHaveBeenCalled();
  });

  it('keeps a stamp after a partial answer and skips the later listed game', async () => {
    updateUserGame(targetId, { isWishlisted: false }, USER);
    const stamp = row().wishlistRemovedAt;
    answer([ANCHOR], 2);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await sync();
    expect(row().wishlistRemovedAt).toBe(stamp);
    expect(warning).toHaveBeenCalledTimes(1);
    answer([TARGET, ANCHOR]);
    await sync();
    expect(row()).toMatchObject({ isWishlisted: false, wishlistRemovedAt: stamp });
    warning.mockRestore();
  });

  it('keeps stamps for an unreadable count and a failed wishlist request', async () => {
    updateUserGame(targetId, { isWishlisted: false }, USER);
    const stamp = row().wishlistRemovedAt;
    answer([ANCHOR], null);
    await sync();
    expect(row().wishlistRemovedAt).toBe(stamp);
    client.getWishlist.mockRejectedValueOnce(new Error('fixture wishlist unavailable'));
    client.getWishlistItemCount.mockClear();
    await expect(sync()).rejects.toThrow('fixture wishlist unavailable');
    expect(row().wishlistRemovedAt).toBe(stamp);
    expect(client.getWishlistItemCount).not.toHaveBeenCalled();
  });

  it('leaves stamps alone for an empty answer without asking for the count', async () => {
    updateUserGame(targetId, { isWishlisted: false }, USER);
    const stamp = row().wishlistRemovedAt;
    answer([]);
    await sync();
    expect(row()).toMatchObject({ isWishlisted: false, wishlistRemovedAt: stamp });
    expect(client.getWishlistItemCount).not.toHaveBeenCalled();
  });

  it('leaves stamps alone when cancelled before processing or during the count request', async () => {
    updateUserGame(targetId, { isWishlisted: false }, USER);
    const stamp = row().wishlistRemovedAt;
    answer([ANCHOR]);
    const before = new AbortController();
    before.abort();
    await sync(before.signal);
    expect(row().wishlistRemovedAt).toBe(stamp);
    expect(client.getWishlistItemCount).not.toHaveBeenCalled();
    const during = new AbortController();
    client.getWishlistItemCount.mockImplementationOnce(async () => {
      during.abort();
      return 1;
    });
    await sync(during.signal);
    expect(row().wishlistRemovedAt).toBe(stamp);
  });

  it('keeps a bought and owned game removed after real library purchase cleanup', async () => {
    client.getOwnedGames.mockResolvedValue({
      game_count: 1,
      games: [{ appid: TARGET, name: 'Cloud Orchard', playtime_forever: 0, rtime_last_played: 0 }],
    });
    await syncLibrary(undefined, undefined, USER);
    const stamp = row().wishlistRemovedAt;
    expect(stamp).not.toBeNull();
    expect(row()).toMatchObject({ isOwned: true, isWishlisted: false });
    answer([ANCHOR]);
    await sync();
    expect(row().wishlistRemovedAt).toBe(stamp);
    answer([TARGET, ANCHOR]);
    await sync();
    expect(row()).toMatchObject({ isOwned: true, isWishlisted: false, wishlistRemovedAt: stamp });
  });

  it('keeps the purchase stamp when a library purchase completes during the count request', async () => {
    updateUserGame(targetId, { isWishlisted: false }, USER);
    answer([ANCHOR]);
    client.getOwnedGames.mockResolvedValue({
      game_count: 1,
      games: [{ appid: TARGET, name: 'Cloud Orchard', playtime_forever: 0, rtime_last_played: 0 }],
    });
    let purchaseStamp: string | null = null;
    client.getWishlistItemCount.mockImplementationOnce(async () => {
      await syncLibrary(undefined, undefined, USER);
      purchaseStamp = row().wishlistRemovedAt;
      expect(purchaseStamp).not.toBeNull();
      return 1;
    });
    await sync();
    expect(row()).toMatchObject({ isOwned: true, isWishlisted: false, wishlistRemovedAt: purchaseStamp });
    answer([TARGET, ANCHOR]);
    await sync();
    expect(row()).toMatchObject({ isOwned: true, isWishlisted: false, wishlistRemovedAt: purchaseStamp });
  });

  it('clears only this user’s stamp, leaving another user’s same-game and other-game stamps intact', async () => {
    updateUserGame(targetId, { isWishlisted: false }, USER);
    seedUserGame(db, targetId, { userId: OTHER, wishlistRemovedAt: '2025-01-01T00:00:00.000Z' });
    const otherGame = seedGame(db, { steamAppId: 910003, title: 'Amber Loom' });
    seedUserGame(db, otherGame, { userId: OTHER, wishlistRemovedAt: '2025-02-01T00:00:00.000Z' });
    const otherRows = [row(targetId, OTHER), row(otherGame, OTHER)];
    answer([ANCHOR]);
    await sync();
    expect(row().wishlistRemovedAt).toBeNull();
    expect([row(targetId, OTHER), row(otherGame, OTHER)]).toEqual(otherRows);
  });
});
