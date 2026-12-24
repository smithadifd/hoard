import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desc, eq, sql } from 'drizzle-orm';
import { createTestDb, seedGame, seedPriceSnapshot, seedUserGame } from '../db/test-helpers';
import type { TestDb } from '../db/test-helpers';
import { games, priceSnapshots, syncLog } from '../db/schema';
import type { ITADHistoryEntry } from '../itad/types';

// Every stored price keeps the link it was fetched with. Real queries, price check, net-new
// fetch, history job and both history routes on an in-memory database; only the provider,
// config, auth and the chained jobs are faked.
let db: TestDb;
vi.mock('@/lib/db/index', async () => ({
  getDb: () => db,
  schema: await vi.importActual('@/lib/db/schema'),
}));
vi.mock('../config', async () => ({
  ...(await vi.importActual<typeof import('../config')>('../config')),
  getEffectiveConfig: () => ({ itadApiKey: 'test-key' }),
}));
vi.mock('@/lib/auth-helpers', () => ({
  requireUserIdFromRequest: vi.fn().mockResolvedValue('default'),
}));
vi.mock('./alerts', () => ({ checkPriceAlerts: vi.fn() }));
vi.mock('./releases', () => ({ checkReleaseStatus: vi.fn() }));

const getOverview = vi.fn();
const lookupBySteamAppIds = vi.fn();
const lookupBySteamAppId = vi.fn();
const getPriceHistory = vi.fn();
vi.mock('../itad/client', async () => ({
  ...(await vi.importActual<typeof import('../itad/client')>('../itad/client')),
  getITADClient: () => ({ getOverview, lookupBySteamAppIds, lookupBySteamAppId, getPriceHistory }),
  getAndResetItadApiCalls: () => 0,
}));

import { POST as openPageRoute } from '@/app/api/games/[id]/prices/ensure-history/route';
import { POST as buttonRoute } from '@/app/api/games/[id]/prices/history/route';
import {
  bulkInsertPriceSnapshots,
  bulkUpdateGameItadIds,
  capturePricePaidSuggestions,
  insertPriceSnapshot,
} from '../db/queries';
import { fetchNetNewPrices } from './net-new-prices';
import { syncPriceHistoryBackfill } from './price-history-backfill';
import { backfillPriceHistory, PriceLinkReplacedError } from './prices-history';
import { syncPrices } from './prices';

const OLD = 'old-entry';
const NEW = 'new-entry';
const APP_ID = 4242;
const TODAY = '2026-06-20';

const usd = (amount: number) => ({ amount, amountInt: Math.round(amount * 100), currency: 'USD' });
const event = (day: string, price: number): ITADHistoryEntry => ({
  timestamp: `${day}T00:00:00Z`,
  shop: { id: 61, name: 'Steam' },
  deal: { price: usd(price), regular: usd(20), cut: 0 },
});
const overview = (id: string, price: number, shop: string) => ({
  id,
  current: { price: usd(price), regular: usd(20), cut: 25, shop: { id: 61, name: shop } },
  urls: {},
});
/** `count` events on as many different days, more than one insert chunk when over 500. */
const manyDays = (count: number, price: number) =>
  Array.from({ length: count }, (_, n) =>
    event(new Date(Date.UTC(2015, 0, 1 + n)).toISOString().slice(0, 10), price));

let gameId: number;

function addGame(steamAppId: number, itadGameId: string | null, title = `Made-up Game ${steamAppId}`) {
  const id = seedGame(db, { steamAppId, title, itadGameId, isReleased: true });
  seedUserGame(db, id, { isWishlisted: true, isOwned: true });
  return id;
}

const prices = (id = gameId) =>
  db
    .select({
      store: priceSnapshots.store,
      day: priceSnapshots.snapshotDate,
      price: priceSnapshots.priceCurrent,
      link: priceSnapshots.fetchedItadId,
    })
    .from(priceSnapshots)
    .where(eq(priceSnapshots.gameId, id))
    .orderBy(priceSnapshots.snapshotDate, priceSnapshots.id)
    .all();
const links = (id = gameId) => prices(id).map((p) => p.link);
const state = () =>
  db
    .select({ link: games.itadGameId, stamp: games.priceHistoryBackfilledAt, misses: games.priceHistoryMissCount })
    .from(games)
    .where(eq(games.id, gameId))
    .get();
const setLink = (itadGameId: string, steamAppId = APP_ID) =>
  bulkUpdateGameItadIds([{ steamAppId, itadGameId }]);

const priceCheck = () => syncPrices(undefined, undefined, 'default');
async function historyJob() {
  const run = syncPriceHistoryBackfill();
  await vi.runAllTimersAsync();
  return run;
}
const request = (route: typeof buttonRoute) =>
  route(
    new Request(`http://localhost/api/games/${gameId}/prices`, { method: 'POST' }),
    { params: Promise.resolve({ id: String(gameId) }) },
  );

const livePrice = (fetchedItadId: string, priceCurrent = 15) =>
  insertPriceSnapshot({
    gameId, store: 'Steam', priceCurrent, priceRegular: 20, discountPercent: 25, isHistoricalLow: false, fetchedItadId,
  });

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
  vi.setSystemTime(new Date(`${TODAY}T05:00:00Z`));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db = createTestDb();
  gameId = addGame(APP_ID, OLD);
  getOverview.mockImplementation(async (ids: string[]) => ids.map((id) => overview(id, 15, 'Steam')));
  getPriceHistory.mockResolvedValue([]);
  lookupBySteamAppIds.mockResolvedValue(new Map());
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('replacing a link', () => {
  it('gives the prices that carry no link the outgoing one', () => {
    seedPriceSnapshot(db, gameId, { snapshotDate: '2025-01-01' });
    seedPriceSnapshot(db, gameId, { snapshotDate: '2025-01-02' });

    setLink(NEW);

    expect(state()?.link).toBe(NEW);
    expect(links()).toEqual([OLD, OLD]);
  });

  it('leaves the link of a price that has one', () => {
    seedPriceSnapshot(db, gameId, { snapshotDate: '2025-01-01' });
    setLink(NEW);
    seedPriceSnapshot(db, gameId, { snapshotDate: '2025-01-02' });

    setLink('third-entry');

    expect(links()).toEqual([OLD, NEW]);
  });

  it.each([
    ['a first link', null, NEW, APP_ID],
    ['the same link', OLD, OLD, APP_ID],
    ['the link of another game', OLD, NEW, 5555],
  ])('marks nothing for %s', (_case, stored, written, steamAppId) => {
    addGame(5555, 'other-entry');
    db.update(games).set({ itadGameId: stored }).where(eq(games.id, gameId)).run();
    seedPriceSnapshot(db, gameId, { snapshotDate: '2025-01-01' });

    setLink(written, steamAppId);

    expect(links()).toEqual([null]);
  });

  it('marks nothing when the new link cannot be saved', () => {
    seedPriceSnapshot(db, gameId, { snapshotDate: '2025-01-01' });
    db.run(sql.raw("CREATE TRIGGER refuse_link BEFORE UPDATE OF itad_game_id ON games BEGIN SELECT RAISE(ABORT, 'refused'); END"));

    expect(() => setLink(NEW)).toThrow('refused');

    expect(state()?.link).toBe(OLD);
    expect(links()).toEqual([null]);
  });
});

describe('a stored price has the link it was fetched with', () => {
  it('from the price check', async () => {
    await priceCheck();
    expect(links()).toEqual([OLD]);
  });

  it('from a price check that replaced the link itself', async () => {
    addGame(5555, 'live-entry');
    seedPriceSnapshot(db, gameId, { snapshotDate: '2025-01-01' });
    getOverview.mockImplementation(async (ids: string[]) =>
      ids.filter((id) => id !== OLD).map((id) => overview(id, 15, 'Steam')));
    lookupBySteamAppIds.mockResolvedValue(new Map([[APP_ID, NEW]]));

    await priceCheck();

    expect(links()).toEqual([OLD, NEW]);
  });

  it('from the net-new fetch', async () => {
    await fetchNetNewPrices([gameId]);
    expect(links()).toEqual([OLD]);
  });

  it('from the history fetch', async () => {
    getPriceHistory.mockResolvedValue([event('2025-01-01', 10), event('2025-01-02', 12)]);
    await backfillPriceHistory(gameId);
    expect(links()).toEqual([OLD, OLD]);
  });

  it('from a history fetch that replaced the link itself', async () => {
    getPriceHistory.mockImplementation(async (id: string) => (id === NEW ? [event('2025-01-01', 10)] : []));
    lookupBySteamAppId.mockResolvedValue({ found: true, game: { id: NEW, title: 'Made-up Game' } });

    await expect(backfillPriceHistory(gameId)).resolves.toMatchObject({ inserted: 1 });

    expect(state()?.link).toBe(NEW);
    expect(links()).toEqual([NEW]);
  });
});

describe('a price for a store and day that already has one', () => {
  it.each([['no link', null], ['an earlier link', 'earlier-entry']])(
    'gets the link of the live check that overwrites it: %s',
    (_case, fetchedItadId) => {
      seedPriceSnapshot(db, gameId, { store: 'Steam', snapshotDate: TODAY, priceCurrent: 3, fetchedItadId });

      expect(livePrice(OLD)).toBe('stored');

      expect(prices()).toEqual([{ store: 'Steam', day: TODAY, price: 15, link: OLD }]);
    },
  );

  it('is left as it was by history, with its earlier link', () => {
    seedPriceSnapshot(db, gameId, {
      store: 'Steam', snapshotDate: '2025-01-01', priceCurrent: 3, fetchedItadId: 'earlier-entry',
    });
    const before = db.select().from(priceSnapshots).all();

    const outcome = bulkInsertPriceSnapshots([
      { gameId, store: 'Steam', priceCurrent: 9, priceRegular: 20, discountPercent: 0, snapshotDate: '2025-01-01' },
    ], OLD);

    expect(outcome).toEqual({ inserted: 0, skipped: 1 });
    expect(db.select().from(priceSnapshots).all()).toEqual(before);
  });

  it('makes a history fetch a success that added nothing, and the game is stamped', async () => {
    seedPriceSnapshot(db, gameId, { store: 'Steam', snapshotDate: '2025-01-01' });
    getPriceHistory.mockResolvedValue([event('2025-01-01', 10)]);

    await expect(backfillPriceHistory(gameId)).resolves.toMatchObject({ inserted: 0, skipped: 1 });
    const { stats } = await historyJob();

    expect(stats).toMatchObject({ succeeded: 1, failed: 0 });
    expect(state()?.stamp).not.toBeNull();
  });
});

describe('a live answer for a link that was replaced meanwhile', () => {
  /** Another job replaces the link while the price of the old one is on its way. */
  beforeEach(() => {
    getOverview.mockImplementation(async (ids: string[]) => {
      if (!ids.includes(OLD)) return ids.map((id) => overview(id, 15, 'Steam'));
      setLink(NEW);
      return [overview(OLD, 2, 'Old Store')];
    });
  });

  it('is not stored by the price check, and the game counts as not saved', async () => {
    const { stats, message } = await priceCheck();

    expect(prices()).toEqual([]);
    expect(stats).toEqual({ attempted: 1, succeeded: 0, failed: 1, skipped: 0 });
    expect(message).toContain('not saved 1');
  });

  it('is not stored by the net-new fetch, and there is no price suggestion', async () => {
    await expect(fetchNetNewPrices([gameId])).resolves.toEqual({ snapshotted: 0 });

    expect(prices()).toEqual([]);
    expect(capturePricePaidSuggestions([gameId], 'default')).toEqual([]);
  });

  it('is followed by the price of the new link at the next check', async () => {
    expect((await priceCheck()).stats).toMatchObject({ succeeded: 0, failed: 1 });

    expect((await priceCheck()).stats).toMatchObject({ succeeded: 1, failed: 0 });

    expect(prices()).toEqual([{ store: 'Steam', day: TODAY, price: 15, link: NEW }]);
  });
});

describe('the net-new fetch of a game that keeps its link', () => {
  it('leads to a price suggestion', async () => {
    await expect(fetchNetNewPrices([gameId])).resolves.toEqual({ snapshotted: 1 });
    expect(capturePricePaidSuggestions([gameId], 'default')).toMatchObject([{ gameId, suggested: 15 }]);
  });
});

describe('a history answer for a link that was replaced meanwhile', () => {
  const callers = {
    'the fetch itself': async () => {
      await expect(backfillPriceHistory(gameId)).rejects.toBeInstanceOf(PriceLinkReplacedError);
    },
    'the night job': async () => {
      expect((await historyJob()).stats).toMatchObject({ attempted: 1, succeeded: 0, failed: 1 });
    },
    'opening the page': async () => {
      expect((await request(openPageRoute)).status).toBe(500);
    },
    'the button': async () => {
      expect((await request(buttonRoute)).status).toBe(500);
    },
  };

  beforeEach(() => {
    // The button's route reports a message with "not found" as a user mistake.
    db.update(games).set({ title: 'Not Found' }).where(eq(games.id, gameId)).run();
    getPriceHistory.mockImplementation(async (id: string) => {
      if (id !== OLD) return [event('2015-01-01', 10), event('2026-01-01', 12)];
      setLink(NEW);
      // Two insert chunks, on days that hold nothing yet.
      return manyDays(600, 2);
    });
  });

  it.each(Object.keys(callers) as Array<keyof typeof callers>)(
    'is not stored, and is a failure without a stamp or a miss: %s',
    async (caller) => {
      await callers[caller]();

      expect(prices()).toEqual([]);
      expect(state()).toEqual({ link: NEW, stamp: null, misses: 0 });
      expect(
        db.select({ status: syncLog.status }).from(syncLog).where(eq(syncLog.source, 'itad_history'))
          .orderBy(desc(syncLog.id)).get(),
      ).toEqual({ status: 'error' });
    },
  );

  it.each(['the night job', 'opening the page'] as const)(
    'sets no stamp and counts no miss when it is empty: %s',
    async (caller) => {
      getPriceHistory.mockImplementation(async () => {
        setLink(NEW);
        return [];
      });

      if (caller === 'the night job') await historyJob();
      else await request(openPageRoute);

      expect(getPriceHistory.mock.calls.map(([id]) => id)).toEqual([OLD]);
      expect(prices()).toEqual([]);
      expect(state()).toEqual({ link: NEW, stamp: null, misses: 0 });
    },
  );

  it('is followed by the history of the new link at the next job', async () => {
    expect((await historyJob()).stats).toMatchObject({ succeeded: 0, failed: 1 });

    expect((await historyJob()).stats).toMatchObject({ succeeded: 1, failed: 0 });

    expect(prices()).toEqual([
      { store: 'Steam', day: '2015-01-01', price: 10, link: NEW },
      { store: 'Steam', day: '2026-01-01', price: 12, link: NEW },
    ]);
    expect(state()?.stamp).not.toBeNull();
  });
});

describe('a history insert that fails in its second chunk', () => {
  it('leaves nothing from the first', async () => {
    const answer = manyDays(600, 10);
    const lateDay = answer[550].timestamp.slice(0, 10);
    db.run(sql.raw(
      `CREATE TRIGGER refuse_day BEFORE INSERT ON price_snapshots WHEN NEW.snapshot_date = '${lateDay}' BEGIN SELECT RAISE(ABORT, 'refused day'); END`,
    ));
    getPriceHistory.mockResolvedValue(answer);

    await expect(backfillPriceHistory(gameId)).rejects.toThrow('refused day');

    expect(prices()).toEqual([]);
  });
});
