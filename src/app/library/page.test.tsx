// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const queries = vi.hoisted(() => ({
  getEnrichedGames: vi.fn(),
  getValueReceivedOverview: vi.fn(),
  getPendingPricePaidSuggestionsIfEnabled: vi.fn(),
}));

vi.mock('@/lib/db/queries', () => queries);
vi.mock('@/lib/auth-helpers', () => ({ getSession: async () => ({ user: { id: 'user-1' } }) }));
vi.mock('next/navigation', () => ({ redirect: () => { throw new Error('redirect'); } }));
vi.mock('@/components/games/InfiniteGameGrid', () => ({ InfiniteGameGrid: () => null }));
vi.mock('@/components/filters/GameListFilters', () => ({ GameListFilters: () => null }));
vi.mock('@/components/dashboard/ValueReceivedChart', () => ({ default: () => null }));
vi.mock('@/components/dashboard/ValueSummaryCard', () => ({ ValueSummaryCard: () => null }));

import LibraryPage from './page';

beforeEach(() => {
  queries.getEnrichedGames.mockReturnValue({ games: [], total: 321 });
  queries.getValueReceivedOverview.mockReturnValue({ distribution: [], stats: {} });
  queries.getPendingPricePaidSuggestionsIfEnabled.mockReturnValue([{ gameId: 1 }, { gameId: 2 }]);
});

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const open = async (params: Record<string, string> = {}) =>
  render(await LibraryPage({ searchParams: Promise.resolve(params) }));

it('reads the first page with its default sort, and lets the URL override it', async () => {
  await open();
  const defaults = { view: 'library', sortBy: 'valueReceived', sortOrder: 'desc' };
  expect(queries.getEnrichedGames).toHaveBeenLastCalledWith(defaults, 1, 24, 'user-1');
  expect(queries.getValueReceivedOverview).toHaveBeenLastCalledWith('user-1', defaults);
  expect(screen.getByText('Value Received — 321 filtered games')).toBeTruthy();
  await open({ sortBy: 'title' });
  expect(queries.getEnrichedGames).toHaveBeenLastCalledWith({ ...defaults, sortBy: 'title' }, 1, 24, 'user-1');
});

it('keeps the list and the price banner when the value rollup fails', async () => {
  queries.getValueReceivedOverview.mockImplementation(() => { throw new Error('no such table'); });
  await open();
  expect(screen.getByText('321 owned games')).toBeTruthy();
  expect(screen.queryByText(/^Value Received/)).toBeNull();
  expect(screen.getByText(/2 games with an estimated price/)).toBeTruthy();
});

it('keeps the list and the value rollup when the price banner fails', async () => {
  queries.getPendingPricePaidSuggestionsIfEnabled.mockImplementation(() => { throw new Error('no such table'); });
  await open();
  expect(screen.getByText('321 owned games')).toBeTruthy();
  expect(screen.getByText('Value Received — 321 filtered games')).toBeTruthy();
  expect(screen.queryByText(/estimated price/)).toBeNull();
});
