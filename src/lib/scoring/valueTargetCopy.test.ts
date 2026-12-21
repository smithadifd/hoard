import { describe, expect, it } from 'vitest';
import { formatTargetHours, formatValueTargetCondition, type ValueTargetCopyInput } from './valueTargetCopy';

function note(overrides: Partial<ValueTargetCopyInput> = {}): string | null {
  return formatValueTargetCondition({
    state: 'hours',
    hours: 8,
    hourlyRate: 3,
    estimateSource: null,
    estimateHours: null,
    estimateManual: false,
    ...overrides,
  });
}

describe('formatValueTargetCondition', () => {
  it('shows 8 hours as a condition on the buyer when there is no duration estimate', () => {
    expect(note()).toBe(
      'Meets your $3.00/hr target if you play 8 hours — a condition on your play, not a length estimate.',
    );
  });

  it('rounds a fractional quotient to one decimal and keeps a half hour', () => {
    expect(formatTargetHours(10 / 3)).toBe('3.3 hours');
    expect(formatTargetHours(2.5)).toBe('2.5 hours');
    expect(formatTargetHours(1)).toBe('1 hour');
    expect(note({ hours: 10 / 3, hourlyRate: 3 })).toContain('3.3 hours');
    expect(note({ hours: 1, hourlyRate: 3 })).toContain('1 hour');
  });

  it('formats a custom hourly target to cents', () => {
    expect(note({ hours: 6, hourlyRate: 1.5 })).toContain('Meets your $1.50/hr target if you play 6 hours');
  });

  it('names a HowLongToBeat estimate by source and does not treat it as the target', () => {
    expect(note({ estimateSource: 'hltb', estimateHours: 12 })).toBe(
      'Meets your $3.00/hr target if you play 8 hours — not the HowLongToBeat estimate (12 hours main).',
    );
    expect(note({ estimateSource: 'hltb', estimateHours: 12, estimateManual: true })).toContain(
      'manually entered estimate (12 hours main)',
    );
  });

  it('names a Steam reviewer median by source', () => {
    expect(note({ estimateSource: 'steam_reviews', estimateHours: 10 })).toBe(
      'Meets your $3.00/hr target if you play 8 hours — not the Steam reviewer median (10 hours).',
    );
  });

  it('keeps free, missing price, and an invalid target as separate sentences', () => {
    expect(note({ state: 'free', hours: null, hourlyRate: null })).toBe('Free — no hourly target applies');
    expect(note({ state: 'missing-price', hours: null, hourlyRate: null })).toBeNull();
    expect(note({ state: 'invalid-price', hours: null, hourlyRate: null })).toBeNull();
    expect(note({ state: 'invalid-target', hours: null, hourlyRate: null })).toBe(
      'No hourly target — cannot say what play would meet it',
    );
    expect(note({ state: undefined })).toBeNull();
  });

  it('does not phrase the target as a prediction or as time already played', () => {
    const text = note() ?? '';
    expect(text).not.toMatch(/you'll play|you will play|predicted|played/i);
    expect(text.startsWith('Estimated')).toBe(false);
  });
});
