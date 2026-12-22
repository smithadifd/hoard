import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, seedGame } from '../db/test-helpers';
import type { TestDb } from '../db/test-helpers';
import { games, priceSnapshots } from '../db/schema';
import type { ITADHistoryEntry } from '../itad/types';

// Real queries on an in-memory database; only the provider is faked.
let db: TestDb;
vi.mock('@/lib/db/index', async () => ({
  getDb: () => db,
  schema: await vi.importActual('@/lib/db/schema'),
}));
vi.mock('../config', async () => ({
  ...(await vi.importActual<typeof import('../config')>('../config')),
  getEffectiveConfig: () => ({ itadApiKey: 'test-key' }),
}));

const getPriceHistory = vi.fn();
const lookupBySteamAppId = vi.fn();
vi.mock('../itad/client', () => ({
  getITADClient: () => ({ getPriceHistory, lookupBySteamAppId }),
  getAndResetItadApiCalls: () => 0,
}));

import { backfillPriceHistory } from './prices-history';

const APP_ID = 4242;
const STORED = 'itad-old-entry';
const CURRENT = 'itad-current-entry';

const usd = (amount: number) => ({ amount, amountInt: Math.round(amount * 100), currency: 'USD' });
const event = (day: string, price: number, cut: number): ITADHistoryEntry => ({
  timestamp: `${day}T00:00:00Z`,
  shop: { id: 61, name: 'Steam' },
  deal: { price: usd(price), regular: usd(20), cut },
});
const HISTORY = [event('2024-03-01', 20, 0), event('2024-04-01', 15, 25)];

const found = (id: string) => ({
  found: true,
  game: { id, slug: id, title: 'Made-up Game', type: 'game', mature: false },
});

const storedLink = (gameId: number) =>
  db.select({ link: games.itadGameId }).from(games).where(eq(games.id, gameId)).get()?.link;
const storedPrices = (gameId: number) =>
  db.select().from(priceSnapshots).where(eq(priceSnapshots.gameId, gameId)).all().length;

let gameId: number;

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  db = createTestDb();
  gameId = seedGame(db, { steamAppId: APP_ID, title: 'Made-up Game', itadGameId: STORED });
  // Only the current entry has prices, as when ITAD has moved a game to a new id.
  getPriceHistory.mockImplementation(async (id: string) => (id === CURRENT ? HISTORY : []));
  lookupBySteamAppId.mockResolvedValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a stored ITAD id that returns nothing', () => {
  it('is looked up once, and the prices of the current entry are stored', async () => {
    lookupBySteamAppId.mockResolvedValue(found(CURRENT));

    const result = await backfillPriceHistory(gameId);

    expect(lookupBySteamAppId).toHaveBeenCalledExactlyOnceWith(APP_ID);
    expect(result).toMatchObject({ events: 2, inserted: 2 });
    expect(storedPrices(gameId)).toBe(2);
    expect(storedLink(gameId)).toBe(CURRENT);
  });

  it('gives all four counts of the second request once the id was replaced', async () => {
    lookupBySteamAppId.mockResolvedValue(found(CURRENT));
    const inPounds = event('2024-05-01', 12, 40);
    inPounds.deal.price.currency = 'GBP';
    const sameDayAgain = event('2024-04-01', 14, 30);
    getPriceHistory.mockImplementation(async (id: string) =>
      id === CURRENT ? [...HISTORY, sameDayAgain, inPounds] : [],
    );

    const result = await backfillPriceHistory(gameId);

    expect(result).toMatchObject({ events: 4, inserted: 2, skipped: 1, unusable: 1 });
    expect(storedPrices(gameId)).toBe(2);
  });

  it.each([
    ['ITAD gives the same id', found(STORED)],
    ['ITAD does not know the game', null],
  ])('stays, with no second history request, when %s', async (_case, lookup) => {
    lookupBySteamAppId.mockResolvedValue(lookup);

    const result = await backfillPriceHistory(gameId);

    expect(lookupBySteamAppId).toHaveBeenCalledTimes(1);
    expect(getPriceHistory).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ events: 0, inserted: 0 });
    expect(storedLink(gameId)).toBe(STORED);
  });

  it('stays when another game holds the id the lookup returns', async () => {
    seedGame(db, { steamAppId: 9999, title: 'Other Game', itadGameId: CURRENT });
    lookupBySteamAppId.mockResolvedValue(found(CURRENT));

    const result = await backfillPriceHistory(gameId);

    expect(storedLink(gameId)).toBe(STORED);
    expect(getPriceHistory).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ events: 0, inserted: 0 });
  });
});

it('a stored ITAD id that returns events is not looked up', async () => {
  getPriceHistory.mockResolvedValue(HISTORY);

  const result = await backfillPriceHistory(gameId);

  expect(result.inserted).toBe(2);
  expect(lookupBySteamAppId).not.toHaveBeenCalled();
  expect(storedLink(gameId)).toBe(STORED);
});
