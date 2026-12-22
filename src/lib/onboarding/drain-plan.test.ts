import { describe, expect, it } from 'vitest';
import {
  DRAIN_STAGE_BUDGETS,
  describeDrainStages,
  estimateDrain,
  planDrainStages,
} from './drain-plan';

describe('planDrainStages', () => {
  it('puts Steam reviewer hours first in Full and Lite, ahead of any IsThereAnyDeal stage', () => {
    expect(planDrainStages('full', { itadAvailable: true })).toEqual(['steam-playtime', 'price-history', 'metadata', 'reviews']);
    expect(planDrainStages('lite', { itadAvailable: true })).toEqual(['steam-playtime', 'price-history', 'metadata']);
  });

  it('leaves the price stage out without an IsThereAnyDeal key and keeps every Steam stage', () => {
    expect(planDrainStages('full', { itadAvailable: false })).toEqual(['steam-playtime', 'metadata', 'reviews']);
    expect(planDrainStages('lite', { itadAvailable: false })).toEqual(['steam-playtime', 'metadata']);
  });

  it('plans nothing for Cron only, with or without a key', () => {
    expect(planDrainStages('cron-only', { itadAvailable: true })).toEqual([]);
    expect(planDrainStages('cron-only', { itadAvailable: false })).toEqual([]);
  });

  it('bounds the Steam reviewer-hours stage', () => {
    expect(DRAIN_STAGE_BUDGETS['steam-playtime']).toBe(500);
  });
});

describe('estimateDrain', () => {
  it('counts the bounded Steam reviewer-hours stage and drops price cost without a key', () => {
    // 1000 games: playtime capped at 500 games (3s, 2 calls each), metadata at 750 (3s, 2 calls).
    expect(estimateDrain('lite', 1000, { itadAvailable: false })).toEqual({ seconds: 500 * 3 + 750 * 3, calls: 500 * 2 + 750 * 2 });
    // With a key, the price stage adds 1s and 1 call per game.
    expect(estimateDrain('lite', 1000, { itadAvailable: true })).toEqual({ seconds: 500 * 3 + 1000 + 750 * 3, calls: 500 * 2 + 1000 + 750 * 2 });
    expect(estimateDrain('cron-only', 1000, { itadAvailable: true })).toEqual({ seconds: 0, calls: 0 });
  });
});

describe('describeDrainStages', () => {
  it('names only the stages that ran', () => {
    expect(describeDrainStages(['steam-playtime', 'metadata'])).toBe('Steam reviewer hours and metadata');
    expect(describeDrainStages(['steam-playtime', 'price-history', 'metadata', 'reviews']))
      .toBe('Steam reviewer hours, price history, metadata and review scores');
  });
});
