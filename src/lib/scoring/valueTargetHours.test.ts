import { describe, expect, it } from 'vitest';
import { calculateDealScore } from './engine';
import { DEFAULT_THRESHOLDS, DEFAULT_WEIGHTS, type ScoringThresholds } from './types';
import { calculateValueReceived } from './valueReceived';
import { hoursToMeetValueTarget } from './valueTargetHours';

const AT_THREE: ScoringThresholds = {
  maxDollarsPerHour: {
    overwhelminglyPositive: 3,
    veryPositive: 3,
    positive: 3,
    mixed: 3,
    negative: 3,
  },
};

function offer(overrides: Partial<Parameters<typeof hoursToMeetValueTarget>[0]> = {}) {
  return hoursToMeetValueTarget({
    currentPrice: 24,
    reviewPercent: 90,
    thresholds: DEFAULT_THRESHOLDS,
    ...overrides,
  });
}

describe('hoursToMeetValueTarget', () => {
  it('divides a $24 offer by a $3 hourly target into 8 hours', () => {
    const result = offer({ thresholds: AT_THREE });
    expect(result.state).toBe('hours');
    expect(result.hours).toBe(8);
    expect(result.hourlyTarget).toBe(3);
  });

  it('uses the default very-positive rung ($3) for an 80–94% review', () => {
    const result = offer({ reviewPercent: 80 });
    expect(result.hours).toBe(8);
    expect(result.hourlyTarget).toBe(3);
  });

  it('uses a custom threshold instead of the default ladder', () => {
    const custom: ScoringThresholds = {
      maxDollarsPerHour: {
        ...DEFAULT_THRESHOLDS.maxDollarsPerHour,
        veryPositive: 6,
        mixed: 1.5,
      },
    };
    expect(offer({ reviewPercent: 90, thresholds: custom }).hours).toBe(4);
    expect(offer({ currentPrice: 9, reviewPercent: 50, thresholds: custom }).hours).toBe(6);
  });

  it('keeps a fractional quotient exact; display rounding is separate', () => {
    const result = offer({ currentPrice: 10, reviewPercent: 90 });
    expect(result.hours).toBe(10 / 3);
    expect(result.hourlyTarget).toBe(3);
  });

  it('grades unknown reviews at the positive rung, not as a missing target', () => {
    const unknown = offer({ reviewPercent: null });
    expect(unknown.state).toBe('hours');
    expect(unknown.hourlyTarget).toBe(DEFAULT_THRESHOLDS.maxDollarsPerHour.positive);
    expect(unknown.hours).toBe(24 / 2);
    expect(offer({ reviewPercent: undefined }).hours).toBe(12);
    expect(offer({ reviewPercent: Number.NaN }).hours).toBe(12);
  });

  it('treats a missing price as its own state and does not invent hours', () => {
    expect(offer({ currentPrice: null })).toEqual({
      state: 'missing-price',
      hours: null,
      hourlyTarget: null,
    });
    expect(offer({ currentPrice: undefined })).toEqual({
      state: 'missing-price',
      hours: null,
      hourlyTarget: null,
    });
  });

  it('treats a free offer as its own state and does not divide', () => {
    expect(offer({ currentPrice: 0 })).toEqual({
      state: 'free',
      hours: null,
      hourlyTarget: null,
    });
  });

  it('refuses a non-positive target instead of dividing by zero or a negative rate', () => {
    const zeroed: ScoringThresholds = {
      maxDollarsPerHour: {
        overwhelminglyPositive: 0,
        veryPositive: 0,
        positive: 0,
        mixed: 0,
        negative: 0,
      },
    };
    const negative: ScoringThresholds = {
      maxDollarsPerHour: {
        overwhelminglyPositive: -3,
        veryPositive: -3,
        positive: -3,
        mixed: -3,
        negative: -3,
      },
    };
    expect(offer({ thresholds: zeroed })).toEqual({
      state: 'invalid-target',
      hours: null,
      hourlyTarget: null,
    });
    expect(offer({ thresholds: negative }).state).toBe('invalid-target');
    expect(offer({ thresholds: negative }).hours).toBeNull();
    expect(offer({ thresholds: {} as ScoringThresholds }).state).toBe('invalid-target');
  });

  it('refuses a negative or non-finite price instead of calling it free or missing', () => {
    expect(offer({ currentPrice: -5 }).state).toBe('invalid-price');
    expect(offer({ currentPrice: Number.NaN }).state).toBe('invalid-price');
    expect(offer({ currentPrice: Number.POSITIVE_INFINITY }).state).toBe('invalid-price');
    expect(offer({ currentPrice: -5 }).hours).toBeNull();
  });

  it('does not change the deal score, which stays neutral without a duration estimate', () => {
    const input = {
      currentPrice: 24,
      regularPrice: 24,
      historicalLow: 24,
      reviewPercent: 90,
      hltbMainHours: null as number | null,
      personalInterest: 3,
    };
    const before = calculateDealScore(input, DEFAULT_WEIGHTS, DEFAULT_THRESHOLDS);
    const target = offer();
    const after = calculateDealScore(input, DEFAULT_WEIGHTS, DEFAULT_THRESHOLDS);
    expect(target.hours).toBe(8);
    expect(after).toEqual(before);
    expect(after.valueScore).toBe(50);
    expect(after.dollarsPerHour).toBeNull();
    const ifTargetWereTheEstimate = calculateDealScore(
      { ...input, hltbMainHours: target.hours },
      DEFAULT_WEIGHTS,
      DEFAULT_THRESHOLDS,
    );
    expect(ifTargetWereTheEstimate.valueScore).not.toBe(after.valueScore);
    expect(ifTargetWereTheEstimate.overall).not.toBe(after.overall);
  });

  it('does not change realized break-even, which still divides price paid', () => {
    const realized = calculateValueReceived(
      {
        playtimeMinutes: 0,
        hltbMainHours: null,
        reviewPercent: 90,
        pricePaid: 12,
      },
      DEFAULT_THRESHOLDS,
    );
    const purchase = offer({ currentPrice: 24, reviewPercent: 90 });
    expect(realized.hoursToBreakEven).toBe(4);
    expect(realized.tier).toBe('unrealized');
    expect(realized.lens).toBe('time');
    expect(purchase.hours).toBe(8);
  });
});
