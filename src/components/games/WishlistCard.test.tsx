// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { cleanup, render, screen } from '@testing-library/react';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { EnrichedGame } from '@/types';
import type { PriceRecurrence, PriceRecurrenceKind } from '@/lib/scoring/priceRecurrence';
import config from '../../../tailwind.config';
import { GameCard } from './GameCard';

vi.mock('./GameImage', () => ({ GameImage: () => null }));
afterEach(cleanup);

// jsdom has no layout, but it does cascade styles. With the app's real stylesheet loaded, the
// heights that the regions hold can be read and added up, so a part has a position here: the
// sum of the heights held above it. Real wrapping and the shared grid rows need a browser.
beforeAll(async () => {
  const content = ['games/WishlistCard.tsx', 'games/PurchaseMarks.tsx', 'prices/PurchaseOffer.tsx']
    .map(file => ({ raw: readFileSync(`src/components/${file}`, 'utf8'), extension: 'tsx' }));
  const css = await postcss([tailwindcss({ ...config, content })]).process(readFileSync('src/app/globals.css', 'utf8'), { from: undefined });
  const sheet = document.createElement('style');
  sheet.textContent = css.css;
  document.head.append(sheet);
});

const rec = (kind: PriceRecurrenceKind): PriceRecurrence =>
  ({ kind, trackingSince: '2026-12-01', priorEpisodes: 2, previousLow: 26, lastSeen: '2026-11-12' });

/** On sale, mid-range, rated, reviewed, with a goal and a shop: nothing missing. */
const full = {
  id: 1, title: 'Beacon', isWishlisted: true, currentPrice: 24, historicalLow: 20, regularPrice: 40, bestStore: 'Steam',
  priceRecurrence: rec('none'), valueTargetState: 'hours', valueTargetHours: 8, valueTargetHourlyRate: 3, hltbMain: 20,
  explicitInterest: 4, reviewScore: 90, reviewCount: 2100, dealScore: 70, dataCompleteness: 'full',
} as EnrichedGame;

function draw(extra: Partial<EnrichedGame> = {}, showDealScore = false): HTMLElement {
  const { container } = render(<GameCard from="wishlist" game={{ ...full, ...extra }} showDealScore={showDealScore} />);
  return container.firstElementChild as HTMLElement;
}

const regions = (card: HTMLElement) => [...card.children] as HTMLElement[];
const style = (element: Element, name: string) => getComputedStyle(element).getPropertyValue(name);
function pixels(value: string): number {
  const size = parseFloat(value) * (value.endsWith('rem') ? 16 : 1);
  if (!Number.isFinite(size)) throw new Error(`Not a length: "${value}"`);
  return size;
}
/** Where each region starts below the art, from the heights held by the regions above it. */
function starts(card: HTMLElement): number[] {
  let top = 0;
  return regions(card).slice(1).map(region => {
    const start = top;
    top += pixels(style(region, 'min-height'));
    return start;
  });
}
function startOf(card: HTMLElement, part: Element | null | undefined): number {
  const index = regions(card).slice(1).findIndex(region => part && region.contains(part));
  if (index < 0) throw new Error('The part is in no region below the art');
  return starts(card)[index];
}
const text = (card: HTMLElement, wanted: string | RegExp) =>
  [...card.querySelectorAll('*')].reverse().find(element => typeof wanted === 'string'
    ? element.textContent === wanted : wanted.test(element.textContent ?? ''));
const tagOf = (card: HTMLElement) => text(card, /^\$\d+(\.\d\d)?$/);
const railOf = (card: HTMLElement) => card.querySelector('svg line')?.closest('svg');

const BELOW_ART = ['badge', 'title', 'marks', 'price', 'goal', 'rail', 'ends'] as const;
const START = { badge: 0, title: 24, marks: 56, price: 80, goal: 124, rail: 156, ends: 186 };

const noRange = { historicalLow: 24, regularPrice: 24 };
const noLow = { historicalLow: undefined };
const shapes: ReadonlyArray<readonly [string, Partial<EnrichedGame>]> = [
  ['at full price', { currentPrice: 40 }],
  ['at its low', { currentPrice: 20, priceRecurrence: rec('new') }],
  ['without a historical low', noLow],
  ['without a usual price', { regularPrice: undefined }],
  ['without either reference price', { ...noLow, regularPrice: undefined }],
  ['without a price range', noRange],
  ['with a low that its own history contradicts', { priceRecurrence: rec('new') }],
  ['with too little history', { priceRecurrence: rec('first-recorded') }],
  ['with an old price', { priceIsStale: true, priceLastUpdated: '2026-12-12' }],
  ['with an old price and no range', { ...noRange, priceIsStale: true }],
  ['without a current price', { currentPrice: undefined }],
  ['free', { currentPrice: 0 }],
  ['without a goal in hours', { valueTargetState: undefined }],
  ['without an hours estimate', { hltbMain: undefined }],
  ['without a rating', { explicitInterest: undefined }],
  ['without Steam reviews', { reviewScore: undefined, reviewCount: undefined }],
  ['without a shop name', { bestStore: undefined }],
  ['with a long title and shop name', { title: 'The Cartographer of the Last Harbour', bestStore: 'Lanternkeepers’ Cooperative Game Exchange' }],
];

describe('regions of the price tag card', () => {
  it.each([['with everything', {}] as const, ...shapes])('start at the same heights %s', (_case, extra) => {
    const card = draw(extra);
    expect(starts(card)).toEqual(BELOW_ART.map(part => START[part]));
    expect(regions(card).slice(1).map(region => style(region, 'padding-bottom')))
      .toEqual(regions(draw()).slice(1).map(region => style(region, 'padding-bottom')));
  });

  // An empty region must be as tall as a filled one, or the next row moves up.
  it('hold the height of the one line each of them can show', () => {
    const card = draw();
    const line = 16;
    const needed: Record<Exclude<typeof BELOW_ART[number], 'badge'>, number> = {
      title: 24, marks: Number(card.querySelector('[aria-label^="Interest"] svg')?.getAttribute('height')),
      price: pixels(style(tagOf(card)!, 'height')), goal: Number(card.querySelector('[aria-label^="Play"] svg')?.getAttribute('height')),
      rail: Number(railOf(card)?.getAttribute('height')), ends: line,
    };
    regions(card).slice(2).forEach((region, i) => {
      const part = BELOW_ART[i + 1] as keyof typeof needed;
      expect(pixels(style(region, 'min-height')) - pixels(style(region, 'padding-bottom')), part).toBe(needed[part]);
    });
  });

  // The name on the price tag says these two figures, so their drawing is not read out again.
  it('hides the low and usual price from a screen reader, which hears them from the tag', () => {
    const card = draw();
    expect(tagOf(card)!.closest('[role="img"]')?.getAttribute('aria-label')).toContain('lowest $20.00, usual $40.00');
    for (const figure of ['$20 low', '$40 usual']) {
      expect(text(card, figure)!.closest('[aria-hidden="true"]'), figure).not.toBeNull();
    }
  });
});

describe('each part keeps its place when the game lacks another', () => {
  it('sale badge', () => {
    const card = draw(noRange);
    expect(card.querySelector('[role="img"][aria-label*="above low"]')).toBeNull();
    expect(startOf(card, text(card, 'Beacon'))).toBe(START.title);
    expect(startOf(card, tagOf(card))).toBe(START.price);
  });

  // A badge of two lines grows up over the art, never down into the title.
  it('sale badge out of the flow of the card', () => {
    const badge = draw().querySelector('[aria-label="$4 above low"]')!;
    expect(style(badge, 'position')).toBe('absolute');
    expect(pixels(style(badge, 'bottom'))).toBe(12);
    expect(style(badge, 'top')).toMatch(/^(auto)?$/);
    expect(style(badge.parentElement!, 'position')).toBe('relative');
  });

  it('current price', () => {
    const card = draw({ currentPrice: undefined });
    expect(tagOf(card)).toBeUndefined();
    expect(startOf(card, text(card, 'No price data'))).toBe(START.price);
    expect(regions(card).slice(5).map(region => region.textContent)).toEqual(['', '', '']);
  });

  it('play goal', () => {
    const card = draw({ valueTargetState: undefined });
    expect(card.textContent).not.toContain('$3/h');
    expect(startOf(card, railOf(card))).toBe(START.rail);
    expect(startOf(card, text(card, '$20 low'))).toBe(START.ends);
  });

  it('price line', () => {
    const card = draw(noRange);
    expect(railOf(card)).toBeUndefined();
    expect(startOf(card, tagOf(card))).toBe(START.price);
    expect(startOf(card, text(card, '$24 low'))).toBe(START.ends);
    expect(startOf(card, text(card, '$24 usual'))).toBe(START.ends);
  });

  it('historical low', () => {
    const card = draw(noLow);
    expect(card.textContent).not.toMatch(/\d low/);
    expect(startOf(card, text(card, '$40 usual'))).toBe(START.ends);
    expect(style(text(card, '$40 usual')!, 'margin-left')).toBe('auto');
  });

  it('low and usual price', () => {
    const card = draw({ ...noLow, regularPrice: undefined });
    expect(regions(card)).toHaveLength(8);
    expect(regions(card)[7].textContent).toBe('');
    expect(startOf(card, tagOf(card))).toBe(START.price);
  });

  it('free game', () => {
    const card = draw({ currentPrice: 0 });
    expect(startOf(card, text(card, '$0.00'))).toBe(START.price);
    expect(startOf(card, text(card, /^Free/))).toBe(START.goal);
    expect(card.textContent).not.toMatch(/low|usual/);
  });

  it('rating and Steam reviews', () => {
    const card = draw({ explicitInterest: undefined, reviewScore: undefined, reviewCount: undefined });
    expect(startOf(card, text(card, 'Not rated'))).toBe(START.marks);
    expect(startOf(card, text(card, 'No reviews'))).toBe(START.marks);
    expect(startOf(card, tagOf(card))).toBe(START.price);
  });

  it('deal score, which lies on the art', () => {
    const shown = draw({}, true);
    const score = shown.querySelector('[aria-label^="Deal score"]')!;
    expect(regions(shown)[0].contains(score)).toBe(true);
    expect(style(score, 'position')).toBe('absolute');
    expect(starts(shown)).toEqual(starts(draw()));
  });
});

describe('from left to right', () => {
  it.each([['at the low', 20], ['near the low', 23], ['in the middle', 30], ['at the usual price', 40]] as const)(
    'the tag stays first and only the mark on the line moves %s', (_case, currentPrice) => {
      const card = draw({ currentPrice });
      const price = regions(card)[4];
      expect(price.firstElementChild?.contains(tagOf(card)!)).toBe(true);
      expect(tagOf(card)!.closest('svg')).toBeNull();
      expect(style(price.firstElementChild!, 'margin-left')).toMatch(/^(0(px)?)?$/);
      expect(price.children[1].textContent).toBe('Steam');
      expect(railOf(card)!.querySelector('svg')?.getAttribute('x')).toBe(`${(currentPrice - 20) * 5}%`);
    });

  // Alone in the row the hollow mark reads as a control; beside the tag it would move the shop.
  it.each([['paid', 24], ['free', 0]] as const)('the mark of an old %s price sits on the tag and leaves the shop in place', (_case, currentPrice) => {
    const card = draw({ ...noRange, currentPrice, priceIsStale: true });
    const mark = card.querySelector('circle[fill="none"]')!.closest('svg')!;
    expect(mark.previousElementSibling).toBe(tagOf(card));
    expect([style(mark, 'position'), style(mark.parentElement!, 'position')]).toEqual(['absolute', 'relative']);
    expect([pixels(style(mark, 'right')), pixels(style(mark, 'top'))]).toEqual([-6, -6]);
    expect([...regions(card)[4].children].map(part => part.textContent)).toEqual([tagOf(card)!.textContent, 'Steam']);
  });
});

describe('rows shared with the cards beside it', () => {
  it('puts every region on its own row of the surrounding grid', () => {
    const card = draw();
    expect(style(card, 'grid-template-rows')).toBe('subgrid');
    expect(style(card, 'grid-row')).toMatch(new RegExp(`^span ${regions(card).length}\\b`));
    // Containment would cut the card off from those rows.
    expect(style(card, 'container-type')).toMatch(/^(normal)?$/);
  });

  // Left unset, the card takes the surrounding grid's gap and puts it between its regions.
  it('leaves no gap between its own regions', () => {
    expect(style(draw(), 'row-gap')).toMatch(/^0(px)?$/);
  });

  it('shows long titles and shop names whole, in the same regions', () => {
    const title = 'The Cartographer of the Last Harbour', bestStore = 'Lanternkeepers’ Cooperative Game Exchange';
    const card = draw({ title, bestStore });
    for (const [words, start] of [[title, START.title], [bestStore, START.price]] as const) {
      const part = text(card, words)!;
      expect(startOf(card, part)).toBe(start);
      for (const element of [part, part.parentElement!]) expect(style(element, 'overflow')).toMatch(/^(visible)?$/);
    }
  });

  // A row made taller by a neighbour must not pull a short title, mark or tag down to its middle.
  it('keeps what a region shows at its top', () => {
    const [, , title, marks, price] = regions(draw());
    expect([style(title, 'align-content'), style(marks, 'align-content'), style(price, 'align-items')])
      .toEqual(['flex-start', 'flex-start', 'flex-start']);
  });

  it('keeps an owned game on its own card, as tall as the same rows', () => {
    render(<div className="grid">
      <GameCard from="wishlist" game={full} />
      <GameCard from="wishlist" game={{ ...full, id: 2, isOwned: true, playtimeMinutes: 0 }} />
    </div>);
    const [card, owned] = screen.getAllByRole('link');
    expect(owned.classList.contains('price-tag-card')).toBe(false);
    expect(style(owned, 'grid-row')).toBe(style(card, 'grid-row'));
    cleanup();
    render(<div className="grid"><GameCard game={{ ...full, isOwned: true, playtimeMinutes: 0 }} /></div>);
    expect(style(screen.getByRole('link'), 'grid-row')).toMatch(/^(auto)?$/);
  });
});
