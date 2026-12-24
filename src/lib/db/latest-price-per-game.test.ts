import { beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema';
import { priceSnapshots } from './schema';
import { createTestDb, seedGame, seedPriceSnapshot, seedUserGame } from './test-helpers';
import type { TestDb } from './test-helpers';

let testDb: TestDb;
let statements: Array<{ query: string; params: unknown[] }> = [];

vi.mock('./index', async () => {
  const actualSchema = await vi.importActual('./schema');
  return { getDb: () => testDb, schema: actualSchema };
});

import {
  getDealsCount,
  getLatestPriceSnapshots,
  getPriceRecurrenceInputs,
  getRecentAtlEvents,
  latestSnapshotIdSql,
  noEarlierRowAtOrUnderSql,
  previousSnapshotIdSql,
} from './queries';

beforeEach(() => {
  const client = createTestDb().$client;
  // Production has this index (schema.ts); the test DDL leaves it out, and it changes the plan.
  client.exec('CREATE INDEX IF NOT EXISTS ps_game_snapshot_idx ON price_snapshots (game_id, snapshot_date)');
  statements = [];
  testDb = drizzle(client, {
    schema,
    logger: { logQuery: (query, params) => void statements.push({ query, params }) },
  });
});

/** The per-price-row form these reads used before; kept only as the reference answer. */
function latestRowsPerPriceRow(gameIds: number[]) {
  return testDb
    .select()
    .from(priceSnapshots)
    .where(
      and(
        inArray(priceSnapshots.gameId, gameIds),
        sql`${priceSnapshots.id} = ${latestSnapshotIdSql(priceSnapshots.gameId)}`,
      ),
    )
    .all();
}

function dealsCountPerPriceRow(): number | undefined {
  return testDb
    .select({ count: sql<number>`count(DISTINCT ${priceSnapshots.gameId})` })
    .from(priceSnapshots)
    .where(
      and(
        sql`${priceSnapshots.discountPercent} > 0`,
        sql`${priceSnapshots.id} = ${latestSnapshotIdSql(priceSnapshots.gameId)}`,
      ),
    )
    .get()?.count;
}

/** One price alone is never a new low: the day must follow a paid USD price. No case here has a replaced link. */
const hasEarlierPrice = (row: SQL) => sql`${row}.snapshot_date > (
  SELECT MIN(ps_prior.snapshot_date) FROM price_snapshots ps_prior
  WHERE ps_prior.game_id = ${row}.game_id
    AND IFNULL(ps_prior.currency, 'USD') = 'USD'
    AND (ps_prior.price_current > 0 OR ps_prior.price_regular = 0)
)`;

/**
 * The nested-MAX form getRecentAtlEvents used before; kept only as the reference answer.
 * SQL finds every low of a game's newest day; the store, order and limit are chosen here
 * in plain code, so a fault in the function's ORDER BY is not repeated in the reference.
 */
function recentAtlEventsPerPriceRow(daysBack = 14, limit = 10) {
  const rows = testDb.all(sql`
    SELECT g.id AS gameId, g.title AS title, ps.id AS id, ps.price_current AS price, ps.discount_percent AS discount, ps.snapshot_date AS date
    FROM price_snapshots ps
    JOIN games g ON g.id = ps.game_id
    JOIN user_games ug ON ug.game_id = g.id AND ug.user_id = 'default'
    WHERE ps.is_historical_low = 1
      AND (ps.currency IS NULL OR ps.currency = 'USD')
      AND ps.snapshot_date >= date('now', '-' || ${daysBack} || ' days')
      AND (ug.is_owned = 1 OR (ug.is_wishlisted = 1 AND ug.wishlist_removed_at IS NULL))
      AND ${noEarlierRowAtOrUnderSql(sql`ps.game_id`, sql`ps.snapshot_date`, sql`ps.price_current`)}
      AND ${hasEarlierPrice(sql`ps`)}
      AND ps.snapshot_date = (
        SELECT MAX(ps_latest.snapshot_date) FROM price_snapshots ps_latest
        WHERE ps_latest.game_id = ps.game_id
          AND ps_latest.is_historical_low = 1
          AND (ps_latest.currency IS NULL OR ps_latest.currency = 'USD')
          AND ps_latest.snapshot_date >= date('now', '-' || ${daysBack} || ' days')
          AND ${noEarlierRowAtOrUnderSql(sql`ps_latest.game_id`, sql`ps_latest.snapshot_date`, sql`ps_latest.price_current`)}
          AND ${hasEarlierPrice(sql`ps_latest`)}
      )
  `) as Array<{ gameId: number; title: string; id: number; price: number; discount: number; date: string }>;

  const cheapest = new Map<number, (typeof rows)[number]>();
  for (const row of rows) {
    const best = cheapest.get(row.gameId);
    if (!best || row.price < best.price || (row.price === best.price && row.id < best.id)) {
      cheapest.set(row.gameId, row);
    }
  }
  const newestFirst = [...cheapest.values()].sort((a, b) => b.date.localeCompare(a.date) || b.gameId - a.gameId);
  return newestFirst.slice(0, limit).map(({ gameId, title, price, discount, date }) => ({
    type: 'new_atl',
    gameId,
    title,
    detail: `$${price.toFixed(2)} (-${discount}%) new low`,
    date,
  }));
}

interface RecurrenceRowSent {
  gameId: number;
  currentId: number | null;
  id: number;
  snapshotDate: string;
}

/** The merged-list form getPriceRecurrenceInputs used before; kept only as the reference answer. */
function recurrenceRowsPerPriceRow(gameIds: number[], asOf: string): RecurrenceRowSent[] {
  return testDb.all(sql`
    WITH cur AS (
      SELECT
        g.id AS game_id,
        g.release_date AS release_date,
        g.price_history_backfilled_at AS backfilled_at,
        COALESCE(g.price_history_miss_count, 0) AS backfill_miss_count,
        ${latestSnapshotIdSql(sql`g.id`, asOf)} AS current_id
      FROM games g
      WHERE g.id IN (${sql.join(gameIds.map((id) => sql`${id}`), sql`, `)})
    )
    SELECT
      cur.game_id AS gameId,
      cur.release_date AS releaseDate,
      cur.backfilled_at AS backfilledAt,
      cur.backfill_miss_count AS backfillMissCount,
      cur.current_id AS currentId,
      ps.id,
      ps.store,
      ps.price_current AS priceCurrent,
      ps.price_regular AS priceRegular,
      ps.discount_percent AS discountPercent,
      ps.currency,
      ps.snapshot_date AS snapshotDate,
      CASE WHEN ps.observed_at IS NOT NULL OR date(ps.created_at) = ps.snapshot_date THEN 1 ELSE 0 END AS isLive
    FROM cur
    INNER JOIN price_snapshots ps
      ON ps.game_id = cur.game_id AND ps.snapshot_date <= ${asOf}
    ORDER BY cur.game_id, ps.snapshot_date, ps.id
  `) as RecurrenceRowSent[];
}

interface PlanRow {
  id: number;
  parent: number;
  detail: string;
}

/** The one price_snapshots statement `run` executes. */
function priceStatement(run: () => unknown): { query: string; params: unknown[] } {
  statements = [];
  run();
  const priceReads = statements.filter(({ query }) => query.includes('price_snapshots'));
  expect(priceReads).toHaveLength(1);
  return priceReads[0];
}

/**
 * For the one price statement `run` executes, reads SQLite's plan and reports, for
 * each pick (a subquery over a ps_* alias), the tables whose rows drive it and
 * whether any query around it is itself re-run per outer row. ps_prior is left out:
 * it is the prior-low check on one candidate row, not a pick.
 */
function pricePicks(run: () => unknown): Array<{ drivenBy: string[]; nestedInCorrelated: boolean }> {
  const { query, params } = priceStatement(run);
  const plan = testDb.$client.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params) as PlanRow[];
  const byId = new Map(plan.map((row) => [row.id, row]));
  const tableOf = (row: PlanRow) => /^(?:SCAN|SEARCH) (\S+)/.exec(row.detail)?.[1];

  return plan
    .filter((row) => /^ps_(?!prior$)/.test(tableOf(row) ?? ''))
    .map((pick) => {
      const subquery = byId.get(pick.parent);
      if (!subquery) throw new Error(`${pick.detail} is not in a subquery: ${JSON.stringify(plan)}`);
      let nestedInCorrelated = false;
      for (let up = byId.get(subquery.parent); up; up = byId.get(up.parent)) {
        if (up.detail.startsWith('CORRELATED')) nestedInCorrelated = true;
      }
      const drivenBy = plan
        .filter((row) => row.parent === subquery.parent)
        .flatMap((row) => tableOf(row) ?? []);
      return { drivenBy, nestedInCorrelated };
    });
}

/** One pick, driven only by the games rows, inside a list SQLite builds once. */
const ONCE_PER_GAME = [{ drivenBy: ['g'], nestedInCorrelated: false }];

describe('each price pick runs once per game, not once per price row', () => {
  it('getLatestPriceSnapshots', () => {
    expect(pricePicks(() => getLatestPriceSnapshots([1, 2, 3]))).toEqual(ONCE_PER_GAME);
  });

  it('getDealsCount', () => {
    expect(pricePicks(() => getDealsCount())).toEqual(ONCE_PER_GAME);
  });

  it('getRecentAtlEvents', () => {
    // One membership row per game, so ug and g together are still once per game.
    expect(pricePicks(() => getRecentAtlEvents('default'))).toEqual([
      { drivenBy: ['ug', 'g'], nestedInCorrelated: false },
    ]);
  });

  it('getPriceRecurrenceInputs', () => {
    // The merge does not depend on the number of games, so check one game and several.
    for (const ids of [[1], [1, 2, 3]]) {
      expect(pricePicks(() => getPriceRecurrenceInputs(ids, '2026-12-20'))).toEqual(ONCE_PER_GAME);
    }
  });

  it('the pick walks the prices from the newest day, and does not sort the whole history', () => {
    for (const run of [() => getLatestPriceSnapshots([1, 2, 3]), () => getDealsCount()]) {
      const { query, params } = priceStatement(run);
      const plan = testDb.$client.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params) as PlanRow[];
      const steps = plan.map(({ detail }) => detail);
      expect(steps).toContainEqual(expect.stringMatching(/^SEARCH ps_pick USING INDEX ps_game_snapshot_idx /));
      // SQLite sorts only within a day.
      expect(steps.filter((step) => step.includes('ORDER BY'))).toEqual(['USE TEMP B-TREE FOR LAST 4 TERMS OF ORDER BY']);
    }
  });

  it('the plan check recognises the per-price-row form', () => {
    const perPriceRow = [{ drivenBy: ['price_snapshots'], nestedInCorrelated: false }];
    expect(pricePicks(() => latestRowsPerPriceRow([1, 2, 3]))).toEqual(perPriceRow);
    expect(pricePicks(() => dealsCountPerPriceRow())).toEqual(perPriceRow);
    expect(pricePicks(() => recentAtlEventsPerPriceRow())).toEqual([
      { drivenBy: ['ug', 'g', 'ps'], nestedInCorrelated: false },
    ]);
    expect(pricePicks(() => recurrenceRowsPerPriceRow([1, 2, 3], '2026-12-20'))).toEqual([
      { drivenBy: ['g', 'ps'], nestedInCorrelated: false },
    ]);
  });
});

describe('the per-game reads return the same rows as the per-price-row form', () => {
  const DAY = '2026-12-20';
  const EARLY = '2026-12-20T08:00:00.000Z';
  const LATE = '2026-12-20T18:00:00.000Z';
  let nextAppId = 1;
  const game = (title: string) => seedGame(testDb, { steamAppId: nextAppId++, title });
  const price = (gameId: number, store: string, over: Partial<typeof priceSnapshots.$inferInsert>) =>
    seedPriceSnapshot(testDb, gameId, { store, snapshotDate: DAY, observedAt: LATE, ...over });

  /** Seeds every case and returns the expected latest row id by game id. */
  function seedCases() {
    const winners = new Map<number, number>();

    // Newest date wins over a cheaper, later-inserted older row; long uneven history.
    const byDate = game('Newest date');
    winners.set(byDate, price(byDate, 'steam', { priceCurrent: 30 }));
    for (let day = 1; day <= 19; day++) {
      const snapshotDate = `2026-12-${String(day).padStart(2, '0')}`;
      price(byDate, 'steam', { snapshotDate, priceCurrent: day });
      price(byDate, 'gog', { snapshotDate, priceCurrent: day + 1 });
    }

    // Same day: newest observed_at wins over a cheaper row.
    const byObserved = game('Newest observation');
    winners.set(byObserved, price(byObserved, 'steam', { priceCurrent: 20 }));
    price(byObserved, 'gog', { priceCurrent: 5, observedAt: EARLY });

    // Same day: NULL observed_at sorts last.
    const byNull = game('NULL observation last');
    winners.set(byNull, price(byNull, 'steam', { priceCurrent: 20, observedAt: EARLY }));
    price(byNull, 'gog', { priceCurrent: 5, observedAt: null });

    // Same day and observation: lowest price wins.
    const byPrice = game('Lowest price');
    winners.set(byPrice, price(byPrice, 'steam', { priceCurrent: 5 }));
    price(byPrice, 'gog', { priceCurrent: 9 });

    // Same day, both NULL observation: lowest price wins.
    const byPriceNull = game('Lowest price, NULL observations');
    winners.set(byPriceNull, price(byPriceNull, 'steam', { priceCurrent: 5, observedAt: null }));
    price(byPriceNull, 'gog', { priceCurrent: 9, observedAt: null });

    // Everything ties: highest id wins.
    const byId = game('Highest id');
    price(byId, 'steam', { priceCurrent: 5 });
    price(byId, 'humble', { priceCurrent: 5 });
    winners.set(byId, price(byId, 'gog', { priceCurrent: 5 }));

    // The latest row has no discount although an older one does.
    const saleOver = game('Sale over');
    price(saleOver, 'steam', { snapshotDate: '2026-12-01', priceCurrent: 5, discountPercent: 75 });
    winners.set(saleOver, price(saleOver, 'steam', { priceCurrent: 20, discountPercent: 0 }));

    const single = game('One row');
    winners.set(single, price(single, 'steam', {}));

    return { winners, saleOver, single, noPrices: game('No prices') };
  }

  const byGame = (rows: Iterable<{ id: number; gameId: number }>) => [...rows].sort((a, b) => a.gameId - b.gameId);

  it('getLatestPriceSnapshots', () => {
    const { winners, saleOver, single, noPrices } = seedCases();
    const all = [...winners.keys(), noPrices];

    for (const ids of [all, [single, saleOver], [single, single], [noPrices], [9999], []]) {
      const got = getLatestPriceSnapshots(ids);
      const reference = latestRowsPerPriceRow(ids).map(({ createdAt: _createdAt, fetchedItadId: _fetchedItadId, ...row }) => row);
      expect(byGame(got.values())).toEqual(byGame(reference));
      expect([...got].every(([gameId, row]) => gameId === row.gameId)).toBe(true);
    }

    const latest = getLatestPriceSnapshots(all);
    expect(new Map([...latest].map(([gameId, row]) => [gameId, row.id]))).toEqual(winners);
  });

  it('getDealsCount', () => {
    expect(getDealsCount()).toBe(0);
    const { winners } = seedCases();
    expect(getDealsCount()).toBe(dealsCountPerPriceRow());
    // Every priced game but the one whose sale is over.
    expect(getDealsCount()).toBe(winners.size - 1);
  });

  it('getPriceRecurrenceInputs', () => {
    const { winners, single, noPrices } = seedCases();

    // Newest row in another currency: it is the latest row, but it is no USD price.
    const foreignLatest = game('Latest row in another currency');
    price(foreignLatest, 'steam', { snapshotDate: '2026-12-10', priceCurrent: 15 });
    winners.set(foreignLatest, price(foreignLatest, 'gog', { priceCurrent: 5, currency: 'EUR' }));

    // Its only row is newer than the early dates below, so it has no entry there.
    const upcoming = game('Prices only after the early dates');
    winners.set(upcoming, price(upcoming, 'steam', { priceCurrent: 7 }));

    const all = [...winners.keys(), noPrices];

    /** Runs the function, then the exact statement it sent, so the raw rows can be compared. */
    const read = (ids: number[], asOf: string) => {
      let inputs: ReturnType<typeof getPriceRecurrenceInputs> = new Map();
      const { query, params } = priceStatement(() => {
        inputs = getPriceRecurrenceInputs(ids, asOf);
      });
      return { inputs, rows: testDb.$client.prepare(query).all(...params) as RecurrenceRowSent[] };
    };

    // After every row, on the newest day, before it, and before any row.
    for (const asOf of ['2026-12-31', DAY, '2026-12-10', '2025-01-01']) {
      for (const ids of [all, [single], [single, single], [noPrices], [9999]]) {
        const { inputs, rows } = read(ids, asOf);
        const reference = recurrenceRowsPerPriceRow(ids, asOf);
        expect(rows).toEqual(reference);
        expect([...inputs.keys()]).toEqual([...new Set(reference.map(({ gameId }) => gameId))]);
      }
    }

    const latest = read(all, DAY);
    expect(new Map(latest.rows.map(({ gameId, currentId }) => [gameId, currentId]))).toEqual(winners);
    expect(latest.inputs.get(foreignLatest)).toMatchObject({ current: null, snapshotCount: 2 });
    expect(latest.inputs.get(foreignLatest)?.rows.map(({ priceCurrent }) => priceCurrent)).toEqual([15]);

    const [byDate] = winners.keys();
    const early = read(all, '2026-12-10').inputs;
    expect(early.get(byDate)).toMatchObject({
      current: { store: 'steam', date: '2026-12-10', priceCurrent: 10 },
      snapshotCount: 20,
    });
    expect(early.get(foreignLatest)?.current?.priceCurrent).toBe(15);
    expect(early.has(upcoming)).toBe(false);

    expect(getPriceRecurrenceInputs([], DAY).size).toBe(0);
  });
});

describe('the shared latest-price order', () => {
  /*
   * The reads of the latest row cannot show this rule at work: they walk the
   * (game_id, snapshot_date) index backwards, which already visits the highest id
   * first. The same-day baseline fixes the date, so SQLite walks the index forwards
   * and visits the lowest id first; only the last sort key makes the highest id win.
   */
  it('the highest id wins when date, observation and price all tie', () => {
    // Both store orders, so an index on the store cannot give the right row by luck.
    for (const [i, stores] of [['steam', 'humble', 'gog'], ['gog', 'humble', 'steam']].entries()) {
      const gameId = seedGame(testDb, { steamAppId: 1 + i, title: stores.join() });
      const ids = stores.map((store) =>
        seedPriceSnapshot(testDb, gameId, {
          store,
          priceCurrent: 5,
          historicalLowPrice: 5,
          snapshotDate: '2026-12-20',
          observedAt: '2026-12-20T08:00:00.000Z',
        }),
      );
      const pick = previousSnapshotIdSql(sql`${gameId}`, sql`${'2026-12-20'}`, sql`${'2026-12-20T18:00:00.000Z'}`);
      expect(testDb.all(sql`SELECT ${pick} AS id`)).toEqual([{ id: Math.max(...ids) }]);
    }
  });
});

describe('getRecentAtlEvents returns the same events as the per-price-row form', () => {
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  let nextAppId = 1;
  /** `membership` null leaves the game untracked. */
  const gameWithoutPrices = (title: string, membership: Parameters<typeof seedUserGame>[2] | null = { isOwned: true }) => {
    const id = seedGame(testDb, { steamAppId: nextAppId++, title });
    if (membership) seedUserGame(testDb, id, membership);
    return id;
  };
  /** With a dearer price before every window, because one price alone is never a new low. */
  const game = (...args: Parameters<typeof gameWithoutPrices>) => {
    const id = gameWithoutPrices(...args);
    seedPriceSnapshot(testDb, id, { store: 'first', priceCurrent: 90, priceRegular: 90, snapshotDate: ago(90) });
    return id;
  };
  /** A row flagged as a low. The discount is part of the event, so a different one tells rows apart. */
  const low = (
    gameId: number,
    days: number,
    store: string,
    priceCurrent: number,
    discountPercent: number,
    over: Partial<typeof priceSnapshots.$inferInsert> = {},
  ) =>
    seedPriceSnapshot(testDb, gameId, {
      store, priceCurrent, discountPercent, snapshotDate: ago(days), isHistoricalLow: true, ...over,
    });

  /** Seeds every case and returns the expected events, in game order. */
  function seedCases() {
    const expected: Array<{ gameId: number; detail: string; date: string }> = [];
    const expectEvent = (gameId: number, days: number, detail: string) =>
      void expected.push({ gameId, detail: `${detail} new low`, date: ago(days) });

    const severalDays = game('Several qualifying days, newest inserted first');
    low(severalDays, 2, 'steam', 10, 50);
    low(severalDays, 9, 'steam', 30, 10);
    low(severalDays, 5, 'gog', 20, 30);
    expectEvent(severalDays, 2, '$10.00 (-50%)');

    const dearerFirst = game('Two stores on one day, dearer row first');
    low(dearerFirst, 2, 'steam', 12, 40);
    low(dearerFirst, 2, 'gog', 10, 50);
    expectEvent(dearerFirst, 2, '$10.00 (-50%)');

    const cheaperFirst = game('Two stores on one day, cheaper row first');
    low(cheaperFirst, 2, 'gog', 10, 50);
    low(cheaperFirst, 2, 'steam', 12, 40);
    expectEvent(cheaperFirst, 2, '$10.00 (-50%)');

    const equalPrices = game('Three stores on one day at one price');
    low(equalPrices, 2, 'humble', 10, 51);
    low(equalPrices, 2, 'gog', 10, 52);
    low(equalPrices, 2, 'steam', 10, 53);
    expectEvent(equalPrices, 2, '$10.00 (-51%)');

    // Only a giveaway can be an older, cheaper low: any other cheaper row stops the newer one being a new low.
    const cheaperOlderDay = game('An older day is cheaper than the newest day');
    low(cheaperOlderDay, 5, 'epic', 0, 100);
    low(cheaperOlderDay, 2, 'steam', 10, 50);
    expectEvent(cheaperOlderDay, 2, '$10.00 (-50%)');

    const oneStoreQualifies = game('Only the second store of the day is a new low');
    low(oneStoreQualifies, 30, 'steam', 10, 50);
    low(oneStoreQualifies, 2, 'steam', 10, 50);
    low(oneStoreQualifies, 2, 'gog', 8, 60);
    expectEvent(oneStoreQualifies, 2, '$8.00 (-60%)');

    const repeated = game('New low, then the same price again');
    low(repeated, 6, 'steam', 9, 55);
    low(repeated, 2, 'steam', 9, 56);
    expectEvent(repeated, 6, '$9.00 (-55%)');

    const notFlagged = game('Newest day is not flagged as a low');
    low(notFlagged, 4, 'steam', 9, 55);
    low(notFlagged, 1, 'steam', 5, 75, { isHistoricalLow: false });
    expectEvent(notFlagged, 4, '$9.00 (-55%)');

    low(game('Low outside the window'), 20, 'steam', 9, 55);

    const earlierEqual = game('Earlier equal price outside the window');
    low(earlierEqual, 30, 'gog', 10, 50, { isHistoricalLow: false });
    low(earlierEqual, 2, 'steam', 10, 50);

    const foreignPrior = game('Earlier lower price in another currency');
    low(foreignPrior, 30, 'gog', 5, 50, { currency: 'EUR' });
    low(foreignPrior, 2, 'steam', 10, 50);
    expectEvent(foreignPrior, 2, '$10.00 (-50%)');

    const foreignLow = game('The low itself is in another currency');
    low(foreignLow, 3, 'steam', 10, 50);
    low(foreignLow, 2, 'gog', 8, 60, { currency: 'EUR' });
    expectEvent(foreignLow, 3, '$10.00 (-50%)');

    const foreignSameDay = game('A cheaper low in another currency on the same day');
    low(foreignSameDay, 2, 'gog', 8, 60, { currency: 'EUR' });
    low(foreignSameDay, 2, 'steam', 10, 50);
    expectEvent(foreignSameDay, 2, '$10.00 (-50%)');

    low(game('Only a low in another currency'), 2, 'gog', 8, 60, { currency: 'EUR' });

    const noCurrency = game('The low has no currency');
    const noCurrencyRow = low(noCurrency, 2, 'steam', 10, 50);
    // The seed helper turns a null currency into USD, so clear it afterwards.
    testDb.update(priceSnapshots).set({ currency: null }).where(eq(priceSnapshots.id, noCurrencyRow)).run();
    expectEvent(noCurrency, 2, '$10.00 (-50%)');

    const observations = game('NULL observation first, then a stamped one');
    low(observations, 2, 'steam', 10, 50, { observedAt: null });
    low(observations, 2, 'gog', 9, 55, { observedAt: `${ago(2)}T12:00:00.000Z` });
    expectEvent(observations, 2, '$9.00 (-55%)');

    // The observation time plays no part here, unlike in the latest-price order.
    const cheaperUnstamped = game('Cheaper row without an observation time');
    low(cheaperUnstamped, 2, 'steam', 10, 50, { observedAt: `${ago(2)}T12:00:00.000Z` });
    low(cheaperUnstamped, 2, 'gog', 9, 55, { observedAt: null });
    expectEvent(cheaperUnstamped, 2, '$9.00 (-55%)');

    const wishlisted = game('Wishlisted', { isWishlisted: true });
    low(wishlisted, 2, 'steam', 10, 50);
    expectEvent(wishlisted, 2, '$10.00 (-50%)');

    const removedAt = '2026-01-01T00:00:00.000Z';
    low(game('Removed from the wishlist', { isWishlisted: true, wishlistRemovedAt: removedAt }), 2, 'steam', 10, 50);

    const removedOwned = game('Removed from the wishlist, owned', {
      isOwned: true, isWishlisted: true, wishlistRemovedAt: removedAt,
    });
    low(removedOwned, 2, 'steam', 10, 50);
    expectEvent(removedOwned, 2, '$10.00 (-50%)');

    low(game('Neither owned nor wishlisted', {}), 2, 'steam', 10, 50);
    low(game("Another user's game", { userId: 'someone-else', isOwned: true }), 2, 'steam', 10, 50);
    low(game('Untracked', null), 2, 'steam', 10, 50);
    gameWithoutPrices('No prices');

    low(gameWithoutPrices('One price alone'), 2, 'steam', 10, 50);

    const onlyGiveaway = gameWithoutPrices('Only a giveaway before');
    low(onlyGiveaway, 5, 'epic', 0, 100);
    low(onlyGiveaway, 2, 'steam', 10, 50);

    const onlyForeign = gameWithoutPrices('Only another currency before');
    low(onlyForeign, 5, 'gog', 20, 50, { currency: 'EUR' });
    low(onlyForeign, 2, 'steam', 10, 50);

    return expected;
  }

  it('one event per game, from the cheapest store of its newest qualifying day', () => {
    const expected = seedCases();
    const events = getRecentAtlEvents('default', 14, 100);
    expect(events).toEqual(recentAtlEventsPerPriceRow(14, 100));
    expect(
      events.map(({ gameId, detail, date }) => ({ gameId, detail, date })).sort((a, b) => a.gameId - b.gameId),
    ).toEqual(expected);
  });

  it('games tied on the date at the limit go by highest game id', () => {
    const expected = seedCases();
    const order = [...expected]
      .sort((a, b) => b.date.localeCompare(a.date) || b.gameId - a.gameId)
      .map(({ gameId }) => gameId);
    // Several games share the newest day, so a low limit cuts through a tie.
    expect(expected.filter(({ date }) => date === ago(2)).length).toBeGreaterThan(5);

    for (let limit = 1; limit <= expected.length + 1; limit++) {
      const events = getRecentAtlEvents('default', 14, limit);
      expect(events).toEqual(recentAtlEventsPerPriceRow(14, limit));
      expect(events.map(({ gameId }) => gameId)).toEqual(order.slice(0, limit));
    }
  });

  it('a different window', () => {
    seedCases();
    // 2 puts the shared newest day exactly on the window's first day.
    for (const daysBack of [1, 2, 4, 25, 60]) {
      expect(getRecentAtlEvents('default', daysBack, 100)).toEqual(recentAtlEventsPerPriceRow(daysBack, 100));
    }
    // The low from 20 days ago is news in a 25-day window.
    expect(getRecentAtlEvents('default', 25, 100).map(({ title }) => title)).toContain('Low outside the window');
  });
});
