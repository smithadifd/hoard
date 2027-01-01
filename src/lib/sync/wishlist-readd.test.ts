import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestDb, seedGame, seedUser, seedUserGame, type TestDb } from '../db/test-helpers';
import { priceAlerts, userGames } from '../db/schema';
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

function watchedState() {
  const membership = row();
  const alert = db.select().from(priceAlerts)
    .where(and(eq(priceAlerts.gameId, targetId), eq(priceAlerts.userId, USER))).get()!;
  return {
    isWishlisted: membership.isWishlisted,
    isWatchlisted: membership.isWatchlisted,
    wishlistRemovedAt: membership.wishlistRemovedAt,
    isActive: alert.isActive,
  };
}

// The clock is held still and moved by hand, so that a sync always asks Steam
// strictly later than the rows a test wrote before it.
function later() {
  vi.setSystemTime(Date.now() + 120_000);
}

function sync(signal?: AbortSignal) {
  later();
  return syncWishlist(undefined, signal, USER);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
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
  vi.useRealTimers();
  db.$client.close();
  vi.restoreAllMocks();
});

describe('wishlist answer completeness before removal', () => {
  beforeEach(() => {
    updateUserGame(targetId, { isWatchlisted: true }, USER);
  });

  it.each([
    ['a short answer', 2],
    ['an unreadable count', null],
  ] as const)('keeps the wishlist, watch and alert for %s', async (_reason, count) => {
    answer([ANCHOR], count);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await sync();
    expect(watchedState()).toEqual({
      isWishlisted: true, isWatchlisted: true, wishlistRemovedAt: null, isActive: true,
    });
    expect(client.getWishlistItemCount).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledWith(
      `[WishlistSync] Reconciliation held back: count=${count} returned=1 candidates=1`,
    );
  });

  it('removes a game and disables its watch and alert only on a confirmed answer', async () => {
    answer([ANCHOR], 1);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await sync();
    expect(watchedState()).toEqual({
      isWishlisted: false, isWatchlisted: false, wishlistRemovedAt: null, isActive: false,
    });
    expect(client.getWishlistItemCount).toHaveBeenCalledTimes(1);
    expect(warning).not.toHaveBeenCalled();
  });

  it('preserves a Hoard-only wishlist entry while removing a Steam entry omitted by a confirmed answer', async () => {
    const localId = seedGame(db, { steamAppId: 910003, title: 'Velvet Satellite' });
    seedUserGame(db, localId, { userId: USER, isWishlisted: true, wishlistedLocally: true });
    updateUserGame(localId, { isWatchlisted: true }, USER);
    const localAlert = () => db.select().from(priceAlerts)
      .where(and(eq(priceAlerts.gameId, localId), eq(priceAlerts.userId, USER))).get()!;
    const alertBefore = localAlert();
    expect(alertBefore.isActive).toBe(true);

    answer([ANCHOR], 1);
    await sync();

    expect(row(localId)).toMatchObject({
      isWishlisted: true, wishlistedLocally: true, isWatchlisted: true, wishlistRemovedAt: null,
    });
    expect(localAlert()).toEqual(alertBefore);
    expect(watchedState()).toEqual({
      isWishlisted: false, isWatchlisted: false, wishlistRemovedAt: null, isActive: false,
    });
    expect(client.getWishlistItemCount).toHaveBeenCalledTimes(1);
  });

  it('keeps the wishlist, watch and alert when cancelled before removal', async () => {
    answer([ANCHOR], 1);
    const controller = new AbortController();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    later();
    await syncWishlist(() => controller.abort(), controller.signal, USER);
    expect(watchedState()).toEqual({
      isWishlisted: true, isWatchlisted: true, wishlistRemovedAt: null, isActive: true,
    });
    expect(client.getWishlistItemCount).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledWith(
      '[WishlistSync] Reconciliation held back: count=null returned=1 candidates=1',
    );
  });

  it('keeps the wishlist, watch and alert when cancelled during the count request', async () => {
    answer([ANCHOR], 1);
    const controller = new AbortController();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    client.getWishlistItemCount.mockImplementationOnce(async () => {
      controller.abort();
      return 1;
    });
    await sync(controller.signal);
    expect(watchedState()).toEqual({
      isWishlisted: true, isWatchlisted: true, wishlistRemovedAt: null, isActive: true,
    });
    expect(client.getWishlistItemCount).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledWith(
      '[WishlistSync] Reconciliation held back: count=1 returned=1 candidates=1',
    );
  });

  it('keeps a watched game listed again after a short answer without skipping it', async () => {
    answer([ANCHOR], 2);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await sync();
    expect(watchedState()).toEqual({
      isWishlisted: true, isWatchlisted: true, wishlistRemovedAt: null, isActive: true,
    });
    answer([TARGET, ANCHOR], 2);
    const result = await sync();
    expect(watchedState()).toEqual({
      isWishlisted: true, isWatchlisted: true, wishlistRemovedAt: null, isActive: true,
    });
    expect(result.stats).toEqual({ attempted: 2, succeeded: 2, failed: 0, skipped: 0 });
    // The first run asks to confirm its removal candidate; the second has nothing
    // to remove and asks once more, only so that its count can be logged.
    expect(client.getWishlistItemCount).toHaveBeenCalledTimes(2);
    expect(warning).toHaveBeenCalledTimes(1);
  });

  it('re-reads removal candidates after a library purchase during the count request', async () => {
    answer([ANCHOR], 1);
    client.getOwnedGames.mockResolvedValue({
      game_count: 1,
      games: [{ appid: TARGET, name: 'Cloud Orchard', playtime_forever: 0, rtime_last_played: 0 }],
    });
    const purchaseStamp = '2025-03-01T00:00:00.000Z';
    client.getWishlistItemCount.mockImplementationOnce(async () => {
      await syncLibrary(undefined, undefined, USER);
      db.update(userGames).set({ wishlistRemovedAt: purchaseStamp })
        .where(and(eq(userGames.gameId, targetId), eq(userGames.userId, USER))).run();
      return 1;
    });
    await sync();
    expect(row().isOwned).toBe(true);
    expect(watchedState()).toEqual({
      isWishlisted: false, isWatchlisted: false, wishlistRemovedAt: purchaseStamp, isActive: false,
    });
    expect(client.getWishlistItemCount).toHaveBeenCalledTimes(1);
  });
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
    // Nothing is removed or unmarked, so the count is asked for only to be logged.
    expect(client.getWishlistItemCount).toHaveBeenCalledTimes(2);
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

describe('item count line', () => {
  const PREFIX = '[WishlistSync] Item count:';

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  function countLines(): string[] {
    return vi.mocked(console.log).mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.startsWith(PREFIX));
  }

  it('logs agreement with the numbers of the run when nothing needs removing', async () => {
    answer([TARGET, ANCHOR], 2);
    const result = await sync();
    expect(countLines()).toEqual([`${PREFIX} count=2 returned=2 imported=2 skipped=0 failed=0`]);
    expect(client.getWishlistItemCount).toHaveBeenCalledTimes(1);
    expect(result.stats).toEqual({ attempted: 2, succeeded: 2, failed: 0, skipped: 0 });
  });

  it('logs a disagreeing count without a warning and without changing the result', async () => {
    updateUserGame(targetId, { isWishlisted: false }, USER);
    const stamp = row().wishlistRemovedAt;
    answer([TARGET, ANCHOR], 7);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await sync();
    expect(countLines()).toEqual([`${PREFIX} count=7 returned=2 imported=1 skipped=1 failed=0`]);
    expect(warning).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ isWishlisted: false, wishlistRemovedAt: stamp });
    expect(result.stats).toEqual({ attempted: 2, succeeded: 1, failed: 0, skipped: 1 });
  });

  it.each([
    ['an unreadable count', () => client.getWishlistItemCount.mockResolvedValue(null)],
    ['a missing count', () => client.getWishlistItemCount.mockResolvedValue(undefined)],
    ['a failed request', () => client.getWishlistItemCount.mockRejectedValue(new Error('fixture count unavailable'))],
  ] as const)('logs count=null and changes nothing for %s when nothing needs removing', async (_reason, fail) => {
    updateUserGame(targetId, { isWishlisted: false }, USER);
    const stamp = row().wishlistRemovedAt;
    answer([TARGET, ANCHOR]);
    fail();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await sync();
    expect(countLines()).toEqual([`${PREFIX} count=null returned=2 imported=1 skipped=1 failed=0`]);
    expect(client.getWishlistItemCount).toHaveBeenCalledTimes(1);
    expect(warning).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ isWishlisted: false, wishlistRemovedAt: stamp });
    expect(result.stats).toEqual({ attempted: 2, succeeded: 1, failed: 0, skipped: 1 });
  });

  it('logs once, with one request, on a run that removes a game', async () => {
    answer([ANCHOR], 1);
    await sync();
    expect(row()).toMatchObject({ isWishlisted: false, wishlistRemovedAt: null });
    expect(countLines()).toEqual([`${PREFIX} count=1 returned=1 imported=1 skipped=0 failed=0`]);
    expect(client.getWishlistItemCount).toHaveBeenCalledTimes(1);
  });

  it('logs a short answer next to the existing warning and still holds the removal back', async () => {
    answer([ANCHOR], 2);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await sync();
    expect(row()).toMatchObject({ isWishlisted: true, wishlistRemovedAt: null });
    expect(countLines()).toEqual([`${PREFIX} count=2 returned=1 imported=1 skipped=0 failed=0`]);
    expect(client.getWishlistItemCount).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledWith(
      '[WishlistSync] Reconciliation held back: count=2 returned=1 candidates=1',
    );
  });

  it('still fails the sync when the count request fails on a run that would remove a game', async () => {
    answer([ANCHOR]);
    client.getWishlistItemCount.mockRejectedValue(new Error('fixture count unavailable'));
    await expect(sync()).rejects.toThrow('fixture count unavailable');
    expect(row()).toMatchObject({ isWishlisted: true, wishlistRemovedAt: null });
    expect(client.getWishlistItemCount).toHaveBeenCalledTimes(1);
  });

  it('logs count=null without asking when the sync is cancelled', async () => {
    answer([TARGET, ANCHOR]);
    const controller = new AbortController();
    controller.abort();
    await sync(controller.signal);
    expect(client.getWishlistItemCount).not.toHaveBeenCalled();
    expect(countLines()).toEqual([`${PREFIX} count=null returned=2 imported=0 skipped=0 failed=0`]);
  });

  it('writes no line for an empty answer', async () => {
    answer([]);
    await sync();
    expect(client.getWishlistItemCount).not.toHaveBeenCalled();
    expect(countLines()).toEqual([]);
  });

  it('counts distinct games and names no game, app id or account', async () => {
    answer([TARGET, ANCHOR, ANCHOR], 2);
    await sync();
    const [line] = countLines();
    expect(line).toMatch(
      /^\[WishlistSync\] Item count: count=(\d+|null) returned=2 imported=\d+ skipped=\d+ failed=\d+$/,
    );
    for (const forbidden of ['Cloud Orchard', 'Paper Comet', String(TARGET), String(ANCHOR), USER]) {
      expect(line).not.toContain(forbidden);
    }
  });

  it('still fails the sync when the count request fails on a run that would only clear a removal mark', async () => {
    updateUserGame(targetId, { isWishlisted: false }, USER);
    const stamp = row().wishlistRemovedAt;
    expect(stamp).not.toBeNull();
    answer([ANCHOR]);
    client.getWishlistItemCount.mockRejectedValue(new Error('fixture count unavailable'));
    await expect(sync()).rejects.toThrow('fixture count unavailable');
    expect(row()).toMatchObject({ isWishlisted: false, wishlistRemovedAt: stamp });
    expect(client.getWishlistItemCount).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a disagreeing count', () => client.getWishlistItemCount.mockResolvedValue(7)],
    ['an unreadable count', () => client.getWishlistItemCount.mockResolvedValue(null)],
    ['a failed request', () => client.getWishlistItemCount.mockRejectedValue(new Error('fixture count unavailable'))],
  ] as const)('keeps every wishlist entry for %s when nothing needs removing', async (_reason, given) => {
    const localId = seedGame(db, { steamAppId: 910003, title: 'Velvet Satellite' });
    seedUserGame(db, localId, { userId: USER, isWishlisted: true, wishlistedLocally: true });
    answer([TARGET, ANCHOR]);
    given();
    await sync();
    const entries = db.select({ isWishlisted: userGames.isWishlisted, wishlistRemovedAt: userGames.wishlistRemovedAt })
      .from(userGames).where(eq(userGames.userId, USER)).all();
    expect(entries).toEqual(Array(3).fill({ isWishlisted: true, wishlistRemovedAt: null }));
  });
});
