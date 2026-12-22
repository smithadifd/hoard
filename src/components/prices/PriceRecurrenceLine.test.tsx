// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { PriceRecurrence, PriceRecurrenceKind } from '@/lib/scoring/priceRecurrence';
import { PriceRecurrenceLine } from './PriceRecurrenceLine';

afterEach(() => cleanup());

function rec(kind: PriceRecurrenceKind, extra: Partial<PriceRecurrence> = {}): PriceRecurrence {
  return { kind, priorEpisodes: 0, lastSeen: null, previousLow: null, trackingSince: '2024-07-02', ...extra };
}

function text(recurrence: PriceRecurrence | undefined, atLow = true): string | null {
  const { container } = render(<PriceRecurrenceLine recurrence={recurrence} atLow={atLow} />);
  const out = container.querySelector('p')?.textContent ?? null;
  cleanup();
  return out;
}

describe('PriceRecurrenceLine (card and detail pricing block)', () => {
  it('renders the owner-settled wording for each kind', () => {
    expect(text(rec('new', { previousLow: 19.99 }))).toBe('New low · was $19.99');
    expect(text(rec('repeat', { priorEpisodes: 0, lastSeen: '2025-01-05', previousLow: 5 }))).toBe(
      'Back at its low · 1st time near this price, last in Jan 2025',
    );
    expect(text(rec('repeat', { priorEpisodes: 1, lastSeen: '2023-12-31', previousLow: 5 }))).toBe(
      'Back at its low · 2nd time near this price, last in Dec 2023',
    );
    expect(text(rec('first-recorded'))).toBe('First recorded price');
    expect(text(rec('regular-reduced'))).toBe('Regular price reduced');
    expect(text(rec('unknown'))).toBe('Lowest seen · tracking since Jul 2024');
    expect(text(rec('none'))).toBeNull();
    expect(text(undefined)).toBeNull();
  });

  it('unknown and first-recorded never read "New low"', () => {
    expect(text(rec('unknown'))).not.toContain('New low');
    expect(text(rec('first-recorded'))).not.toContain('New low');
  });

  it('the repeat and unknown wordings need the low; new does not', () => {
    expect(text(rec('repeat', { priorEpisodes: 1, lastSeen: '2025-01-05' }), false)).toBeNull();
    expect(text(rec('unknown'), false)).toBeNull();
    expect(text(rec('new', { previousLow: 3 }), false)).toBe('New low · was $3.00');
  });

  it('tags the line with its kind', () => {
    const { container } = render(<PriceRecurrenceLine recurrence={rec('new', { previousLow: 2 })} atLow />);
    expect(container.querySelector('[data-recurrence-kind="new"]')).not.toBeNull();
  });
});
