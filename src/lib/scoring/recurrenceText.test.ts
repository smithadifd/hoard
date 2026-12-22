import { describe, expect, it } from 'vitest';
import type { PriceRecurrence, PriceRecurrenceKind } from './priceRecurrence';
import {
  formatMonthYear,
  formatRecurrenceLine,
  lowDigestDetail,
  lowDigestGroup,
  lowDigestHeading,
  ordinal,
  orderLowDigest,
  recurrenceLineText,
} from './recurrenceText';

function rec(kind: PriceRecurrenceKind, extra: Partial<PriceRecurrence> = {}): PriceRecurrence {
  return { kind, priorEpisodes: 0, lastSeen: null, previousLow: null, trackingSince: '2025-03-14', ...extra };
}

describe('formatMonthYear', () => {
  it('names the month and the year of a calendar day', () => {
    expect(formatMonthYear('2025-11-20')).toBe('Nov 2025');
    expect(formatMonthYear('2024-01-01')).toBe('Jan 2024');
    expect(formatMonthYear('2023-12-31')).toBe('Dec 2023');
  });

  it('returns null for anything that is not a day', () => {
    expect(formatMonthYear('never')).toBeNull();
    expect(formatMonthYear('2025-13-01')).toBeNull();
  });
});

describe('ordinal', () => {
  it('suffixes every count correctly', () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111, 112].map(ordinal)).toEqual([
      '1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd', '101st', '111th', '112th',
    ]);
  });
});

describe('formatRecurrenceLine', () => {
  it('words each kind as the owner settled it', () => {
    expect(recurrenceLineText(formatRecurrenceLine(rec('new', { previousLow: 7 }), true))).toBe('New low · was $7.00');
    expect(
      recurrenceLineText(formatRecurrenceLine(rec('repeat', { priorEpisodes: 3, lastSeen: '2025-11-02' }), true)),
    ).toBe('Back at its low · 4th time near this price, last in Nov 2025');
    expect(recurrenceLineText(formatRecurrenceLine(rec('first-recorded'), true))).toBe('First recorded price');
    expect(recurrenceLineText(formatRecurrenceLine(rec('regular-reduced'), true))).toBe('Regular price reduced');
    expect(recurrenceLineText(formatRecurrenceLine(rec('unknown'), true))).toBe('Lowest seen · tracking since Mar 2025');
    expect(formatRecurrenceLine(rec('none'), true)).toBeNull();
    expect(formatRecurrenceLine(undefined, true)).toBeNull();
  });

  it('a repeat with no last day still counts the times', () => {
    expect(recurrenceLineText(formatRecurrenceLine(rec('repeat', { priorEpisodes: 1 }), true))).toBe(
      'Back at its low · 2nd time near this price',
    );
  });

  it('unknown with no tracking day is "Lowest seen" alone', () => {
    expect(recurrenceLineText(formatRecurrenceLine(rec('unknown', { trackingSince: null }), true))).toBe('Lowest seen');
  });
});

describe('the daily digest', () => {
  it('is headed "Today\'s low prices (N games)"', () => {
    expect(lowDigestHeading(1)).toBe("Today's low prices (1 game)");
    expect(lowDigestHeading(4)).toBe("Today's low prices (4 games)");
  });

  it('groups new, repeat, and everything not judgeable as too-short', () => {
    expect(lowDigestGroup(rec('new'))).toBe('new');
    expect(lowDigestGroup(rec('repeat'))).toBe('repeat');
    expect(lowDigestGroup(rec('unknown'))).toBe('too-short');
    expect(lowDigestGroup(rec('first-recorded'))).toBe('too-short');
    expect(lowDigestGroup(undefined)).toBe('too-short');
    expect(lowDigestGroup(rec('none'))).toBeNull();
    expect(lowDigestGroup(rec('regular-reduced'))).toBeNull();
  });

  it('gives each group its line', () => {
    expect(lowDigestDetail('new', rec('new', { previousLow: 4.54 }))).toBe('New low · was $4.54');
    expect(lowDigestDetail('repeat', rec('repeat', { priorEpisodes: 1, lastSeen: '2025-11-20' }))).toBe(
      '2nd time near this price, last in Nov 2025',
    );
    expect(lowDigestDetail('too-short', rec('unknown', { trackingSince: '2026-02-06' }))).toBe('tracking since Feb 2026');
    expect(lowDigestDetail('too-short', rec('first-recorded'))).toBe('First recorded price · tracking since Mar 2025');
    expect(lowDigestDetail('too-short', null, '2026-02-06')).toBe('tracking since Feb 2026');
    expect(lowDigestDetail('too-short', null, null)).toBe('history too short to judge');
  });

  it('orders new lows, then repeats, then too-short history, keeping order within a group', () => {
    const items = [
      { id: 1, group: 'too-short' as const },
      { id: 2, group: 'repeat' as const },
      { id: 3, group: 'new' as const },
      { id: 4, group: 'repeat' as const },
      { id: 5 },
      { id: 6, group: 'new' as const },
    ];
    expect(orderLowDigest(items).map((i) => i.id)).toEqual([3, 6, 2, 4, 1, 5]);
  });
});
