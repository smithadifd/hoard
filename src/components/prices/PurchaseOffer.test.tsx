// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { EnrichedGame } from '@/types';
import type { PriceRecurrence, PriceRecurrenceKind } from '@/lib/scoring/priceRecurrence';
import { HoursBar, PurchaseOffer, SaleBadge } from './PurchaseOffer';
import { purchaseDisplay } from './purchaseDisplay';

const rec = (kind: PriceRecurrenceKind, values: Partial<PriceRecurrence> = {}): PriceRecurrence => ({
  kind, trackingSince: '2026-12-01', priorEpisodes: 2, previousLow: 26, lastSeen: '2026-11-12', ...values,
});
function draw(detail: boolean, overrides: Omit<Partial<EnrichedGame>, 'priceRecurrence'> & { priceRecurrence?: PriceRecurrence | null } = {}) {
  const offer = purchaseDisplay({ currentPrice: 24, historicalLow: 20, regularPrice: 24, bestStore: 'Steam',
    priceRecurrence: rec('none'), hltbMain: 20, steamPlaytimeMedian: 32, steamPlaytimeSampleSize: 200,
    playtimeSource: 'auto', valueTargetState: 'hours', valueTargetHours: 8, valueTargetHourlyRate: 3, ...overrides } as EnrichedGame);
  const { container } = render(<><SaleBadge offer={offer} detail={detail} /><PurchaseOffer offer={offer} detail={detail} threshold={20} /></>);
  return { offer, container };
}
afterEach(cleanup);

describe.each([false, true])('purchase offer, detail=%s', detail => {
  it.each([
    [rec('new'), false, 'New low · was $26.00'], [rec('new', { previousLow: null }), false, 'New low'],
    [rec('repeat'), true, 'Back at its low · 3rd time near this price, last in Nov 2026'],
    [rec('repeat', { lastSeen: null }), true, 'Back at its low · 3rd time near this price'],
    [rec('unknown'), true, 'Lowest seen · tracking since Dec 2026'],
    [rec('unknown', { trackingSince: 'invalid' }), true, 'Lowest seen'],
    [rec('regular-reduced'), false, 'Regular price reduced'], [rec('first-recorded'), false, 'First recorded price'],
  ] as const)('names %j exactly', (priceRecurrence, isAtHistoricalLow, label) => {
    const { container } = draw(detail, { priceRecurrence, isAtHistoricalLow, historicalLow: 24, regularPrice: 60 });
    const badge = screen.getByLabelText(label);
    expect(badge.dataset.recurrenceKind).toBe(priceRecurrence.kind);
    if (detail || priceRecurrence.kind === 'unknown') expect(badge.textContent).toBe(label);
    expect(container.textContent).not.toContain('above low');
  });

  it.each(['none', 'repeat'] as const)('uses the snapshot gap for off-low %s', kind => {
    const { offer, container } = draw(detail, { priceRecurrence: rec(kind) });
    expect(offer.position).toBe(1);
    expect(screen.getByText('$4 above low')).toBeTruthy();
    expect(container.querySelector('[data-recurrence-kind]')).toBeNull();
    expect(screen.getByLabelText(/^Today \$24.00, lowest \$20.00, usual \$24.00/)).toBeTruthy();
    expect(screen.queryByLabelText(/Price alert at/ ) !== null).toBe(detail);
  });

  it.each([rec('unknown'), rec('first-recorded'), undefined, null])('withholds thin lows for %j', priceRecurrence => {
    const { container, offer } = draw(detail, { priceRecurrence });
    expect(offer.position).toBe(1);
    expect(screen.getByLabelText(/Too little history for a low/)).toBeTruthy();
    expect(container.querySelector('line[stroke-dasharray]')).toBeTruthy();
    expect(container.textContent).not.toMatch(/above low|\$20 low|tracking since/);
    expect(container.textContent).toContain('$24 usual');
  });

  it.each(['new', 'repeat', 'unknown'] as const)('detaches conflicting %s without endpoints', kind => {
    const { container, offer } = draw(detail, { priceRecurrence: rec(kind), isAtHistoricalLow: true });
    expect(offer.conflict).toBe(true);
    expect(offer.position).toBeNull();
    expect(container.querySelector('line')).toBeNull();
    expect(container.textContent).not.toMatch(/above low|\$20 low|usual/);
    expect(screen.queryByLabelText(/Price alert at/)).toBeNull();
    expect(container.querySelector('[data-recurrence-kind]')).toBeTruthy();
  });

  it('marks a supported low and a different previous low', () => {
    const { offer } = draw(detail, { historicalLow: 24, regularPrice: 28, priceRecurrence: rec('new') });
    expect([offer.position, offer.notch]).toEqual([0, .5]);
    expect(screen.getByLabelText(/At the low of \$24.00.*Previous low \$26.00/)).toBeTruthy();
  });

  it('uses cent equality, not pixel distance', () => {
    const { offer } = draw(detail, { currentPrice: 20.006, historicalLow: 20.004, regularPrice: 100 });
    expect(screen.getByText('$0.01 above low')).toBeTruthy();
    expect(offer.position).toBe(1 / 8000);
    expect(screen.queryByLabelText(/At the low/)).toBeNull();
  });

  it.each([[24, 24], [30, 28], [20, undefined], [undefined, 30], [20, 22]] as const)('leaves %s–%s unscaled', (historicalLow, regularPrice) => {
    const { offer, container } = draw(detail, { historicalLow, regularPrice });
    expect(offer.position).toBeNull();
    expect(container.querySelector('line')).toBeNull();
    if (historicalLow === 20) expect(container.textContent).toContain('$4 above low');
    expect(container.textContent).not.toMatch(/Infinity|NaN/);
  });

  it('dates paid events and draws a hollow marker without a live clock', () => {
    const { offer, container } = draw(detail, { currentPrice: 15, historicalLow: 10, regularPrice: 20, priceIsStale: true, priceLastUpdated: '2026-12-12' });
    expect(offer.position).toBe(.5);
    expect(screen.getByLabelText('Price from Dec 12, 2026 · $5 above low')).toBeTruthy();
    expect(screen.getByLabelText(/Old price: \$15.00 from Dec 12, 2026/)).toBeTruthy();
    expect(container.querySelector('circle[fill="none"]')).toBeTruthy();
    expect(container.textContent).not.toMatch(/8h for/);
    if (!detail) expect(container.textContent).not.toContain('above low');
  });

  it('keeps a stale conflicting marker off the scale even with an invalid day', () => {
    const { container } = draw(detail, { priceIsStale: true, priceLastUpdated: '2026-02-30', priceRecurrence: rec('new') });
    expect(screen.getByLabelText(/Price date unknown · New low/)).toBeTruthy();
    expect(screen.getByLabelText(/Old price: \$24.00, date unknown/)).toBeTruthy();
    expect(container.querySelector('line')).toBeNull();
  });

  it.each([true, false])('keeps zero and suppresses sale claims (stale %s)', priceIsStale => {
    const { container } = draw(detail, { currentPrice: 0, priceIsStale, priceRecurrence: rec('new') });
    expect(container.textContent).toContain('$0.00');
    expect(container.textContent).toContain('Free — no hourly target applies');
    expect(container.textContent?.includes('Price date unknown')).toBe(priceIsStale);
    expect(container.textContent).not.toMatch(/New low|above low|8h/);
  });
  it.each([undefined, -1, NaN, Infinity])('withholds invalid price %s', currentPrice => {
    expect(draw(detail, { currentPrice }).container.textContent).toBe('No price data');
  });
});

it.each([[undefined, null], [32, .25], [8, 1], [6, 8 / 6]] as const)('clock against %s hours', (estimate, ratio) => {
  const { offer } = draw(false, { hltbMain: estimate, steamPlaytimeMedian: undefined });
  expect(offer.ratio).toBe(ratio);
  const clock = screen.getByLabelText(/^Play /);
  expect(clock.querySelectorAll('circle').length).toBe(estimate === 6 ? 2 : 1);
  if (estimate === 6) expect(clock.getAttribute('aria-label')).toBe('Play 8h to reach $3/h. That’s longer than the 6h estimate (main story).');
  if (!estimate) expect(clock.querySelector('circle[stroke-dasharray]')).toBeTruthy();
});

it('keeps a tiny custom rate and uses Automatic, not story hours', () => {
  const { offer } = draw(false, { valueTargetHourlyRate: .001, valueTargetHours: 24000, reviewScore: undefined });
  expect(offer.ratio).toBe(750);
  expect(screen.getByText('24000h for $0.001/h')).toBeTruthy();
});

it('uses one scale for both goal ticks and distinct fills', () => {
  const { container } = render(<>{[20, 32].map(hours => <HoursBar key={hours} hours={hours} maximum={32} goal={8} active={hours === 32} />)}</>);
  expect([...container.querySelectorAll('rect')].map(r => r.getAttribute('width'))).toEqual(['62.5%', '100%']);
  expect([...container.querySelectorAll('line')].map(r => r.getAttribute('x1'))).toEqual(['25%', '25%']);
});
