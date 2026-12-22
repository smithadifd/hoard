import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createTestDb, seedGame, seedPriceSnapshot, seedSetting, seedUserGame } from '@/lib/db/test-helpers';
import type { TestDb } from '@/lib/db/test-helpers';
import { calculateDealScore } from '@/lib/scoring/engine';
import { DEFAULT_THRESHOLDS, DEFAULT_WEIGHTS } from '@/lib/scoring/types';

// The real route on the real query layer; only the database handle and the
// signed-in user are replaced.
let testDb: TestDb;
vi.mock('@/lib/db/index', async () => ({
  getDb: () => testDb,
  schema: await vi.importActual('@/lib/db/schema'),
}));
vi.mock('@/lib/auth-helpers', () => ({
  requireUserIdFromRequest: vi.fn().mockResolvedValue('default'),
}));

import { getLatestPriceSnapshots, getScoringConfig, recomputeLatestSnapshotDealScore } from '@/lib/db/queries';
import { PUT } from './route';

const NEW_WEIGHTS = { priceWeight: 0.05, reviewWeight: 0.85, valueWeight: 0.05, interestWeight: 0.05 };
const NEW_THRESHOLDS = {
  maxDollarsPerHour: { overwhelminglyPositive: 0.25, veryPositive: 0.25, positive: 0.25, mixed: 0.25, negative: 0.25 },
};

function scoreWith(weights = DEFAULT_WEIGHTS, thresholds = DEFAULT_THRESHOLDS): number {
  return calculateDealScore({
    currentPrice: 5, regularPrice: 10, historicalLow: 5, reviewPercent: 60, hltbMainHours: 5, personalInterest: 3,
  }, weights, thresholds).overall;
}

async function save(settings: Record<string, string>): Promise<void> {
  const res = await PUT(new NextRequest('http://localhost:3000/api/settings', {
    method: 'PUT',
    body: JSON.stringify({ settings }),
  }));
  expect(res.status).toBe(200);
}

describe('PUT /api/settings and stored deal scores', () => {
  let now = Date.now();
  let gameId: number;
  const storedScore = () => getLatestPriceSnapshots([gameId]).get(gameId)?.dealScore;

  beforeEach(() => {
    // The configuration is cached for 60 seconds. Start each test past the
    // previous copy, then hold the clock still so it cannot expire mid-test.
    now += 61_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    testDb = createTestDb();
    gameId = seedGame(testDb, { steamAppId: 920, title: 'Cached', reviewScore: 60, hltbMain: 5 });
    seedUserGame(testDb, gameId, { isWishlisted: true, personalInterest: 3 });
    seedPriceSnapshot(testDb, gameId, {
      priceCurrent: 5, priceRegular: 10, historicalLowPrice: 5, isHistoricalLow: true, dealScore: 1,
    });
    // Reads the configuration, so the cache holds the defaults from here on.
    recomputeLatestSnapshotDealScore(gameId);
    expect(storedScore()).toBe(scoreWith());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rescores on newly saved weights while the old configuration is still cached', async () => {
    const expected = scoreWith(NEW_WEIGHTS);
    expect(expected).not.toBe(scoreWith());

    await save({ scoring_weights: JSON.stringify(NEW_WEIGHTS) });

    expect(storedScore()).toBe(expected);
  });

  it('rescores on newly saved thresholds while the old configuration is still cached', async () => {
    const expected = scoreWith(DEFAULT_WEIGHTS, NEW_THRESHOLDS);
    expect(expected).not.toBe(scoreWith());

    await save({ scoring_thresholds: JSON.stringify(NEW_THRESHOLDS) });

    expect(storedScore()).toBe(expected);
  });

  it('leaves stored scores alone when an unrelated setting is saved', async () => {
    seedPriceSnapshot(testDb, gameId, {
      priceCurrent: 5, priceRegular: 10, historicalLowPrice: 5, dealScore: 1, snapshotDate: '2999-01-01',
    });

    await save({ alert_throttle_hours: '24' });

    expect(storedScore()).toBe(1);
  });

  it('keeps the cached configuration when an unrelated setting is saved', async () => {
    // Written behind the cache: only a fresh read would see it.
    seedSetting(testDb, 'scoring_weights', JSON.stringify(NEW_WEIGHTS));

    await save({ alert_throttle_hours: '24' });

    expect(getScoringConfig().weights).toEqual(DEFAULT_WEIGHTS);
  });
});
