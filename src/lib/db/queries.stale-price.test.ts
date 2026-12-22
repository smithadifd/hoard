import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createTestDb, seedGame, seedUserGame, seedPriceSnapshot, seedPriceAlert } from './test-helpers';
import type { TestDb } from './test-helpers';
import { isStalePrice } from './price-age';

// The real query module over an in-memory SQLite, with getDb() swapped for the
// test database (same adapter as the other query tests).
let testDb: TestDb;

vi.mock('./index', async () => {
  const actualSchema = await vi.importActual('./schema');
  return {
    getDb: () => testDb,
    schema: actualSchema,
  };
});

import {
  getActivePriceAlerts,
  getAutoAlertCandidates,
  getAllPriceAlertsWithGames,
  getEnrichedGameById,
  getEnrichedGames,
} from './queries';
import { evaluateExplicitAlerts, evaluateAutoAlertCandidates } from '@/lib/sync/alerts';

const NOW = new Date('2026-12-21T12:00:00.000Z');
const hoursBefore = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

beforeEach(() => {
  testDb = createTestDb();
});

afterEach(() => {
  vi.useRealTimers();
});

interface PriceAge {
  snapshotDate: string;
  observedAt?: string | null;
}

/** A released, wishlisted game whose only price is a 50%-off all-time low. */
function seedDeal(steamAppId: number, title: string, age: PriceAge, explicit: boolean): number {
  const gameId = seedGame(testDb, { steamAppId, title, isReleased: true });
  seedUserGame(testDb, gameId, { isWishlisted: true, isWatchlisted: explicit });
  seedPriceSnapshot(testDb, gameId, {
    store: 'steam',
    snapshotDate: age.snapshotDate,
    observedAt: age.observedAt ?? undefined,
    priceCurrent: 10,
    priceRegular: 20,
    discountPercent: 50,
    isHistoricalLow: true,
    historicalLowPrice: 10,
    dealScore: 80,
  });
  if (explicit) {
    seedPriceAlert(testDb, gameId, { notifyOnThreshold: false, notifyOnAllTimeLow: true, targetPrice: null });
  }
  return gameId;
}

const FRESH: PriceAge = { snapshotDate: '2026-12-21', observedAt: hoursBefore(10) };
const STALE: PriceAge = { snapshotDate: '2026-12-21', observedAt: hoursBefore(40) };

describe('explicit alerts skip a stale latest price', () => {
  it('leaves out a 40-hour-old price and keeps a 10-hour-old one', () => {
    const fresh = seedDeal(1, 'Fresh', FRESH, true);
    seedDeal(2, 'Stale', STALE, true);
    expect(getActivePriceAlerts('default', NOW).map((a) => a.gameId)).toEqual([fresh]);
  });

  it('measures from snapshot_date when observed_at is not set', () => {
    // 2026-12-20 ends 12 hours before NOW; 2026-12-19 ends 36 hours before
    // (still current); 2026-12-18 ends 60 hours before.
    const today = seedDeal(1, 'Yesterday', { snapshotDate: '2026-12-20' }, true);
    const edge = seedDeal(2, 'Edge', { snapshotDate: '2026-12-19' }, true);
    seedDeal(3, 'Old', { snapshotDate: '2026-12-18' }, true);
    expect(getActivePriceAlerts('default', NOW).map((a) => a.gameId).sort()).toEqual([today, edge].sort());
  });

  it('uses observed_at over snapshot_date when both are set', () => {
    // An old snapshot_date with a recent observation is current.
    const recent = seedDeal(1, 'Recent', { snapshotDate: '2026-12-01', observedAt: hoursBefore(10) }, true);
    expect(getActivePriceAlerts('default', NOW).map((a) => a.gameId)).toEqual([recent]);
  });

  it('leaves out a price whose age cannot be computed', () => {
    seedDeal(1, 'Bad stamp', { snapshotDate: '2026-12-21', observedAt: 'not a time' }, true);
    seedDeal(2, 'Bad date', { snapshotDate: 'unknown' }, true);
    expect(getActivePriceAlerts('default', NOW)).toEqual([]);
  });

  it('leaves the stale game out of the still-at-low digest', () => {
    const fresh = seedDeal(1, 'Fresh', FRESH, true);
    seedDeal(2, 'Stale', STALE, true);
    const result = evaluateExplicitAlerts(getActivePriceAlerts('default', NOW), 1, NOW, 24, true);
    const digest = result.notifications.filter((n) => n.type === 'digest');
    expect(digest.map((n) => n.gameId)).toEqual([fresh]);
  });
});

describe('auto alerts skip a stale latest price', () => {
  it('leaves out a 40-hour-old price and keeps a 10-hour-old one', () => {
    const fresh = seedDeal(1, 'Fresh', FRESH, false);
    seedDeal(2, 'Stale', STALE, false);
    expect(getAutoAlertCandidates('default', 50, NOW).map((c) => c.gameId)).toEqual([fresh]);
  });

  it('measures from snapshot_date when observed_at is not set', () => {
    const recent = seedDeal(1, 'Yesterday', { snapshotDate: '2026-12-20' }, false);
    seedDeal(2, 'Old', { snapshotDate: '2026-12-18' }, false);
    expect(getAutoAlertCandidates('default', 50, NOW).map((c) => c.gameId)).toEqual([recent]);
  });

  it('leaves out a price whose age cannot be computed', () => {
    seedDeal(1, 'Bad stamp', { snapshotDate: '2026-12-21', observedAt: 'not a time' }, false);
    expect(getAutoAlertCandidates('default', 50, NOW)).toEqual([]);
  });

  it('leaves the stale game out of the still-at-low digest', () => {
    const fresh = seedDeal(1, 'Fresh', FRESH, false);
    seedDeal(2, 'Stale', STALE, false);
    const result = evaluateAutoAlertCandidates(getAutoAlertCandidates('default', 50, NOW), 1, NOW, 24, true, 'default');
    const digest = result.notifications.filter((n) => n.type === 'digest');
    expect(digest.map((n) => n.gameId)).toEqual([fresh]);
  });
});

describe('the SQL filter and isStalePrice agree', () => {
  const cases: Array<[string, PriceAge]> = [
    ['observed 10h', { snapshotDate: '2026-12-21', observedAt: hoursBefore(10) }],
    ['observed exactly 36h', { snapshotDate: '2026-12-21', observedAt: hoursBefore(36) }],
    ['observed 36h and a minute', { snapshotDate: '2026-12-21', observedAt: hoursBefore(36 + 1 / 60) }],
    ['observed 40h', { snapshotDate: '2026-12-21', observedAt: hoursBefore(40) }],
    ['zone-less observed 16h', { snapshotDate: '2026-12-21', observedAt: '2026-12-20 20:00:00' }],
    ['zone-less observed 40h', { snapshotDate: '2026-12-21', observedAt: '2026-12-19 20:00:00' }],
    ['date only, ends 12h ago', { snapshotDate: '2026-12-20' }],
    ['date only, ends exactly 36h ago', { snapshotDate: '2026-12-19' }],
    ['date only, ends 60h ago', { snapshotDate: '2026-12-18' }],
    ['date only, today', { snapshotDate: '2026-12-21' }],
    ['unparseable observed_at', { snapshotDate: '2026-12-21', observedAt: 'garbage' }],
    ['unparseable snapshot_date', { snapshotDate: 'garbage' }],
  ];

  it('includes exactly the rows the pure helper calls current', () => {
    const expected: number[] = [];
    cases.forEach(([title, age], i) => {
      const id = seedDeal(100 + i, title, age, true);
      if (!isStalePrice(age, NOW)) expected.push(id);
    });
    const included = getActivePriceAlerts('default', NOW).map((a) => a.gameId).sort((a, b) => a - b);
    expect(included).toEqual(expected.sort((a, b) => a - b));
    // The table has both outcomes, so agreement is not vacuous.
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.length).toBeLessThan(cases.length);
  });
});

describe('displayed prices carry the stale flag and age', () => {
  it('the detail data marks a 40-hour-old price stale with its age', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const stale = seedDeal(1, 'Stale', STALE, false);
    const game = getEnrichedGameById(stale, 'default');
    expect(game?.priceIsStale).toBe(true);
    expect(game?.priceAgeHours).toBeCloseTo(40);
  });

  it('the detail data marks a 10-hour-old price current', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const fresh = seedDeal(1, 'Fresh', FRESH, false);
    const game = getEnrichedGameById(fresh, 'default');
    expect(game?.priceIsStale).toBe(false);
    expect(game?.priceAgeHours).toBeCloseTo(10);
  });

  it('the detail data marks a price with no computable age stale, with no age', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const bad = seedDeal(1, 'Bad stamp', { snapshotDate: '2026-12-21', observedAt: 'garbage' }, false);
    const game = getEnrichedGameById(bad, 'default');
    expect(game?.priceIsStale).toBe(true);
    expect(game?.priceAgeHours).toBeUndefined();
  });

  it('the card list data carries the same flag', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const fresh = seedDeal(1, 'Fresh', FRESH, false);
    const stale = seedDeal(2, 'Stale', { snapshotDate: '2026-12-15' }, false);
    const { games } = getEnrichedGames({ view: 'wishlist' }, 1, 24, 'default');
    const byId = new Map(games.map((g) => [g.id, g]));
    expect(byId.get(fresh)?.priceIsStale).toBe(false);
    expect(byId.get(stale)?.priceIsStale).toBe(true);
    // 2026-12-15 ends 2026-12-16T00:00Z, 5.5 days before NOW.
    expect(byId.get(stale)?.priceAgeHours).toBe(132);
  });

  it('the watchlist data carries the flag and age, and no flag without a price', () => {
    const fresh = seedDeal(1, 'Fresh', FRESH, true);
    const stale = seedDeal(2, 'Stale', STALE, true);
    const unpricedGame = seedGame(testDb, { steamAppId: 3, title: 'Unpriced', isReleased: true });
    seedUserGame(testDb, unpricedGame, { isWishlisted: true, isWatchlisted: true });
    seedPriceAlert(testDb, unpricedGame, { notifyOnThreshold: false, notifyOnAllTimeLow: true });

    const byId = new Map(getAllPriceAlertsWithGames('default', NOW).map((a) => [a.gameId, a]));
    expect(byId.get(fresh)).toMatchObject({ priceIsStale: false });
    expect(byId.get(fresh)?.priceAgeHours).toBeCloseTo(10);
    expect(byId.get(stale)).toMatchObject({ priceIsStale: true });
    expect(byId.get(stale)?.priceAgeHours).toBeCloseTo(40);
    expect(byId.get(unpricedGame)).toMatchObject({ currentPrice: null, priceIsStale: false, priceAgeHours: null });
  });
});
