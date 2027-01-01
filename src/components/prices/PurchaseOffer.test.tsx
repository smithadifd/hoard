// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { EnrichedGame } from '@/types';
import type { PriceRecurrence, PriceRecurrenceKind } from '@/lib/scoring/priceRecurrence';
import { Pricing } from '../games/PurchaseDetail';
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
    // The game page has nothing to draw here, so it says the name as text.
    const name = 'Price date unknown $24.00. Old price: $24.00, date unknown';
    expect(detail ? screen.getByText(name) : screen.getByLabelText(name)).toBeTruthy();
    expect(container.querySelector('line')).toBeNull();
  });

  it.each([true, false])('keeps zero and suppresses sale claims (stale %s)', priceIsStale => {
    const { container } = draw(detail, { currentPrice: 0, priceIsStale, priceRecurrence: rec('new') });
    // The header of the game page says the price, so its history card does not repeat it.
    expect(container.textContent?.includes('$0.00')).toBe(!detail);
    expect(container.textContent).toContain('Free — no hourly target applies');
    expect(container.textContent?.includes('Price date unknown')).toBe(priceIsStale);
    expect(container.textContent).not.toMatch(/New low|above low|8h/);
  });
  it.each([undefined, -1, NaN, Infinity])('withholds invalid price %s', currentPrice => {
    expect(draw(detail, { currentPrice }).container.textContent).toBe('No price data');
  });
});

describe('the sentence under the game page line', () => {
  function line(overrides: Parameters<typeof draw>[1], threshold?: number) {
    const offer = purchaseDisplay({ currentPrice: 24, historicalLow: 20, regularPrice: 30, priceRecurrence: rec('none'), ...overrides } as EnrichedGame);
    const { container } = render(<PurchaseOffer offer={offer} detail threshold={threshold} />);
    const picture = screen.queryByRole('img');
    const name = picture ? picture.getAttribute('aria-label') : container.querySelector('.sr-only')?.textContent;
    return { name, text: container.querySelector('p')?.textContent, drawn: picture != null };
  }
  it.each([
    ['nothing beyond the tag and the endpoints', {}, undefined, 'Today $24.00, lowest $20.00, usual $30.00', undefined],
    ['the alert mark', {}, 20, 'Today $24.00, lowest $20.00, usual $30.00. Price alert at $20.00 or less', 'Price alert at $20.00 or less'],
    ['the low and previous-low marks', { historicalLow: 24, priceRecurrence: rec('new') }, undefined,
      'Today $24.00, lowest $24.00, usual $30.00. At the low of $24.00. Previous low $26.00', 'At the low of $24.00. Previous low $26.00'],
    ['the old-price mark', { priceIsStale: true, priceLastUpdated: '2026-12-12' }, undefined,
      'Price from Dec 12, 2026 $24.00, lowest $20.00, usual $30.00. Old price: $24.00 from Dec 12, 2026', 'Old price: $24.00 from Dec 12, 2026'],
    ['a dashed rail', { priceRecurrence: rec('first-recorded') }, undefined,
      'Today $24.00, Too little history for a low, usual $30.00', 'Too little history for a low'],
    ['a dashed rail with an alert', { priceRecurrence: null }, 20,
      'Today $24.00, Too little history for a low, usual $30.00. Price alert at $20.00 or less', 'Too little history for a low. Price alert at $20.00 or less'],
    ['no rail at all', { priceRecurrence: rec('unknown'), isAtHistoricalLow: true }, 20, 'Today $24.00', undefined],
  ] as const)('shows only %s and keeps the full name', (_case, overrides, threshold, name, text) => {
    expect(line(overrides, threshold)).toEqual({ name, text, drawn: _case !== 'no rail at all' });
  });
});

// The game page draws the tag above the line, so a line with no position has no
// tag for a hollow dot to belong to.
describe('a price line with no position', () => {
  const old = { priceIsStale: true, priceLastUpdated: '2026-12-12' };
  const dated = 'Price from Dec 12, 2026 $24.00';
  const mark = 'Old price: $24.00 from Dec 12, 2026';
  const bare = { historicalLow: undefined, regularPrice: undefined };
  function line(overrides: Parameters<typeof draw>[1], detail: boolean) {
    const offer = purchaseDisplay({ currentPrice: 24, historicalLow: 20, regularPrice: 30, priceRecurrence: rec('none'), ...overrides } as EnrichedGame);
    expect(offer.position).toBeNull();
    return render(<PurchaseOffer offer={offer} detail={detail} threshold={20} />).container;
  }

  it.each([
    ['a fresh conflicting offer', { priceRecurrence: rec('new') }, 'Today $24.00', undefined],
    ['an old conflicting offer', { priceRecurrence: rec('new'), ...old }, `${dated}. ${mark}`, mark],
    ['a fresh offer with no reference price', bare, 'Today $24.00', undefined],
    ['an old offer with no reference price', { ...bare, ...old }, `${dated}. ${mark}`, mark],
  ] as const)('draws no picture on the game page and keeps the name as text for %s', (_case, overrides, name, sentence) => {
    const container = line(overrides, true);
    expect(screen.queryByRole('img')).toBeNull();
    expect(container.querySelector('svg')).toBeNull();
    const spoken = screen.getByText(name);
    expect(spoken.className).toBe('sr-only');
    expect(spoken.closest('[aria-hidden]')).toBeNull();
    expect(container.querySelector('p')?.textContent).toBe(sentence);
  });

  it.each([
    ['reference prices', { regularPrice: undefined, ...old }, `${dated}, lowest $20.00. ${mark}`, 0],
    ['a usual price only', { historicalLow: undefined, ...old }, `${dated}, usual $30.00. ${mark}`, 0],
    ['a dashed rail', { regularPrice: undefined, priceRecurrence: rec('first-recorded'), ...old },
      `${dated}, Too little history for a low. ${mark}`, 1],
  ] as const)('keeps the picture but no lone dot on the game page with %s', (_case, overrides, name, lines) => {
    const container = line(overrides, true);
    expect(screen.getByRole('img', { name })).toBeTruthy();
    expect(container.querySelector('circle')).toBeNull();
    expect(container.querySelectorAll('line')).toHaveLength(lines);
  });

  it.each([
    ['a fresh conflicting offer', { priceRecurrence: rec('new') }, 'Today $24.00', 0],
    ['an old conflicting offer', { priceRecurrence: rec('new'), ...old }, `${dated}. ${mark}`, 1],
    ['an old offer with no reference price', { ...bare, ...old }, `${dated}. ${mark}`, 1],
  ] as const)('leaves the card as it was for %s', (_case, overrides, name, dots) => {
    const container = line(overrides, false);
    expect(screen.getByRole('img', { name })).toBeTruthy();
    expect(container.querySelectorAll('circle')).toHaveLength(dots);
    expect(container.querySelector('.sr-only')).toBeNull();
  });
});

// jsdom has no layout: this checks which cards take the beside-the-tag classes
// at the four-column width. Whether nothing overlaps needs a browser.
describe('store and goal at the four-column card width', () => {
  const at = '[@container(min-width:228px)]:';
  function cue(overrides: Parameters<typeof draw>[1], title?: string) {
    const offer = purchaseDisplay({ currentPrice: 20, historicalLow: 20, regularPrice: 40, bestStore: 'Steam', priceRecurrence: rec('none'),
      hltbMain: 20, valueTargetState: 'hours', valueTargetHours: 8, valueTargetHourlyRate: 3, ...overrides } as EnrichedGame);
    render(<PurchaseOffer offer={offer} title={title} />);
    return screen.getByText(overrides?.bestStore ?? 'Steam').className.split(' ');
  }
  it.each([
    ['at the low', {}, 'right-0'], ['near the low', { currentPrice: 23 }, 'right-0'],
    ['at the usual price', { currentPrice: 40 }, 'left-0'], ['near the usual price', { currentPrice: 37 }, 'left-0'],
    ['with a rounded goal', { valueTargetHours: 5.27, valueTargetHourlyRate: 4 }, 'right-0'],
    ['without a goal', { valueTargetState: undefined }, 'right-0'], ['without a scale', { regularPrice: undefined }, 'right-0'],
  ] as const)('puts short words beside the tag %s', (_case, overrides, side) => {
    expect(cue(overrides, 'Beaconfall II')).toEqual(expect.arrayContaining([side, `${at}absolute`, `${at}whitespace-nowrap`]));
  });
  it.each([
    ['a middle position', { currentPrice: 30 }], ['a position just off the end', { currentPrice: 23.3 }],
    ['a long store name', { bestStore: 'Lanternkeepers’ Cooperative Game Exchange' }],
    ['a long goal', { valueTargetHours: 11.66 }], ['a long goal near the low', { currentPrice: 23, valueTargetHours: 5.5 }],
    ['a goal with a ring', { valueTargetHours: 21.5 }],
    ['a store name beside an unscaled old price', { regularPrice: undefined, priceIsStale: true, bestStore: 'Gamesplanets' }],
  ] as const)('keeps the stacked layout for %s', (_case, overrides) => {
    expect(cue(overrides, 'Beaconfall II').join(' ')).not.toContain(at);
  });
  it('keeps the stacked layout for a long title', () => {
    expect(cue({}, 'The Cartographer of the Last Harbour').join(' ')).not.toContain(at);
  });
});

describe('free and unpriced states', () => {
  const small = ['text-xs', 'text-muted-foreground'];
  const offerAt = (currentPrice?: number, more: Partial<EnrichedGame> = {}) =>
    purchaseDisplay({ currentPrice, bestStore: 'Steam', storeUrl: 'https://example.org', ...more } as EnrichedGame);

  it.each([
    ['card', (offer: ReturnType<typeof offerAt>) => <PurchaseOffer offer={offer} />],
    ['game page', (offer: ReturnType<typeof offerAt>) => <Pricing offer={offer} />],
  ] as const)('gives the free tag the paid look with the store beside it on the %s', (where, view) => {
    render(view(offerAt(24)));
    const paid = screen.getByText('$24').className;
    cleanup();
    render(view(offerAt(0)));
    const tag = screen.getByText('$0.00');
    expect(tag.className).toBe(paid);
    expect(screen.getAllByText('Steam')).toHaveLength(1);
    expect(tag.nextElementSibling).toBe(screen.getByText('Steam').closest('a') ?? screen.getByText('Steam'));
    const free = screen.queryByText('Free — no hourly target applies');
    if (where === 'card') expect(free?.className.split(' ')).toEqual(expect.arrayContaining(small));
    else expect(free).toBeNull();
    cleanup();
    render(view(offerAt(undefined)));
    // In the header it stands where the price would be, so it is larger than on a card.
    expect(screen.getByText('No price data').className.split(' ')).toEqual(expect.arrayContaining(where === 'card' ? small : ['text-lg', 'text-muted-foreground']));
    expect(screen.queryByText('Steam')).toBeNull();
  });

  it('keeps the white tag on the card and plain type on the game page', () => {
    render(<PurchaseOffer offer={offerAt(24)} />);
    expect(screen.getByText('$24').className).toContain('bg-price-tag');
    cleanup();
    render(<Pricing offer={offerAt(24)} />);
    expect(screen.getByText('$24').className).not.toContain('bg-');
  });
});

describe('the price in the header of the game page', () => {
  const header = (more: Partial<EnrichedGame>) => render(<Pricing offer={purchaseDisplay({
    currentPrice: 24, bestStore: 'Steam', storeUrl: 'https://example.org', ...more } as EnrichedGame)} />).container;

  it('is called Price for a screen reader only', () => {
    header({});
    const heading = screen.getByRole('heading', { name: 'Price' });
    expect(heading.className).toBe('sr-only');
    expect(screen.queryByText('Pricing')).toBeNull();
  });

  it('dates an old price, and only an old one', () => {
    expect(header({ priceIsStale: true, priceLastUpdated: '2026-12-12' }).textContent).toBe('Price$24SteamPrice from Dec 12, 2026');
    cleanup();
    expect(header({ currentPrice: 0, priceIsStale: true }).textContent).toBe('Price$0.00SteamPrice date unknown');
    cleanup();
    expect(header({ priceLastUpdated: '2026-12-12' }).textContent).toBe('Price$24Steam');
  });

  it('keeps the link mark with the last word of a store name that wraps', () => {
    const bestStore = 'Lanternkeepers’ Cooperative Game Exchange';
    header({ bestStore });
    const link = screen.getByRole('link', { name: bestStore });
    expect(link.getAttribute('href')).toBe('https://example.org');
    // Beside the whole name it would stand at the far edge of a wrapped one; after it, alone on a line.
    expect(link.querySelector('svg')?.parentElement?.textContent).toBe('Exchange');
    cleanup();
    header({ bestStore, storeUrl: undefined });
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText(bestStore)).toBeTruthy();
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
