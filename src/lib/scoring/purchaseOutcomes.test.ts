import { describe, it, expect } from 'vitest';
import {
  computePurchaseOutcomes,
  filterGameList,
  playColumn,
  priceKey,
  purchaseDate,
  sameDayKey,
  share,
  sortGameList,
  type GameListRow,
  type OutcomeRow,
  type OutcomeTable,
  type PurchaseOutcomeInput,
} from './purchaseOutcomes';

const NOW = new Date('2026-06-15T12:00:00.000Z');

let nextId = 1;
function game(overrides: Partial<PurchaseOutcomeInput> = {}): PurchaseOutcomeInput {
  const gameId = overrides.gameId ?? nextId++;
  return {
    gameId,
    title: `Game ${gameId}`,
    pricePaid: 10,
    purchasedAt: '2025-03-01',
    playtimeMinutes: 0,
    enjoymentRating: null,
    ...overrides,
  };
}

function compute(games: PurchaseOutcomeInput[], unpricedOwnedCount = 0, now: Date = NOW) {
  return computePurchaseOutcomes({ games, unpricedOwnedCount }, now);
}

function rowByKey<R extends OutcomeRow>(table: OutcomeTable<R>, key: string): R {
  const row = table.rows.find((r) => r.key === key);
  if (!row) throw new Error(`no row ${key} in ${table.key}`);
  return row;
}

describe('playColumn — lifetime Steam minutes', () => {
  it('59 minutes is under an hour and 60 is 1h+', () => {
    expect(playColumn(59)).toBe('under_hour');
    expect(playColumn(60)).toBe('hour_plus');
  });

  it('1 minute is under an hour and 0 is none', () => {
    expect(playColumn(1)).toBe('under_hour');
    expect(playColumn(0)).toBe('none');
  });

  it('a negative or non-numeric count is none', () => {
    expect(playColumn(-5)).toBe('none');
    expect(playColumn(Number.NaN)).toBe('none');
  });
});

describe('priceKey — exact USD edges', () => {
  it.each([
    [4.99, 'price:under-5'],
    [5, 'price:5-15'],
    [14.99, 'price:5-15'],
    [15, 'price:15-30'],
    [29.99, 'price:15-30'],
    [30, 'price:30+'],
  ])('%s lands in %s', (price, key) => {
    expect(priceKey(price)).toBe(key);
  });
});

describe('sameDayKey', () => {
  it.each([
    [1, 'same-day:1'],
    [2, 'same-day:2-3'],
    [3, 'same-day:2-3'],
    [4, 'same-day:4+'],
    [9, 'same-day:4+'],
  ])('a group of %s is %s', (size, key) => {
    expect(sameDayKey(size)).toBe(key);
  });
});

describe('purchaseDate', () => {
  it('reads the calendar date, ignoring a time suffix', () => {
    expect(purchaseDate('2024-11-29')).toBe('2024-11-29');
    expect(purchaseDate('2024-11-29T23:10:00.000Z')).toBe('2024-11-29');
  });

  it('is null for a missing or malformed value', () => {
    expect(purchaseDate(null)).toBeNull();
    expect(purchaseDate('')).toBeNull();
    expect(purchaseDate('last spring')).toBeNull();
  });
});

describe('share — count, total and derived percent', () => {
  it('11 of 13 is 85 percent', () => {
    expect(share(11, 13)).toEqual({ count: 11, total: 13, percent: 85 });
  });

  it('an empty total has no percent', () => {
    expect(share(0, 0)).toEqual({ count: 0, total: 0, percent: null });
  });
});

describe('play columns in a table row', () => {
  it('splits a row 1h+ / 1-59 / 0 at the 59/60 minute edge, each out of the row', () => {
    const out = compute([
      game({ gameId: 1, playtimeMinutes: 60 }),
      game({ gameId: 2, playtimeMinutes: 59 }),
      game({ gameId: 3, playtimeMinutes: 0 }),
      game({ gameId: 4, playtimeMinutes: 600 }),
    ]);
    const row = rowByKey(out.price, 'price:5-15');
    expect(row.play.hour_plus).toEqual({ count: 2, total: 4, percent: 50 });
    expect(row.play.under_hour).toEqual({ count: 1, total: 4, percent: 25 });
    expect(row.play.none).toEqual({ count: 1, total: 4, percent: 25 });
  });
});

describe('"Bought on the same day" table', () => {
  it('rows a game by the number of priced, dated games sharing its calendar date', () => {
    const out = compute([
      // 1 on its own day
      game({ gameId: 1, purchasedAt: '2025-01-01' }),
      // 2 on one day
      game({ gameId: 2, purchasedAt: '2025-02-01' }),
      game({ gameId: 3, purchasedAt: '2025-02-01' }),
      // 3 on one day (one stored with a time suffix lands on the same date)
      game({ gameId: 4, purchasedAt: '2025-03-01' }),
      game({ gameId: 5, purchasedAt: '2025-03-01' }),
      game({ gameId: 6, purchasedAt: '2025-03-01T22:00:00.000Z' }),
      // 4 on one day
      game({ gameId: 7, purchasedAt: '2025-04-01' }),
      game({ gameId: 8, purchasedAt: '2025-04-01' }),
      game({ gameId: 9, purchasedAt: '2025-04-01' }),
      game({ gameId: 10, purchasedAt: '2025-04-01' }),
    ]);
    expect(out.sameDay.rows.map((r) => r.key)).toEqual(['same-day:1', 'same-day:2-3', 'same-day:4+']);
    expect(rowByKey(out.sameDay, 'same-day:1').gameIds).toEqual([1]);
    expect(rowByKey(out.sameDay, 'same-day:2-3').gameIds).toEqual([2, 3, 4, 5, 6]);
    expect(rowByKey(out.sameDay, 'same-day:4+').gameIds).toEqual([7, 8, 9, 10]);
    // Counts games, not orders: the 2-3 row is 5 games, out of 10 covered.
    expect(rowByKey(out.sameDay, 'same-day:2-3').games).toEqual({ count: 5, total: 10, percent: 50 });
    expect(out.sameDay.covered).toBe(10);
  });

  it('covers only dated games: an undated game neither forms nor joins a group', () => {
    const out = compute([
      game({ gameId: 1, purchasedAt: '2025-05-05' }),
      game({ gameId: 2, purchasedAt: null }),
      game({ gameId: 3, purchasedAt: null }),
    ]);
    expect(out.sameDay.covered).toBe(1);
    expect(rowByKey(out.sameDay, 'same-day:1').gameIds).toEqual([1]);
    expect(rowByKey(out.sameDay, 'same-day:2-3').gameIds).toEqual([]);
  });
});

describe('"What you paid" table', () => {
  it('buckets by the exact edges 4.99/5, 14.99/15, 29.99/30 and covers undated games too', () => {
    const out = compute([
      game({ gameId: 1, pricePaid: 4.99 }),
      game({ gameId: 2, pricePaid: 5, purchasedAt: null }),
      game({ gameId: 3, pricePaid: 14.99 }),
      game({ gameId: 4, pricePaid: 15 }),
      game({ gameId: 5, pricePaid: 29.99, purchasedAt: null }),
      game({ gameId: 6, pricePaid: 30 }),
    ]);
    expect(out.price.rows.map((r) => [r.key, r.gameIds])).toEqual([
      ['price:under-5', [1]],
      ['price:5-15', [2, 3]],
      ['price:15-30', [4, 5]],
      ['price:30+', [6]],
    ]);
    expect(out.price.covered).toBe(6);
  });
});

describe('"By year bought" table', () => {
  it('rows each calendar year with games, spent and play columns, oldest first', () => {
    const out = compute([
      game({ gameId: 1, purchasedAt: '2024-12-31', pricePaid: 0.1, playtimeMinutes: 120 }),
      game({ gameId: 2, purchasedAt: '2024-01-01', pricePaid: 0.2 }),
      game({ gameId: 3, purchasedAt: '2023-07-04', pricePaid: 19.99, playtimeMinutes: 30 }),
      game({ gameId: 4, purchasedAt: null, pricePaid: 50 }),
    ]);
    expect(out.byYear.rows.map((r) => r.key)).toEqual(['year:2023', 'year:2024']);
    const y2024 = rowByKey(out.byYear, 'year:2024');
    expect(y2024.year).toBe(2024);
    expect(y2024.gameIds).toEqual([1, 2]);
    expect(y2024.games).toEqual({ count: 2, total: 3, percent: 67 });
    expect(y2024.spent).toBe(0.3);
    expect(y2024.play.hour_plus).toEqual({ count: 1, total: 2, percent: 50 });
    expect(y2024.play.under_hour).toEqual({ count: 0, total: 2, percent: 0 });
    expect(y2024.play.none).toEqual({ count: 1, total: 2, percent: 50 });
    const y2023 = rowByKey(out.byYear, 'year:2023');
    expect(y2023.play.hour_plus).toEqual({ count: 0, total: 1, percent: 0 });
    expect(y2023.play.under_hour).toEqual({ count: 1, total: 1, percent: 100 });
    expect(y2023.play.none).toEqual({ count: 0, total: 1, percent: 0 });
    expect(y2023.spent).toBe(19.99);
    // The undated game is outside this table.
    expect(out.byYear.covered).toBe(3);
  });

  it('rounds each price to cents before summing yearly spend', () => {
    const out = compute([
      game({ gameId: 1, purchasedAt: '2024-01-01', pricePaid: 0.29 }),
      game({ gameId: 2, purchasedAt: '2024-02-01', pricePaid: 0.29 }),
      game({ gameId: 3, purchasedAt: '2024-03-01', pricePaid: 0.29 }),
    ]);
    expect(rowByKey(out.byYear, 'year:2024').spent).toBe(0.87);
  });

  it('marks the current year (from the injected clock) year-to-date, and only it', () => {
    const games = [
      game({ gameId: 1, purchasedAt: '2026-02-01' }),
      game({ gameId: 2, purchasedAt: '2025-02-01' }),
    ];
    const mid2026 = compute(games, 0, new Date('2026-06-15T12:00:00.000Z'));
    expect(rowByKey(mid2026.byYear, 'year:2026').yearToDate).toBe(true);
    expect(rowByKey(mid2026.byYear, 'year:2026').label).toBe('2026 (year to date)');
    expect(rowByKey(mid2026.byYear, 'year:2025').yearToDate).toBe(false);

    const in2027 = compute(games, 0, new Date('2027-01-02T00:00:00.000Z'));
    expect(rowByKey(in2027.byYear, 'year:2026').yearToDate).toBe(false);
    expect(rowByKey(in2027.byYear, 'year:2026').label).toBe('2026');
  });

  it('has no current-year row when nothing was bought this year', () => {
    const out = compute([game({ gameId: 1, purchasedAt: '2025-02-01' })], 0, new Date('2026-06-15T00:00:00.000Z'));
    expect(out.byYear.rows.map((r) => r.key)).toEqual(['year:2025']);
    expect(out.byYear.rows.some((r) => r.yearToDate)).toBe(false);
  });
});

describe('coverage', () => {
  it('counts unpriced owned games and priced games with no purchase date', () => {
    const out = compute(
      [
        game({ gameId: 1, purchasedAt: '2025-01-01' }),
        game({ gameId: 2, purchasedAt: null }),
        game({ gameId: 3, purchasedAt: 'not a date' }),
      ],
      4,
    );
    expect(out.coverage).toEqual({
      pricedGames: 3,
      unpricedOwnedGames: 4,
      undatedPricedGames: 2,
      sameDay: 1,
      price: 3,
      byYear: 1,
    });
  });

  it('keeps a zero or negative price out of every table and counts it as unpriced', () => {
    const out = compute([game({ gameId: 1, pricePaid: 0 }), game({ gameId: 2, pricePaid: -3 }), game({ gameId: 3 })], 1);
    expect(out.coverage.pricedGames).toBe(1);
    expect(out.coverage.unpricedOwnedGames).toBe(3);
    expect(out.price.covered).toBe(1);
    expect(out.sameDay.covered).toBe(1);
    expect(out.byYear.covered).toBe(1);
    expect(out.games.map((g) => g.gameId)).toEqual([3]);
  });
});

describe('row gameIds filter the game list', () => {
  it('a row lists exactly its games, ascending, and filterGameList returns them in list order', () => {
    const out = compute([
      game({ gameId: 30, pricePaid: 40 }),
      game({ gameId: 10, pricePaid: 2 }),
      game({ gameId: 20, pricePaid: 35 }),
    ]);
    const row = rowByKey(out.price, 'price:30+');
    expect(row.gameIds).toEqual([20, 30]);
    const sortedByPrice = sortGameList(out.games, 'pricePaid', 'desc');
    expect(filterGameList(sortedByPrice, row).map((g) => g.gameId)).toEqual([30, 20]);
  });
});

describe('game list rows', () => {
  it('carries title, price, date, Steam hours and rating, newest purchase first, undated last', () => {
    const out = compute([
      game({ gameId: 1, title: 'Old', purchasedAt: '2020-01-01', playtimeMinutes: 90, enjoymentRating: 4 }),
      game({ gameId: 2, title: 'Undated', purchasedAt: null }),
      game({ gameId: 3, title: 'New', purchasedAt: '2026-01-01T08:00:00Z', pricePaid: 12.5 }),
    ]);
    expect(out.games).toEqual([
      { gameId: 3, title: 'New', pricePaid: 12.5, purchasedAt: '2026-01-01', steamMinutes: 0, steamHours: 0, rating: null },
      { gameId: 1, title: 'Old', pricePaid: 10, purchasedAt: '2020-01-01', steamMinutes: 90, steamHours: 1.5, rating: 4 },
      { gameId: 2, title: 'Undated', pricePaid: 10, purchasedAt: null, steamMinutes: 0, steamHours: 0, rating: null },
    ]);
  });
});

describe('sortGameList — each column, both directions, nulls last', () => {
  const rows: GameListRow[] = [
    { gameId: 1, title: 'bravo', pricePaid: 20, purchasedAt: '2024-05-01', steamMinutes: 30, steamHours: 0.5, rating: 3 },
    { gameId: 2, title: 'Alpha', pricePaid: 5, purchasedAt: null, steamMinutes: 600, steamHours: 10, rating: null },
    { gameId: 3, title: 'charlie', pricePaid: 60, purchasedAt: '2022-01-01', steamMinutes: 0, steamHours: 0, rating: 5 },
    { gameId: 4, title: 'Delta', pricePaid: 1, purchasedAt: '2025-09-09', steamMinutes: 120, steamHours: 2, rating: null },
  ];
  const ids = (r: GameListRow[]) => r.map((x) => x.gameId);

  it('title, case-insensitive', () => {
    expect(ids(sortGameList(rows, 'title', 'asc'))).toEqual([2, 1, 3, 4]);
    expect(ids(sortGameList(rows, 'title', 'desc'))).toEqual([4, 3, 1, 2]);
  });

  it('price paid', () => {
    expect(ids(sortGameList(rows, 'pricePaid', 'asc'))).toEqual([4, 2, 1, 3]);
    expect(ids(sortGameList(rows, 'pricePaid', 'desc'))).toEqual([3, 1, 2, 4]);
  });

  it('date bought, undated last both ways', () => {
    expect(ids(sortGameList(rows, 'purchasedAt', 'asc'))).toEqual([3, 1, 4, 2]);
    expect(ids(sortGameList(rows, 'purchasedAt', 'desc'))).toEqual([4, 1, 3, 2]);
  });

  it('Steam hours', () => {
    expect(ids(sortGameList(rows, 'steamHours', 'asc'))).toEqual([3, 1, 4, 2]);
    expect(ids(sortGameList(rows, 'steamHours', 'desc'))).toEqual([2, 4, 1, 3]);
  });

  it('rating, unrated last both ways (ties by gameId)', () => {
    expect(ids(sortGameList(rows, 'rating', 'asc'))).toEqual([1, 3, 2, 4]);
    expect(ids(sortGameList(rows, 'rating', 'desc'))).toEqual([3, 1, 2, 4]);
  });

  it('does not mutate its input', () => {
    const before = ids(rows);
    sortGameList(rows, 'pricePaid', 'desc');
    expect(ids(rows)).toEqual(before);
  });
});

describe('reference-shaped fixture', () => {
  it('produces same-day rows 1 / 2-3 / 4+ and price rows by the exact edges, each with 1h+ / 1-59 / 0 counts', () => {
    const fixture: PurchaseOutcomeInput[] = [
      // A 4-game sale day: two never launched, one tried, one played
      game({ gameId: 1, purchasedAt: '2025-11-28', pricePaid: 3.99, playtimeMinutes: 0 }),
      game({ gameId: 2, purchasedAt: '2025-11-28', pricePaid: 4.99, playtimeMinutes: 0 }),
      game({ gameId: 3, purchasedAt: '2025-11-28', pricePaid: 7.49, playtimeMinutes: 25 }),
      game({ gameId: 4, purchasedAt: '2025-11-28', pricePaid: 9.99, playtimeMinutes: 300 }),
      // A pair
      game({ gameId: 5, purchasedAt: '2025-06-20', pricePaid: 19.99, playtimeMinutes: 1200 }),
      game({ gameId: 6, purchasedAt: '2025-06-20', pricePaid: 14.99, playtimeMinutes: 0 }),
      // Singles, one in the current year
      game({ gameId: 7, purchasedAt: '2024-02-14', pricePaid: 59.99, playtimeMinutes: 4000 }),
      game({ gameId: 8, purchasedAt: '2026-03-01', pricePaid: 29.99, playtimeMinutes: 45 }),
      // Undated: price table only
      game({ gameId: 9, purchasedAt: null, pricePaid: 39.99, playtimeMinutes: 61 }),
    ];
    const out = compute(fixture, 2);

    const cells = (r: OutcomeRow) => [r.key, r.games.count, r.play.hour_plus.count, r.play.under_hour.count, r.play.none.count];
    expect(out.sameDay.rows.map(cells)).toEqual([
      ['same-day:1', 2, 1, 1, 0],
      ['same-day:2-3', 2, 1, 0, 1],
      ['same-day:4+', 4, 1, 1, 2],
    ]);
    expect(out.price.rows.map(cells)).toEqual([
      ['price:under-5', 2, 0, 0, 2],
      ['price:5-15', 3, 1, 1, 1],
      ['price:15-30', 2, 1, 1, 0],
      ['price:30+', 2, 2, 0, 0],
    ]);
    expect(out.byYear.rows.map((r) => [r.key, r.games.count, r.spent, r.yearToDate])).toEqual([
      ['year:2024', 1, 59.99, false],
      ['year:2025', 6, 61.44, false],
      ['year:2026', 1, 29.99, true],
    ]);
    expect(out.coverage).toEqual({
      pricedGames: 9,
      unpricedOwnedGames: 2,
      undatedPricedGames: 1,
      sameDay: 8,
      price: 9,
      byYear: 8,
    });
  });
});
