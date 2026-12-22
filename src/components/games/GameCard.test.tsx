// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { EnrichedGame } from '@/types';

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
