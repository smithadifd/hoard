import { describe, it, expect, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import * as schema from './schema';
import { createTestDb, seedGame, seedUserGame } from './test-helpers';
import type { TestDb } from './test-helpers';

let testDb: TestDb;

vi.mock('./index', async () => {
  const actualSchema = await vi.importActual('./schema');
  return {
    getDb: () => testDb,
    schema: actualSchema,
  };
});

import { getPurchaseOutcomeInputs } from './queries';

beforeEach(() => {
  testDb = createTestDb();
});

describe('getPurchaseOutcomeInputs', () => {
  it('returns owned games with a price above zero, and counts owned games with no price', () => {
    const priced = seedGame(testDb, { title: 'Priced', steamAppId: 1 });
    seedUserGame(testDb, priced, {
      isOwned: true,
      pricePaid: 12.5,
      purchasedAt: '2025-11-28',
      playtimeMinutes: 95,
      enjoymentRating: 4,
    });
    const undated = seedGame(testDb, { title: 'Undated', steamAppId: 2 });
    seedUserGame(testDb, undated, { isOwned: true, pricePaid: 3, pricePaidAt: '2026-01-01T00:00:00.000Z' });

    // Excluded from the games, counted as no price
    const nullPrice = seedGame(testDb, { title: 'No price', steamAppId: 3 });
    seedUserGame(testDb, nullPrice, { isOwned: true, pricePaid: null });
    const zeroPrice = seedGame(testDb, { title: 'Zero price', steamAppId: 4 });
    seedUserGame(testDb, zeroPrice, { isOwned: true, pricePaid: 0 });

    // Excluded and not counted: not owned, or another user's
    const wishlisted = seedGame(testDb, { title: 'Wishlisted', steamAppId: 5 });
    seedUserGame(testDb, wishlisted, { isOwned: false, isWishlisted: true, pricePaid: 20 });
    const unownedNoPrice = seedGame(testDb, { title: 'Unowned no price', steamAppId: 6 });
    seedUserGame(testDb, unownedNoPrice, { isOwned: false });
    seedUserGame(testDb, priced, { userId: 'other', isOwned: true, pricePaid: 99 });
    seedUserGame(testDb, nullPrice, { userId: 'other', isOwned: true, pricePaid: null });

    const out = getPurchaseOutcomeInputs('default');

    expect(out.games).toEqual([
      { gameId: priced, title: 'Priced', pricePaid: 12.5, purchasedAt: '2025-11-28', playtimeMinutes: 95, enjoymentRating: 4 },
      // pricePaidAt (when the price was typed in) is never a purchase date
      { gameId: undated, title: 'Undated', pricePaid: 3, purchasedAt: null, playtimeMinutes: 0, enjoymentRating: null },
    ]);
    expect(out.unpricedOwnedCount).toBe(2);
  });

  it('reads a null playtime as 0 minutes', () => {
    const id = seedGame(testDb, { title: 'Never synced', steamAppId: 7 });
    seedUserGame(testDb, id, { isOwned: true, pricePaid: 8 });
    testDb.update(schema.userGames).set({ playtimeMinutes: null }).where(eq(schema.userGames.gameId, id)).run();

    expect(getPurchaseOutcomeInputs('default').games[0].playtimeMinutes).toBe(0);
  });

  it('is empty with a zero count for a user with nothing owned', () => {
    expect(getPurchaseOutcomeInputs('default')).toEqual({ games: [], unpricedOwnedCount: 0 });
  });
});
