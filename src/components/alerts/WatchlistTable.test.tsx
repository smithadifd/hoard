// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { WatchlistTable } from './WatchlistTable';

afterEach(() => cleanup());

function row(id: number, title: string, priceIsStale: boolean, priceAgeHours: number | null) {
  return {
    id,
    gameId: id,
    title,
    headerImageUrl: null,
    steamAppId: id,
    targetPrice: null,
    notifyOnAllTimeLow: true,
    notifyOnThreshold: false,
    isActive: true,
    lastNotifiedAt: null,
    currentPrice: 9.99,
    regularPrice: 19.99,
    discountPercent: 50,
    historicalLowPrice: 9.99,
    priceIsStale,
    priceAgeHours,
  };
}

it('labels a stale watchlist price with its age in both layouts', () => {
  render(<WatchlistTable alerts={[row(1, 'Stale', true, 40)]} />);
  // Mobile card and desktop table each render the row.
  expect(screen.getAllByText('price from 1 day ago')).toHaveLength(2);
});

it('shows a current watchlist price with no age label', () => {
  render(<WatchlistTable alerts={[row(1, 'Fresh', false, 10)]} />);
  expect(screen.queryByText(/price from|price date unknown/)).toBeNull();
});
