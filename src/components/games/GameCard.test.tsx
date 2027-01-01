// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EnrichedGame } from '@/types';
import type { PriceRecurrence, PriceRecurrenceKind } from '@/lib/scoring/priceRecurrence';
import { GameCard } from './GameCard';

vi.mock('./GameImage', () => ({ GameImage: () => null }));

afterEach(() => { cleanup(); });

function wishlistGame(overrides: Partial<EnrichedGame> = {}): EnrichedGame {
  return {
    id: 1,
    steamAppId: 1,
    title: 'Priced wishlist',
    source: 'sync',
    genres: [],
    tags: [],
    isOwned: false,
    isWishlisted: true,
    isWatchlisted: false,
    isIgnored: false,
    wishlistedLocally: false,
    autoAlertDisabled: false,
    playtimeMinutes: 0,
    personalInterest: 3,
    isCoop: false,
    isMultiplayer: false,
    dataCompleteness: 'partial',
    reviewScore: 90,
    currentPrice: 24,
    valueTargetState: 'hours',
    valueTargetHours: 8,
    valueTargetHourlyRate: 3,
    ...overrides,
  };
}

describe('GameCard pre-purchase value target', () => {
  it.each(['library', 'backlog', 'deals', 'releases', undefined] as const)('keeps the old card for %s', from => {
    render(<GameCard game={wishlistGame({ isReleased: false, dealBadge: 'below-avg', belowAvgPercent: 30 })} from={from} />);
    expect(screen.getByText('Coming Soon')).toBeTruthy();
    expect(screen.getByText('30% below 90d avg')).toBeTruthy();
    expect(screen.getByText(/Meets your/)).toBeTruthy();
    expect(screen.getByRole('link').getAttribute('href')).toBe(from ? `/games/1?from=${from}` : '/games/1');
  });

  it('keeps owned Wishlist games on the library card', () => {
    render(<GameCard game={wishlistGame({ isOwned: true, hasPricePaidSuggestion: true, pricePaidSuggested: 6 })} from="wishlist" />);
    expect(screen.getByText('Unplayed')).toBeTruthy();
    expect(screen.getByText('Paid ~$6.00?')).toBeTruthy();
    expect(screen.queryByText('8h for $3/h')).toBeNull();
  });

  it('shows a zero score with limited evidence and only one link', () => {
    render(<GameCard from="wishlist" showDealScore game={wishlistGame({ dealScore: 0, bestStore: 'Steam', storeUrl: 'https://example.org' })} />);
    expect(screen.getByRole('link').getAttribute('href')).toBe('/games/1?from=wishlist');
    expect(screen.getByLabelText('Deal score 0 of 100 · Limited data').textContent).toBe('Score 0');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it.each([['Beaconfall II', true], ['The Cartographer of the Last Harbour', false]] as const)('lets the title %s decide the narrow layout', (title, beside) => {
    render(<GameCard from="wishlist" game={wishlistGame({ title, bestStore: 'Steam' })} />);
    expect(screen.getByText('Steam').className.includes('[@container(min-width:228px)]:absolute')).toBe(beside);
  });

  it.each([undefined, 0, Infinity, -1])('withholds scores on unusable offers: %s', currentPrice => {
    render(<GameCard from="wishlist" showDealScore game={wishlistGame({ currentPrice, dealScore: 10 })} />);
    expect(screen.queryByText('Score 10')).toBeNull();
  });

  it('omits the clock for an invalid target', () => {
    render(<GameCard from="wishlist" game={wishlistGame({ valueTargetState: 'invalid-target' })} />);
    expect(screen.queryByText(/for .*[/]h|hourly target|Meets your/)).toBeNull();
  });

  it.each([
    [{}, 'No hours estimate.'],
    [{ hltbMain: 12 }, 'Estimate 12h (main story).'],
    [{ hltbMain: 12, hltbManual: true }, 'Estimate 12h (main story).'],
    [{ steamPlaytimeMedian: 30, steamPlaytimeSampleSize: 40 }, 'Estimate 30h (Steam reviewers’ median).'],
  ] as const)('uses a compact goal and accessible estimate for %j', (values, label) => {
    render(<GameCard game={wishlistGame({ playtimeSource: 'auto', ...values })} from="wishlist" />);
    expect(screen.getByText('$24')).toBeTruthy();
    expect(screen.getByText('8h for $3/h')).toBeTruthy();
    expect(screen.getByLabelText(`Play 8h to reach $3/h. ${label}`)).toBeTruthy();
    expect(screen.queryByText(/No duration|HLTB|manual|Meets your/)).toBeNull();
  });

  it('shows 8 hours on a priced wishlist card with no duration data', () => {
    render(<GameCard game={wishlistGame()} from="deals" />);
    expect(screen.getByText('No duration')).toBeTruthy();
    expect(screen.getByText(
      'Meets your $3.00/hr target if you play 8 hours — a condition on your play, not a length estimate.',
    )).toBeTruthy();
    expect(screen.queryByText(/HowLongToBeat|Steam reviewer median/)).toBeNull();
  });

  it('distinguishes a HowLongToBeat estimate from the target by source', () => {
    render(<GameCard game={wishlistGame({ hltbMain: 12, playtimeSource: 'hltb' })} from="deals" />);
    expect(screen.getByText('12h HLTB')).toBeTruthy();
    expect(screen.getByText(
      'Meets your $3.00/hr target if you play 8 hours — not the HowLongToBeat estimate (12 hours main).',
    )).toBeTruthy();
    expect(screen.queryByText('No duration')).toBeNull();
  });

  it('distinguishes a manually entered estimate from the target', () => {
    render(<GameCard game={wishlistGame({ hltbMain: 12, hltbManual: true })} from="deals" />);
    expect(screen.getByText('12h manual')).toBeTruthy();
    expect(screen.getByText(/manually entered estimate \(12 hours main\)/)).toBeTruthy();
  });

  it('distinguishes a Steam reviewer median from the target', () => {
    render(<GameCard game={wishlistGame({
      steamPlaytimeMedian: 10,
      steamPlaytimeSampleSize: 40,
      playtimeSource: 'hltb',
      isReleased: true,
    })} from="deals" />);
    expect(screen.getByText("~10h reviewers' median")).toBeTruthy();
    expect(screen.getByText(/Steam reviewer median \(10 hours\)/)).toBeTruthy();
  });

  it('D3: an automatic row with no usable median shows its entered story hours as the basis', () => {
    render(<GameCard game={wishlistGame({
      hltbMain: 12,
      hltbManual: true,
      steamPlaytimeMedian: 30,
      steamPlaytimeSampleSize: 5,
      playtimeSource: 'auto',
      isReleased: true,
    })} from="deals" />);
    const chip = screen.getByText('12h manual');
    expect(chip.getAttribute('title')).toBe('Automatic: 12h main story (entered by you)');
  });

  it('D6: an automatic row with a usable median names the reviewers\' median, not story time', () => {
    render(<GameCard game={wishlistGame({
      hltbMain: 12,
      steamPlaytimeMedian: 30,
      steamPlaytimeSampleSize: 40,
      playtimeSource: 'auto',
      isReleased: true,
    })} from="deals" />);
    const chip = screen.getByText("~30h reviewers' median");
    expect(chip.getAttribute('title')).toBe("Automatic: ~30h reviewers' median playtime (from 40 reviews)");
    expect(screen.getByText(/Steam reviewer median \(30 hours\)/)).toBeTruthy();
  });

  it('shows the positive-tier target when reviews are unknown and there is no duration', () => {
    render(<GameCard game={wishlistGame({
      reviewScore: undefined,
      valueTargetHours: 12,
      valueTargetHourlyRate: 2,
    })} from="wishlist" />);
    expect(screen.getByText('12h for $2/h')).toBeTruthy();
    expect(screen.queryByText('No duration')).toBeNull();
  });

  it('keeps free, missing price, and an invalid target as separate copy', () => {
    const { unmount } = render(<GameCard game={wishlistGame({
      currentPrice: 0,
      valueTargetState: 'free',
      valueTargetHours: undefined,
      valueTargetHourlyRate: undefined,
    })} from="wishlist" />);
    expect(screen.getByText('Free — no hourly target applies')).toBeTruthy();
    expect(screen.queryByText(/if you play/)).toBeNull();
    unmount();

    render(<GameCard game={wishlistGame({
      currentPrice: undefined,
      valueTargetState: undefined,
      valueTargetHours: undefined,
      valueTargetHourlyRate: undefined,
    })} from="wishlist" />);
    expect(screen.getByText('No price data')).toBeTruthy();
    expect(screen.queryByText(/Meets your|Free —/)).toBeNull();
  });

  it('does not show the purchase target on an owned game', () => {
    render(<GameCard game={wishlistGame({
      isOwned: true,
      isWishlisted: false,
      valueTargetState: 'hours',
      valueTargetHours: 8,
      valueTargetHourlyRate: 3,
      hoursToBreakEven: 4,
    })} from="library" />);
    expect(screen.queryByText(/Meets your/)).toBeNull();
    expect(screen.queryByText(/if you play 8 hours/)).toBeNull();
  });
});

function game(overrides: Partial<EnrichedGame>): EnrichedGame {
  return {
    id: 1,
    steamAppId: 1,
    title: 'Priced game',
    tags: [],
    genres: [],
    isCoop: false,
    isMultiplayer: false,
    isOwned: false,
    isWishlisted: true,
    isWatchlisted: false,
    playtimeMinutes: 0,
    dataCompleteness: 'full',
    source: 'sync',
    currentPrice: 9.99,
    ...overrides,
  } as EnrichedGame;
}

it('labels a stale price with its age', () => {
  render(<GameCard game={game({ priceIsStale: true, priceAgeHours: 5 * 24 + 2 })} />);
  expect(screen.getByText('$9.99')).toBeTruthy();
  expect(screen.getByText('price from 5 days ago')).toBeTruthy();
});

it('says the date is unknown when a stale price has no age', () => {
  render(<GameCard game={game({ priceIsStale: true })} />);
  expect(screen.getByText('price date unknown')).toBeTruthy();
});

it('shows a current price with no age label', () => {
  render(<GameCard game={game({ priceIsStale: false, priceAgeHours: 10 })} />);
  expect(screen.getByText('$9.99')).toBeTruthy();
  expect(screen.queryByText(/price from|price date unknown/)).toBeNull();
});

function rec(kind: PriceRecurrenceKind, extra: Partial<PriceRecurrence> = {}): PriceRecurrence {
  return { kind, priorEpisodes: 0, lastSeen: null, previousLow: null, trackingSince: '2025-03-14', ...extra };
}

/** The recurrence line under the price, as text, or null when none renders. */
function lowLine(container: HTMLElement): string | null {
  return container.querySelector('[data-recurrence-kind]')?.textContent ?? null;
}

describe('the price-recurrence line under the price', () => {
  it('a new low reads "New low" with the previous low', () => {
    const { container } = render(
      <GameCard game={game({ isAtHistoricalLow: true, priceRecurrence: rec('new', { previousLow: 12.5 }) })} />,
    );
    expect(lowLine(container)).toBe('New low · was $12.50');
  });

  it('a repeat reads "Back at its low" with the Nth time and the month and year it was last there', () => {
    const { container } = render(
      <GameCard
        game={game({
          isAtHistoricalLow: true,
          priceRecurrence: rec('repeat', { priorEpisodes: 2, lastSeen: '2025-11-20', previousLow: 9.99 }),
        })}
      />,
    );
    expect(lowLine(container)).toBe('Back at its low · 3rd time near this price, last in Nov 2025');
  });

  it('an unknown history reads "Lowest seen" with the tracking start, never "New low"', () => {
    const { container } = render(
      <GameCard game={game({ isAtHistoricalLow: true, priceRecurrence: rec('unknown') })} />,
    );
    expect(lowLine(container)).toBe('Lowest seen · tracking since Mar 2025');
    expect(container.textContent).not.toContain('New low');
  });

  it('a first recorded price reads "First recorded price", never "New low"', () => {
    const { container } = render(
      <GameCard game={game({ isAtHistoricalLow: true, priceRecurrence: rec('first-recorded') })} />,
    );
    expect(lowLine(container)).toBe('First recorded price');
    expect(container.textContent).not.toContain('New low');
  });

  it('a reduced regular price reads "Regular price reduced"', () => {
    const { container } = render(<GameCard game={game({ priceRecurrence: rec('regular-reduced') })} />);
    expect(lowLine(container)).toBe('Regular price reduced');
  });

  it('kind none shows no sale line', () => {
    const { container } = render(<GameCard game={game({ isAtHistoricalLow: true, priceRecurrence: rec('none') })} />);
    expect(lowLine(container)).toBeNull();
  });

  it('a repeat or an unknown history off the low makes no low claim', () => {
    for (const kind of ['repeat', 'unknown'] as const) {
      const { container } = render(<GameCard game={game({ isAtHistoricalLow: false, priceRecurrence: rec(kind) })} />);
      expect(lowLine(container)).toBeNull();
      cleanup();
    }
  });

  it('no longer shows its own ATL badge on the deals views', () => {
    const { container } = render(
      <GameCard game={game({ dealBadge: 'new-atl', atlHitDate: '2026-12-20', isAtHistoricalLow: true })} />,
    );
    expect(container.textContent).not.toMatch(/ATL/);
    expect(lowLine(container)).toBeNull();
  });
});
