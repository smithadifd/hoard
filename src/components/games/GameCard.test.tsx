// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EnrichedGame } from '@/types';
import type { PriceRecurrence, PriceRecurrenceKind } from '@/lib/scoring/priceRecurrence';

vi.mock('./GameImage', () => ({ GameImage: () => null }));

import { GameCard } from './GameCard';

afterEach(() => cleanup());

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
