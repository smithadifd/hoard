import { describe, it, expect, beforeEach, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import * as schema from './schema';
import { createTestDb, seedGame, seedUserGame, seedPriceSnapshot } from './test-helpers';
import type { TestDb } from './test-helpers';

let testDb: TestDb;

vi.mock('./index', async () => {
  const actualSchema = await vi.importActual('./schema');
  return {
    getDb: () => testDb,
    schema: actualSchema,
  };
});

import {
  updateUserGame,
  upsertUserGame,
  capturePurchaseDateSuggestions,
  getPendingPricePaidSuggestions,
  bulkConfirmPricePaidSuggestions,
  getEnrichedGameById,
  getDealOutcomeInputs,
} from './queries';

beforeEach(() => {
  testDb = createTestDb();
});

function row(gameId: number) {
  return testDb
    .select()
    .from(schema.userGames)
    .where(and(eq(schema.userGames.gameId, gameId), eq(schema.userGames.userId, 'default')))
    .get();
}

describe('purchase date — single-game confirm (updateUserGame)', () => {
  it('stores the date confirmed with a price and consumes the detected-date suggestion', () => {
    const gameId = seedGame(testDb, { title: 'Game', steamAppId: 1 });
    seedUserGame(testDb, gameId, { isOwned: true, pricePaidSuggested: 19.99, purchasedAtSuggested: '2026-12-01' });

    updateUserGame(gameId, { pricePaid: 19.99, purchasedAt: '2026-11-28' }, 'default');

    const r = row(gameId);
    expect(r?.purchasedAt).toBe('2026-11-28');
    expect(r?.purchasedAtSuggested).toBeNull();
    expect(r?.pricePaid).toBe(19.99);
  });

  it('stores null when the date is confirmed empty (unknown)', () => {
    const gameId = seedGame(testDb, { title: 'Game', steamAppId: 2 });
    seedUserGame(testDb, gameId, { isOwned: true, purchasedAtSuggested: '2026-12-01' });

    updateUserGame(gameId, { pricePaid: 5, purchasedAt: null }, 'default');

    const r = row(gameId);
    expect(r?.purchasedAt).toBeNull();
    expect(r?.purchasedAtSuggested).toBeNull();
  });

  it('a later price correction leaves a confirmed purchase date unchanged', () => {
    const gameId = seedGame(testDb, { title: 'Game', steamAppId: 3 });
    seedUserGame(testDb, gameId, { isOwned: true, pricePaid: 10, pricePaidAt: '2026-01-01T00:00:00.000Z', purchasedAt: '2015-03-02' });

    updateUserGame(gameId, { pricePaid: 12.5 }, 'default');
    expect(row(gameId)?.purchasedAt).toBe('2015-03-02');

    updateUserGame(gameId, { pricePaid: null }, 'default');
    expect(row(gameId)?.purchasedAt).toBe('2015-03-02');
  });

  it('a price write never stamps a purchase date on its own', () => {
    const gameId = seedGame(testDb, { title: 'Game', steamAppId: 4 });
    seedUserGame(testDb, gameId, { isOwned: true, purchasedAtSuggested: '2026-12-01' });

    updateUserGame(gameId, { pricePaid: 7 }, 'default');

    const r = row(gameId);
    expect(r?.purchasedAt).toBeNull();
    // The suggestion is still there to prefill a later confirm.
    expect(r?.purchasedAtSuggested).toBe('2026-12-01');
  });
});

describe('purchase date — detection (capturePurchaseDateSuggestions)', () => {
  it('records the detected date as a suggestion only, never as the purchase date', () => {
    const gameId = seedGame(testDb, { title: 'Game', steamAppId: 10 });
    seedUserGame(testDb, gameId, { isOwned: true });

    const n = capturePurchaseDateSuggestions([gameId], 'default', '2026-12-21');

    expect(n).toBe(1);
    const r = row(gameId);
    expect(r?.purchasedAtSuggested).toBe('2026-12-21');
    expect(r?.purchasedAt).toBeNull();
  });

  it('defaults the detected date to today as YYYY-MM-DD', () => {
    const gameId = seedGame(testDb, { title: 'Game', steamAppId: 11 });
    seedUserGame(testDb, gameId, { isOwned: true });

    capturePurchaseDateSuggestions([gameId], 'default');

    expect(row(gameId)?.purchasedAtSuggested).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it.each([
    { zone: 'America/New_York', offset: 240, day: 14, expected: '2026-06-14' },
    { zone: 'UTC', offset: 0, day: 15, expected: '2026-06-15' },
  ])('uses the server-local detection day in $zone', ({ zone, offset, day, expected }) => {
    const previousZone = process.env.TZ;
    try {
      process.env.TZ = zone;
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-15T01:30:00Z'));
      expect(new Date().getTimezoneOffset()).toBe(offset);
      expect(new Date().getDate()).toBe(day);
      const gameId = seedGame(testDb, { title: 'Lantern Orchard', steamAppId: 14 });
      seedUserGame(testDb, gameId, { isOwned: true });

      capturePurchaseDateSuggestions([gameId], 'default');

      expect(row(gameId)?.purchasedAtSuggested).toBe(expected);
      expect(row(gameId)?.purchasedAt).toBeNull();
    } finally {
      vi.useRealTimers();
      if (previousZone === undefined) delete process.env.TZ;
      else process.env.TZ = previousZone;
    }
  });

  it('a resync leaves a confirmed purchase date unchanged and adds no suggestion', () => {
    const gameId = seedGame(testDb, { title: 'Game', steamAppId: 12 });
    seedUserGame(testDb, gameId, { isOwned: true, pricePaid: 20, purchasedAt: '2015-03-02' });

    // Library resync: ownership/playtime upsert, then a purchase detection.
    upsertUserGame(gameId, { isOwned: true, playtimeMinutes: 600 }, 'default');
    const n = capturePurchaseDateSuggestions([gameId], 'default', '2026-12-21');

    expect(n).toBe(0);
    const r = row(gameId);
    expect(r?.purchasedAt).toBe('2015-03-02');
    expect(r?.purchasedAtSuggested).toBeNull();
  });

  it('scopes the suggestion to the given user', () => {
    const gameId = seedGame(testDb, { title: 'Game', steamAppId: 13 });
    seedUserGame(testDb, gameId, { isOwned: true, userId: 'other' });

    expect(capturePurchaseDateSuggestions([gameId], 'default', '2026-12-21')).toBe(0);
  });
});

describe('purchase date — bulk confirm (bulkConfirmPricePaidSuggestions)', () => {
  function pending(steamAppId: number, overrides: Partial<typeof schema.userGames.$inferInsert> = {}) {
    const gameId = seedGame(testDb, { steamAppId, title: `Game ${steamAppId}` });
    seedUserGame(testDb, gameId, {
      isOwned: true,
      pricePaidSuggested: 9.99,
      purchasedAtSuggested: '2026-12-01',
      ...overrides,
    });
    return gameId;
  }

  it('lists the detected date beside each pending price', () => {
    const gameId = pending(20);
    const [item] = getPendingPricePaidSuggestions('default');
    expect(item.gameId).toBe(gameId);
    expect(item.purchasedAtSuggested).toBe('2026-12-01');
  });

  it('returns a date already confirmed before the price arrived, so the confirm list can prefill it', () => {
    const gameId = pending(25, { purchasedAt: '2015-03-02', purchasedAtSuggested: null });
    const [item] = getPendingPricePaidSuggestions('default');
    expect(item.gameId).toBe(gameId);
    expect(item.purchasedAt).toBe('2015-03-02');
    expect(item.purchasedAtSuggested).toBeNull();
  });

  it('stores the date sent with the confirm', () => {
    const gameId = pending(21);
    bulkConfirmPricePaidSuggestions([{ gameId, purchasedAt: '2026-11-30' }], 'default');
    const r = row(gameId);
    expect(r?.purchasedAt).toBe('2026-11-30');
    expect(r?.purchasedAtSuggested).toBeNull();
  });

  it('stores null when the confirm sends an empty (unknown) date', () => {
    const gameId = pending(22);
    bulkConfirmPricePaidSuggestions([{ gameId, purchasedAt: null }], 'default');
    const r = row(gameId);
    expect(r?.purchasedAt).toBeNull();
    expect(r?.purchasedAtSuggested).toBeNull();
    expect(r?.pricePaid).toBe(9.99);
  });

  it('does not write the detected date when the confirm does not name a date', () => {
    const gameId = pending(23);
    bulkConfirmPricePaidSuggestions([{ gameId }], 'default');
    const r = row(gameId);
    expect(r?.pricePaid).toBe(9.99);
    expect(r?.purchasedAt).toBeNull();
    expect(r?.purchasedAtSuggested).toBe('2026-12-01');
  });

  it('leaves a confirmed date unchanged when the confirm does not name a date', () => {
    const gameId = pending(24, { purchasedAt: '2015-03-02', purchasedAtSuggested: null });
    bulkConfirmPricePaidSuggestions([{ gameId, value: 4.99 }], 'default');
    expect(row(gameId)?.purchasedAt).toBe('2015-03-02');
  });
});

describe('purchase date — readers', () => {
  it('exposes the confirmed and detected dates on the detail view', () => {
    const gameId = seedGame(testDb, { title: 'Game', steamAppId: 30 });
    seedUserGame(testDb, gameId, { isOwned: true, purchasedAt: '2015-03-02', purchasedAtSuggested: '2026-12-01' });
    const game = getEnrichedGameById(gameId, 'default');
    expect(game?.purchasedAt).toBe('2015-03-02');
    expect(game?.purchasedAtSuggested).toBe('2026-12-01');
  });

  it('Deal Outcomes keys the purchase-time snapshot on purchasedAt, not on when the price was typed in', () => {
    const gameId = seedGame(testDb, { title: 'Game', steamAppId: 31, hltbMain: 10 });
    // Bought in 2015; price typed in years later.
    seedUserGame(testDb, gameId, {
      isOwned: true,
      pricePaid: 4.99,
      pricePaidAt: '2026-11-04T12:00:00.000Z',
      purchasedAt: '2015-03-02',
    });
    seedPriceSnapshot(testDb, gameId, { store: 'gog', snapshotDate: '2015-03-01', discountPercent: 75, dealScore: 90 });
    seedPriceSnapshot(testDb, gameId, { store: 'steam', snapshotDate: '2026-11-01', discountPercent: 0, dealScore: 10 });

    const [r] = getDealOutcomeInputs('default');
    expect(r.store).toBe('gog');
    expect(r.discountPercent).toBe(75);
  });

  it('Deal Outcomes treats an unknown purchase date as unknown, never falling back to pricePaidAt', () => {
    const gameId = seedGame(testDb, { title: 'Game', steamAppId: 32, hltbMain: 10 });
    seedUserGame(testDb, gameId, {
      isOwned: true,
      pricePaid: 4.99,
      pricePaidAt: '2026-11-04T12:00:00.000Z',
      purchasedAt: null,
    });
    seedPriceSnapshot(testDb, gameId, { store: 'steam', snapshotDate: '2026-11-01', discountPercent: 50, dealScore: 70 });

    const [r] = getDealOutcomeInputs('default');
    expect(r.store).toBeNull();
    expect(r.discountPercent).toBeNull();
    expect(r.dealScore).toBeNull();
  });
});
