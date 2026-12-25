import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, getTableColumns } from 'drizzle-orm';
import { createTestDb, seedGame, seedPriceAlert, seedPriceSnapshot, seedUserGame } from './test-helpers';
import type { TestDb } from './test-helpers';
import { priceSnapshots } from './schema';
import { alreadyNotifiedForObservedLow } from '../sync/alerts';

// A price fetched with an earlier link of a game belongs to another entry: no read
// may show it, count it or compare with it. A price without a link counts as before.
let db: TestDb;
vi.mock('./index', async () => ({
  getDb: () => db,
  schema: await vi.importActual('./schema'),
}));

import {
  bulkInsertPriceSnapshots,
  getActivePriceAlerts,
  getAutoAlertCandidates,
  getDealsCount,
  getEnrichedGameById,
  getEnrichedGames,
  getLatestPriceSnapshots,
  getPriceHistory,
  getPriceRecurrenceInputs,
  getRecentAtlEvents,
  insertPriceSnapshot,
} from './queries';

const EARLIER = 'earlier-entry';
const NOW = 'current-entry';

/** The day `days` days ago, by the real clock: the views compare with SQLite's own date. */
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

type PriceValues = Partial<typeof priceSnapshots.$inferInsert>;
let nextAppId = 1;

function game(title: string, over: Partial<Parameters<typeof seedGame>[1]> = {}): number {
  const id = seedGame(db, {
    steamAppId: nextAppId++, title, itadGameId: NOW, isReleased: true, reviewScore: 90, ...over,
  });
  seedUserGame(db, id, { isWishlisted: true, isWatchlisted: true });
  return id;
}

/** A USD price with a regular price of 40, of the current link unless `over` says otherwise. */
function price(gameId: number, days: number, priceCurrent: number, over: PriceValues = {}): number {
  return seedPriceSnapshot(db, gameId, {
    snapshotDate: ago(days), priceCurrent, priceRegular: 40, fetchedItadId: NOW, ...over,
  });
}
const LOW = { isHistoricalLow: true };

const newAtls = () => getEnrichedGames({ view: 'new-atls', sortBy: 'atlHitDate', sortOrder: 'desc' }, 1, 50, 'default').games;
const recentDeals = () => getEnrichedGames({ view: 'recent-deals', sortBy: 'atlHitDate', sortOrder: 'desc' }, 1, 50, 'default').games;
const hits = (games: ReturnType<typeof newAtls>) => games.map(({ title, atlHitDate }) => ({ title, atlHitDate }));
const activity = () => getRecentAtlEvents('default').map(({ title, detail, date }) => ({ title, detail, date }));

beforeEach(() => {
  db = createTestDb();
  nextAppId = 1;
});
afterEach(() => vi.useRealTimers());

describe('a price of an earlier link changes no read, and the same price without a link does', () => {
  interface Case {
    /** Seeds the counting prices, and returns the game the extra price goes to. */
    seed: () => number;
    extra: { days: number; price: number } & PriceValues;
    read: (gameId: number) => unknown;
  }

  /** At its low today, after dearer days. */
  const atLow = () => {
    const id = game('At its low');
    price(id, 40, 20);
    price(id, 10, 15, LOW);
    price(id, 0, 10, {
      ...LOW, historicalLowPrice: 10, dealScore: 80, observedAt: new Date(Date.now() - 60_000).toISOString(),
    });
    return id;
  };
  const withAlert = (last: Parameters<typeof seedPriceAlert>[2] = {}) => () => {
    const id = atLow();
    seedPriceAlert(db, id, { targetPrice: null, ...last });
    return id;
  };
  /** Never at its low. */
  const notLow = () => {
    const id = game('Not at its low');
    price(id, 40, 20);
    price(id, 0, 15);
    return id;
  };
  /** Its newest low is older than that of a second game. */
  const olderLow = () => {
    const other = game('Newer low');
    price(other, 40, 20);
    price(other, 7, 12, LOW);
    const id = game('Older low');
    price(id, 40, 20);
    price(id, 10, 15, LOW);
    return id;
  };
  const onlyToday = () => {
    const id = game('Only a price from today');
    price(id, 0, 10, LOW);
    return id;
  };

  const cheaperToday = {
    days: 0, price: 2, store: 'gog', ...LOW, historicalLowPrice: 2, dealScore: 95, discountPercent: 90,
    observedAt: new Date().toISOString(),
  };
  const cheaperBefore = { days: 60, price: 2, store: 'gog' };
  const dearerBefore = { days: 60, price: 30, store: 'gog' };
  const lowBetween = { days: 5, price: 2, store: 'gog', ...LOW };
  const alerts = () => getActivePriceAlerts('default');
  const candidates = () => getAutoAlertCandidates('default', 55);

  const CASES: Record<string, Case> = {
    'the latest price': {
      seed: atLow, extra: cheaperToday, read: (id) => getLatestPriceSnapshots([id]).get(id),
    },
    'the price, low and score on a list': {
      seed: atLow, extra: cheaperToday, read: () => getEnrichedGames({ view: 'wishlist' }, 1, 50, 'default').games,
    },
    'the price, low and score on the game page': {
      seed: atLow, extra: cheaperToday, read: (id) => getEnrichedGameById(id, 'default'),
    },
    'the price filter of a list': {
      seed: atLow,
      extra: cheaperToday,
      read: () => getEnrichedGames({ view: 'wishlist', maxPrice: 5 }, 1, 50, 'default').total,
    },
    'the number of deals': {
      seed: () => {
        const id = game('Not on sale');
        price(id, 0, 40, { discountPercent: 0 });
        return id;
      },
      extra: { ...cheaperToday, store: 'a store' },
      read: () => getDealsCount(),
    },
    'New ATLs: the low itself': { seed: notLow, extra: cheaperToday, read: () => hits(newAtls()) },
    'New ATLs: an earlier price as low': { seed: atLow, extra: cheaperBefore, read: () => hits(newAtls()) },
    'New ATLs: a price from an earlier day': { seed: onlyToday, extra: dearerBefore, read: () => hits(newAtls()) },
    'New ATLs: the day and the order': { seed: olderLow, extra: lowBetween, read: () => hits(newAtls()) },
    'recent deals: the low itself': { seed: notLow, extra: cheaperToday, read: () => hits(recentDeals()) },
    'recent deals: the day and the order': { seed: olderLow, extra: lowBetween, read: () => hits(recentDeals()) },
    'the activity list: the low itself': { seed: notLow, extra: cheaperToday, read: activity },
    'the activity list: an earlier price as low': { seed: atLow, extra: cheaperBefore, read: activity },
    'the activity list: a price from an earlier day': { seed: onlyToday, extra: dearerBefore, read: activity },
    'the sale line': {
      seed: atLow, extra: cheaperBefore, read: (id) => getPriceRecurrenceInputs([id], ago(0)).get(id),
    },
    'the current price of the sale line': {
      seed: atLow, extra: cheaperToday, read: (id) => getPriceRecurrenceInputs([id], ago(0)).get(id)?.current,
    },
    'an alert: the price': { seed: withAlert(), extra: cheaperToday, read: () => alerts()[0].currentPrice },
    'an alert: the number of prices': { seed: withAlert(), extra: dearerBefore, read: () => alerts()[0].snapshotCount },
    'an alert: the earliest day': { seed: withAlert(), extra: dearerBefore, read: () => alerts()[0].earliestSnapshotDate },
    'an alert: the price announced before announced prices were stored': {
      seed: withAlert({ lastNotifiedAt: new Date(Date.now() - 86_400_000).toISOString() }),
      extra: { ...dearerBefore, createdAt: `${ago(60)} 08:00:00` },
      read: () => alerts()[0].notifiedLowPrice,
    },
    'an automatic alert: the price': { seed: atLow, extra: cheaperToday, read: () => candidates()[0].currentPrice },
    'an automatic alert: the number of prices': {
      seed: atLow, extra: dearerBefore, read: () => candidates()[0].snapshotCount,
    },
    'an automatic alert: the earliest day': {
      seed: atLow, extra: dearerBefore, read: () => candidates()[0].earliestSnapshotDate,
    },
    'the chart: a day with both': {
      seed: atLow, extra: cheaperToday, read: (id) => getPriceHistory(id, 5000),
    },
    'the chart: a day of its own': {
      seed: atLow, extra: lowBetween, read: (id) => getPriceHistory(id, 5000).map((p) => p.snapshotDate),
    },
  };

  it.each(Object.keys(CASES))('%s', (name) => {
    // The clock stands still, because the age of a price is part of what is read.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const { seed, extra, read } = CASES[name];
    const { days, price: amount, ...over } = extra;
    const id = seed();
    const without = read(id);

    const row = price(id, days, amount, { ...over, fetchedItadId: EARLIER });
    expect(read(id)).toEqual(without);

    db.update(priceSnapshots).set({ fetchedItadId: null }).where(eq(priceSnapshots.id, row)).run();
    expect(read(id)).not.toEqual(without);
  });

  it('a game with prices of an earlier link only reads as a game without prices', () => {
    const id = game('Just linked again');
    price(id, 30, 5, { ...LOW, fetchedItadId: EARLIER });
    price(id, 0, 5, { ...LOW, fetchedItadId: EARLIER });
    seedPriceAlert(db, id, {});

    expect(getEnrichedGameById(id, 'default')?.currentPrice).toBeUndefined();
    expect(getPriceHistory(id, 5000)).toEqual([]);
    expect(getPriceRecurrenceInputs([id], ago(0)).size).toBe(0);
    expect(getActivePriceAlerts('default')).toEqual([]);
    expect(getAutoAlertCandidates('default', 0)).toEqual([]);
  });
});

// An alert row without the field would be sent and marked without the check of its link.
it.each([['the link', NOW], ['null for a game without one', null]])(
  'both alert queries always return %s',
  (_name, itadGameId) => {
    const [watched, unwatched] = ['With an alert', 'Without an alert'].map((title) => {
      const id = game(title, { itadGameId });
      price(id, 0, 10, { ...LOW, dealScore: 80, observedAt: new Date().toISOString(), fetchedItadId: itadGameId });
      return id;
    });
    seedPriceAlert(db, watched, {});

    const links = (rows: Array<{ gameId: number; itadGameId?: string | null }>) =>
      rows.map((row) => [row.gameId, row.itadGameId]);
    expect(links(getActivePriceAlerts('default'))).toEqual([[watched, itadGameId]]);
    expect(links(getAutoAlertCandidates('default', 55))).toEqual([[unwatched, itadGameId]]);
  },
);

/**
 * Every read of the table outside tests, by the function it is in and the alias of the
 * row. `condition` reads carry currentLinkSql themselves; `latest` reads take a row id
 * from the shared pick, which carries it. Any other read needs its reason here.
 */
describe('every read of the table leaves out earlier links or says why not', () => {
  const HISTORY = 'whether the history is complete is not changed yet';
  const AVERAGE = 'the 90-day average is not changed yet';
  const SCORE = 'refreshes the stored score of the newest rows, not changed yet';
  const UNUSED = 'the previous low is read but no longer used';
  // The one exception; price-history-origin.test.ts checks its days and its marks.
  const CHART = 'condition, or a day before the first one that has it: the chart shows those prices marked';
  const EXPECTED: Record<string, string> = {
    'latestSnapshotIdSql ps_pick': 'condition',
    'previousSnapshotIdSql ps_pick x2': UNUSED,
    'notifiedLowPriceSql ps_note': 'latest',
    'capturePricePaidSuggestions priceSnapshots': 'latest',
    'noEarlierRowAtOrUnderSql ps_prior': 'condition',
    'newLowSql ps_prior': 'condition',
    'buildGameFilterConditions ps_atl x2': 'condition',
    'buildGameFilterConditions ps x3': 'latest',
    'buildGameFilterConditions ps_latest': 'latest',
    'buildGameFilterConditions ps_avg x2': AVERAGE,
    'recomputeLatestSnapshotDealScore priceSnapshots x2': SCORE,
    'recomputeLatestSnapshotDealScore ps2': SCORE,
    'recomputeAllLatestDealScores priceSnapshots': SCORE,
    'getEnrichedGames ps x8': 'condition x4, latest x3, and the "has a price" filter, not changed yet',
    'getEnrichedGames ps_avg x2': AVERAGE,
    'getEnrichedGames ps_latest x2': 'latest',
    'getPriceHistoryRetryCandidates ps': HISTORY,
    'getGameBackfillState ps': HISTORY,
    'getLatestPriceSnapshots priceSnapshots': 'latest',
    'getPriceHistory ps': 'the row ids come from ps2, and the condition sets the mark',
    'getPriceHistory ps2': CHART,
    'getPriceHistory ps_first': 'condition',
    'getPriceRecurrenceInputs ps': 'condition',
    'getDealsCount priceSnapshots': 'latest',
    'getGamesForTriage ps': 'latest',
    'getActivePriceAlerts ps_prev': UNUSED,
    'getActivePriceAlerts ps_all': 'condition',
    'getActivePriceAlerts ps_first': 'condition',
    'getActivePriceAlerts ps': 'latest',
    'getAllPriceAlertsWithGames ps': 'latest',
    'getAutoAlertCandidates ps_prev': UNUSED,
    'getAutoAlertCandidates ps_all': 'condition',
    'getAutoAlertCandidates ps_first': 'condition',
    'getAutoAlertCandidates ps': 'latest',
    'getDealOutcomeInputs priceSnapshots': 'latest',
    'getRecentAtlEvents ps_new': 'condition',
    'getRecentAtlEvents ps': 'the row ids come from ps_new',
  };

  const SRC = join(__dirname, '..', '..');
  const READ = /(?:FROM|JOIN)\s+price_snapshots(?: ([a-z_0-9]+))?|\.(?:from|innerJoin|leftJoin)\((priceSnapshots)\b/g;
  const LATEST = /latestSnapshotIds?Sql\(/g;

  /** The reads of a source text, and per function how often it uses the condition or the shared pick. */
  function readsOf(source: string) {
    const reads: Record<string, number> = {};
    const bodies: Record<string, string> = {};
    // Every function in these files starts at the left margin.
    for (const part of source.split(/^(?=(?:export )?(?:async )?function )/m)) {
      const name = /^(?:export )?(?:async )?function (\w+)/.exec(part)?.[1] ?? 'top level';
      const code = part.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      bodies[name] = code;
      for (const [, alias, orm] of code.matchAll(READ)) {
        const key = `${name} ${alias ?? orm ?? 'without an alias'}`;
        reads[key] = (reads[key] ?? 0) + 1;
      }
    }
    return { reads, bodies };
  }

  const queries = readFileSync(join(__dirname, 'queries.ts'), 'utf8');

  it('the list is complete', () => {
    const { reads } = readsOf(queries);
    const found = Object.entries(reads).map(([key, count]) => (count > 1 ? `${key} x${count}` : key));
    expect(found.sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it('each read has the condition or the pick the list gives it', () => {
    const { bodies } = readsOf(queries);
    for (const [key, how] of Object.entries(EXPECTED)) {
      const [name, alias, times] = key.split(' ');
      const count = Number(times?.slice(1) ?? 1);
      const conditions = bodies[name].split(`currentLinkSql(sql\`${alias}\`)`).length - 1;
      const picks = [...bodies[name].matchAll(LATEST)].length;
      if (how === 'condition' || how === CHART) {
        // The two checks of a new low share their condition.
        const shared = bodies[name].includes('usableEarlierRowSql(') ? 1 : 0;
        expect({ key, conditions: conditions + shared }).toEqual({ key, conditions: count });
      } else if (how.startsWith('condition x4')) {
        expect({ key, conditions }).toEqual({ key, conditions: 4 });
      } else if (how === 'latest') {
        expect({ key, picked: picks >= count }).toEqual({ key, picked: true });
      }
    }
    expect(bodies.usableEarlierRowSql).toContain('currentLinkSql(sql`ps_prior`)');
    expect(Object.keys(EXPECTED).filter((key) => EXPECTED[key] === CHART)).toEqual(['getPriceHistory ps2']);
  });

  it('no other file under src reads the table', () => {
    const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
      .map((file) => join(SRC, file));
    expect(files.length).toBeGreaterThan(100);
    const readers = files.filter((file) => Object.keys(readsOf(readFileSync(file, 'utf8')).reads).length > 0);
    expect(readers.map((file) => relative(SRC, file)).sort()).toEqual([
      // Test fixtures in a file of their own.
      'lib/db/basis-switch-fixtures.ts',
      'lib/db/queries.ts',
    ]);
  });
});

describe('a new price for a store and day that a price of an earlier link holds', () => {
  const STALE: PriceValues = {
    store: 'Steam', priceRegular: 50, discountPercent: 96, currency: 'EUR', url: 'https://example.com/earlier',
    isHistoricalLow: true, historicalLowPrice: 2, dealScore: 99, observedAt: '2020-01-01T00:00:00.000Z',
    createdAt: '2020-01-01 00:00:00',
  };
  const live = (gameId: number) =>
    insertPriceSnapshot({
      gameId, store: 'Steam', priceCurrent: 10, priceRegular: 40, discountPercent: 75, isHistoricalLow: false,
      fetchedItadId: NOW,
    });
  const history = (days: number) => (gameId: number) =>
    bulkInsertPriceSnapshots(
      [{ gameId, store: 'Steam', priceCurrent: 10, priceRegular: 40, discountPercent: 75, snapshotDate: ago(days) }],
      NOW,
    );
  const rows = () => db.select().from(priceSnapshots).all();

  it.each([
    ['the price check', 0, live],
    ['the history', 3, history(3)],
  ])('is stored by %s as in an empty place, but for the row id', (_name, days, write) => {
    // The clock stands still, so both writes stamp the same observation.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    write(game('A free place'));
    const [fresh] = rows();

    db = createTestDb();
    nextAppId = 1;
    const id = game('A free place');
    const rowId = price(id, days, 2, { ...STALE, fetchedItadId: EARLIER });
    const outcome = write(id);
    const [taken, ...others] = rows();

    expect(others).toEqual([]);
    expect(taken.id).toBe(rowId);
    expect(outcome).toEqual(days === 0 ? 'stored' : { inserted: 1, skipped: 0 });
    // Read from the schema, so a later column is compared too.
    const columns = Object.keys(getTableColumns(priceSnapshots)) as Array<keyof typeof taken>;
    expect(columns).toContain('fetchedItadId');
    for (const column of columns.filter((name) => name !== 'id' && name !== 'createdAt')) {
      expect({ column, value: taken[column] }).toEqual({ column, value: fresh[column] });
    }
    // SQLite stamps the fresh row by its own clock and to the second.
    expect(taken.createdAt).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/);
    const age = (stamp: string) => Date.parse(`${stamp.replace(' ', 'T')}Z`);
    expect(Math.abs(age(taken.createdAt) - age(fresh.createdAt))).toBeLessThan(5_000);
  });

  it.each([['the current link', NOW], ['no link', null]])(
    'keeps its created_at when the stored price has %s, and history leaves the price alone',
    (_name, fetchedItadId) => {
      const id = game('Same entry');
      price(id, 0, 2, { ...STALE, fetchedItadId });
      price(id, 3, 2, { ...STALE, fetchedItadId });
      const [, past] = rows();

      expect(live(id)).toBe('stored');
      expect(history(3)(id)).toEqual({ inserted: 0, skipped: 1 });

      const [today, untouched] = rows();
      expect(today).toMatchObject({ priceCurrent: 10, createdAt: STALE.createdAt, fetchedItadId: NOW });
      expect(untouched).toEqual(past);
    },
  );

  it('two history prices for that store and day: the first one stays, as in an empty place', () => {
    const id = game('Two changes on one day');
    price(id, 3, 2, { ...STALE, fetchedItadId: EARLIER });
    const change = { gameId: id, store: 'Steam', priceRegular: 40, discountPercent: 0, snapshotDate: ago(3) };

    expect(bulkInsertPriceSnapshots([{ ...change, priceCurrent: 11 }, { ...change, priceCurrent: 9 }], NOW))
      .toEqual({ inserted: 1, skipped: 1 });

    expect(rows().map((row) => row.priceCurrent)).toEqual([11]);
  });

  it('is not "already announced" by an alert from the same second', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-20T10:00:05.200Z') });
    const id = game('Announced, then linked again');
    seedPriceSnapshot(db, id, {
      ...STALE, snapshotDate: '2026-06-20', createdAt: '2026-06-20 08:00:00', fetchedItadId: EARLIER,
    });
    seedPriceAlert(db, id, { lastNotifiedAt: new Date().toISOString() });

    vi.setSystemTime(new Date('2026-06-20T10:00:05.700Z'));
    live(id);

    const [alert] = getActivePriceAlerts('default', new Date());
    expect(alert.latestSnapshotAt).toBe('2026-06-20 10:00:05.700');
    expect(alreadyNotifiedForObservedLow(
      alert.lastNotifiedAt, alert.latestSnapshotAt, alert.currentPrice, alert.notifiedLowPrice,
    )).toBe(false);
  });

  it.each([['a past day', 3, false], ['today', 0, true]])(
    'from history for %s counts as seen live: %s days ago, %s',
    (_name, days, isLive) => {
      const id = game('From history');
      // The earlier price was seen live on its own day.
      price(id, days, 2, { ...STALE, createdAt: `${ago(days)} 08:00:00`, fetchedItadId: EARLIER });

      history(days)(id);

      expect(getPriceRecurrenceInputs([id], ago(0)).get(id)?.rows.map((row) => row.isLive)).toEqual([isLive]);
    },
  );
});

describe('one price alone is never a new low', () => {
  const inFilter = () => newAtls().map(({ title }) => title);
  const inActivity = () => getRecentAtlEvents('default').map(({ title }) => title);
  const expectHits = (titles: string[]) => {
    expect({ filter: inFilter(), activity: inActivity() }).toEqual({ filter: titles, activity: titles });
  };
  const newlyFollowed = (days: number) => {
    const id = game('Newly followed');
    price(id, days, 10, LOW);
    return id;
  };
  /** Prices of the earlier link before the first price of the current one, `days` days ago. */
  const replaced = (days: number, ...earlier: number[]) => {
    const id = game('Linked again');
    earlier.forEach((amount, n) => price(id, days + 5 + n, amount, { ...LOW, fetchedItadId: EARLIER }));
    price(id, days, 10, LOW);
    return id;
  };

  it('first day of a newly followed game', () => {
    newlyFollowed(0);
    expectHits([]);
  });

  it.each([['dearer', [30]], ['cheaper', [5]], ['cheaper and dearer', [5, 30]]])(
    'first day after a replaced link, with %s earlier prices',
    (_name, earlier) => {
      replaced(0, ...earlier);
      expectHits([]);
    },
  );

  it('that day the game is still in the other lists', () => {
    const titles = [newlyFollowed(0), replaced(0, 5, 30)].map((id) => getEnrichedGameById(id, 'default')?.title);
    for (const view of ['wishlist', 'watchlist', 'recent-deals', 'deepest-discounts'] as const) {
      const listed = getEnrichedGames({ view }, 1, 50, 'default').games.map(({ title }) => title);
      expect({ view, listed: listed.sort() }).toEqual({ view, listed: [...titles].sort() });
    }
  });

  it('a lower price on the second day of a newly followed game is one', () => {
    price(newlyFollowed(1), 0, 8, LOW);
    expectHits(['Newly followed']);
  });

  it('a lower price on the second day after a replaced link is one, whatever the earlier link had', () => {
    price(replaced(1, 5), 0, 8, LOW);
    expectHits(['Linked again']);
  });

  it('the same price on the second day is not', () => {
    price(newlyFollowed(1), 0, 10, LOW);
    // The first day stays unannounced, and the second is no lower.
    expectHits([]);
  });

  it('a giveaway or a price in another currency is no earlier price', () => {
    price(newlyFollowed(0), 5, 0);
    price(replaced(0, 30), 4, 30, { currency: 'EUR' });
    expectHits([]);
  });

  it.each([['a giveaway', 0, 'USD'], ['a lower amount in another currency', 5, 'EUR']])(
    'nor does %s stop a new low below a dearer earlier price',
    (_name, amount, currency) => {
      const id = newlyFollowed(0);
      price(id, 9, amount, { currency });
      price(id, 5, 30);
      expectHits(['Newly followed']);
    },
  );

  it('nor is a first price that took the place of the only earlier one', () => {
    const id = game('Linked again');
    price(id, 0, 5, { ...LOW, store: 'Steam', fetchedItadId: EARLIER });
    insertPriceSnapshot({
      gameId: id, store: 'Steam', priceCurrent: 10, priceRegular: 40, discountPercent: 75, isHistoricalLow: true,
      historicalLowPrice: 10, fetchedItadId: NOW,
    });
    expect(getLatestPriceSnapshots([id]).get(id)?.priceCurrent).toBe(10);
    expectHits([]);
  });
});
