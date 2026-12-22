import { beforeEach, describe, expect, it, vi } from 'vitest';
import { and, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema';
import { priceSnapshots } from './schema';
import { createTestDb, seedGame, seedPriceSnapshot } from './test-helpers';
import type { TestDb } from './test-helpers';

let testDb: TestDb;
let statements: Array<{ query: string; params: unknown[] }> = [];

vi.mock('./index', async () => {
  const actualSchema = await vi.importActual('./schema');
  return { getDb: () => testDb, schema: actualSchema };
});

import { getDealsCount, getLatestPriceSnapshots, latestSnapshotIdSql } from './queries';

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

interface PlanRow {
  id: number;
  parent: number;
  detail: string;
}

/**
 * For the one statement `run` executes, reads SQLite's plan and reports, for each
 * latest-price pick (the subquery over ps_pick), the tables whose rows drive it
 * and whether any query around it is itself re-run per outer row.
 */
function latestPricePicks(run: () => unknown): Array<{ drivenBy: string[]; nestedInCorrelated: boolean }> {
  statements = [];
  run();
  expect(statements).toHaveLength(1);
  const [{ query, params }] = statements;
  const plan = testDb.$client.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params) as PlanRow[];
  const byId = new Map(plan.map((row) => [row.id, row]));
  const tableOf = (row: PlanRow) => /^(?:SCAN|SEARCH) (\S+)/.exec(row.detail)?.[1];

  return plan
    .filter((row) => tableOf(row) === 'ps_pick')
    .map((pick) => {
      const subquery = byId.get(pick.parent);
      if (!subquery) throw new Error(`ps_pick is not in a subquery: ${JSON.stringify(plan)}`);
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

describe('the latest price is picked once per game, not once per price row', () => {
  it('getLatestPriceSnapshots', () => {
    expect(latestPricePicks(() => getLatestPriceSnapshots([1, 2, 3]))).toEqual(ONCE_PER_GAME);
  });

  it('getDealsCount', () => {
    expect(latestPricePicks(() => getDealsCount())).toEqual(ONCE_PER_GAME);
  });

  it('the plan check recognises the per-price-row form', () => {
    const perPriceRow = [{ drivenBy: ['price_snapshots'], nestedInCorrelated: false }];
    expect(latestPricePicks(() => latestRowsPerPriceRow([1, 2, 3]))).toEqual(perPriceRow);
    expect(latestPricePicks(() => dealsCountPerPriceRow())).toEqual(perPriceRow);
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
      const reference = latestRowsPerPriceRow(ids).map(({ createdAt: _createdAt, ...row }) => row);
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
});
