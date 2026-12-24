import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, seedGame, seedPriceSnapshot } from './test-helpers';
import type { TestDb } from './test-helpers';

let db: TestDb;
vi.mock('./index', async () => ({
  getDb: () => db,
  schema: await vi.importActual('./schema'),
}));

import { getPriceHistory } from './queries';

const EARLIER = 'earlier-entry';
const NOW = 'current-entry';

let gameId: number;
beforeEach(() => {
  db = createTestDb();
  gameId = seedGame(db, { steamAppId: 1, title: 'Made-up Game', itadGameId: NOW });
});

const price = (snapshotDate: string, priceCurrent: number, fetchedItadId: string | null, store = 'steam', game = gameId) =>
  seedPriceSnapshot(db, game, { snapshotDate, priceCurrent, fetchedItadId, store });
/** What the chart gets, oldest first. */
const chart = (limit = 5000) => getPriceHistory(gameId, limit).reverse()
  .map((row) => [row.snapshotDate, row.priceCurrent, row.isEarlierLink ? 'earlier' : 'current']);

describe('the chart read and prices of an earlier link', () => {
  it('returns them marked, for days before the first current price only', () => {
    price('2026-01-01', 9, EARLIER);
    price('2026-01-01', 7, 'an even earlier entry', 'gog');
    price('2026-02-01', 8, EARLIER);
    price('2026-03-01', 3, EARLIER, 'gog');
    price('2026-03-01', 20, NOW);
    price('2026-04-01', 2, EARLIER);
    price('2026-05-01', 1, EARLIER, 'gog');
    price('2026-05-01', 18, NOW);
    price('2026-06-01', 2, EARLIER);

    expect(chart()).toEqual([
      ['2026-01-01', 7, 'earlier'],
      ['2026-02-01', 8, 'earlier'],
      ['2026-03-01', 20, 'current'],
      ['2026-05-01', 18, 'current'],
    ]);
  });

  it('takes a price without a link as a current one, also as the first', () => {
    price('2026-01-01', 9, EARLIER);
    price('2026-02-01', 20, null);
    price('2026-03-01', 3, EARLIER);
    price('2026-04-01', 18, NOW);

    expect(chart()).toEqual([
      ['2026-01-01', 9, 'earlier'],
      ['2026-02-01', 20, 'current'],
      ['2026-04-01', 18, 'current'],
    ]);
  });

  it('finds the first current day before the number of days is limited', () => {
    price('2026-01-01', 9, EARLIER);
    price('2026-02-01', 20, NOW);
    price('2026-03-01', 3, EARLIER);
    price('2026-04-01', 18, NOW);
    price('2026-05-01', 17, NOW);

    expect(chart(2)).toEqual([['2026-04-01', 18, 'current'], ['2026-05-01', 17, 'current']]);
    expect(chart(3)).toEqual([
      ['2026-02-01', 20, 'current'], ['2026-04-01', 18, 'current'], ['2026-05-01', 17, 'current'],
    ]);
  });

  it('returns none without a current price, whatever another game has', () => {
    const other = seedGame(db, { steamAppId: 2, title: 'Other made-up game', itadGameId: NOW });
    price('2026-03-01', 20, NOW, 'steam', other);
    price('2026-01-01', 9, EARLIER);

    expect(chart()).toEqual([]);
  });

  it('never returns a price with a link unmarked when the game has no link', () => {
    gameId = seedGame(db, { steamAppId: 3, title: 'Made-up game without a link', itadGameId: null });
    price('2026-01-01', 9, EARLIER);
    price('2026-02-01', 20, null);

    expect(chart()).toEqual([['2026-01-01', 9, 'earlier'], ['2026-02-01', 20, 'current']]);
  });
});
