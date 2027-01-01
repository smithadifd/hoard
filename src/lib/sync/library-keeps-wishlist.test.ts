import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestDb, seedGame, seedPriceAlert, seedUserGame } from '../db/test-helpers';
import type { TestDb } from '../db/test-helpers';
import { priceAlerts, userGames } from '../db/schema';

let db: TestDb;
vi.mock('../db/index', async () => ({
  getDb: () => db,
  schema: await vi.importActual('../db/schema'),
}));

const steam = vi.hoisted(() => ({
  getOwnedGames: vi.fn(),
  getWishlist: vi.fn(),
  getWishlistItemCount: vi.fn().mockResolvedValue(null),
  getAppDetails: vi.fn(),
}));
vi.mock('../steam/client', () => ({
  getSteamClient: () => steam,
  getAndResetSteamApiCalls: () => 0,
}));
vi.mock('./net-new-prices', () => ({
  fetchNetNewPrices: vi.fn().mockResolvedValue({ snapshotted: 0 }),
}));
vi.mock('../notifications/dispatch', () => ({ emitNotification: vi.fn() }));
vi.mock('../discord/client', () => ({
  getDiscordClient: () => ({ sendPricePaidSuggestion: vi.fn() }),
}));

import { syncLibrary } from './library';
import { syncWishlist } from './wishlist';

function membership(gameId: number) {
  return db.select().from(userGames)
    .where(and(eq(userGames.gameId, gameId), eq(userGames.userId, 'default'))).get();
}

function activeAlert(gameId: number) {
  return db.select().from(priceAlerts)
    .where(and(eq(priceAlerts.gameId, gameId), eq(priceAlerts.userId, 'default'))).get()?.isActive;
}

function seedWishlist() {
  const gameId = seedGame(db, { steamAppId: 101, title: 'Lantern Orchard' });
  seedUserGame(db, gameId, { isWishlisted: true });
  seedPriceAlert(db, gameId, { isActive: true, targetPrice: 8 });
  return gameId;
}

describe('library purchase cleanup with wishlist resyncs', () => {
  beforeEach(() => {
    db = createTestDb();
    vi.clearAllMocks();
  });

  afterEach(() => {
    db.$client.close();
  });

  it('keeps the wishlist and alert when owned-games rejects', async () => {
    const gameId = seedWishlist();
    steam.getOwnedGames.mockRejectedValueOnce(new Error('Invented upstream failure'));

    await expect(syncLibrary(undefined, undefined, 'default')).rejects.toThrow('Invented upstream failure');

    expect(membership(gameId)).toMatchObject({ isWishlisted: true, isOwned: false, wishlistRemovedAt: null });
    expect(activeAlert(gameId)).toBe(true);
  });

  it('keeps the wishlist and alert when owned-games is empty', async () => {
    const gameId = seedWishlist();
    steam.getOwnedGames.mockResolvedValueOnce({ game_count: 0, games: [] });

    await syncLibrary(undefined, undefined, 'default');

    expect(membership(gameId)).toMatchObject({ isWishlisted: true, isOwned: false, wishlistRemovedAt: null });
    expect(activeAlert(gameId)).toBe(true);
  });

  it('keeps a purchase removed while Steam lags and after Steam catches up', async () => {
    const gameId = seedWishlist();
    const otherId = seedGame(db, { steamAppId: 102, title: 'Clockwork Meadow' });
    seedUserGame(db, otherId, { isWishlisted: true });
    steam.getOwnedGames.mockResolvedValue({
      game_count: 1,
      games: [{ appid: 101, name: 'Lantern Orchard', playtime_forever: 0, rtime_last_played: 0, img_icon_url: '' }],
    });
    steam.getWishlist.mockResolvedValue([
      { appid: 101, priority: 0, date_added: 0 },
      { appid: 102, priority: 1, date_added: 0 },
    ]);

    const expectPurchased = () => {
      expect(membership(gameId)).toMatchObject({ isWishlisted: false, isOwned: true });
      expect(membership(gameId)?.wishlistRemovedAt).toEqual(expect.any(String));
      expect(activeAlert(gameId)).toBe(false);
      expect(membership(otherId)).toMatchObject({ isWishlisted: true, isOwned: false, wishlistRemovedAt: null });
    };

    await syncLibrary(undefined, undefined, 'default');
    expectPurchased();
    await syncWishlist(undefined, undefined, 'default');
    expectPurchased();
    await syncWishlist(undefined, undefined, 'default');
    expectPurchased();

    steam.getWishlist.mockResolvedValue([{ appid: 102, priority: 1, date_added: 0 }]);
    await syncWishlist(undefined, undefined, 'default');
    expectPurchased();
    await syncWishlist(undefined, undefined, 'default');
    expectPurchased();
    await syncLibrary(undefined, undefined, 'default');
    expectPurchased();
    expect(steam.getAppDetails).not.toHaveBeenCalled();
  });
});
