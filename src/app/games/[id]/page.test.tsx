// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const { getGame } = vi.hoisted(() => ({ getGame: vi.fn() }));
vi.mock('@/lib/auth-helpers', () => ({ getSession: async () => ({ user: { id: 'default' } }) }));
vi.mock('@/lib/db/queries', () => ({ getEnrichedGameById: getGame, getPriceAlertForGame: () => null, getScoringConfig: () => ({}) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/components/games/SteamPlaytimeAutoFetch', () => ({ SteamPlaytimeAutoFetch: () => null }));
vi.mock('@/components/games/EnsurePriceHistory', () => ({ EnsurePriceHistory: () => null }));
vi.mock('@/components/games/ITADOverviewCard', () => ({ ITADOverviewCard: () => null }));
vi.mock('@/components/prices/PriceHistoryChart', () => ({ PriceHistoryChart: () => null }));
vi.mock('@/components/prices/ScoreBreakdown', () => ({ ScoreBreakdown: () => null }));
vi.mock('@/components/games/GameUserControls', () => ({ GameUserControls: () => null }));
vi.mock('@/components/games/GameImage', () => ({ GameImage: () => null }));

import GameDetailPage from './page';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
it.each([false, true])('opens a lookup with no HLTB request (cached=%s)', async (cached) => {
  const fetchMock = vi.fn().mockResolvedValue(Response.json({ data: { hltbMain: null } }));
  vi.stubGlobal('fetch', fetchMock);
  getGame.mockReturnValue({ id: 1, steamAppId: 1, title: 'Lookup game', source: 'lookup', genres: [], tags: [], hltbMain: cached ? 8 : undefined, hltbMainExtra: cached ? 12 : undefined, hltbCompletionist: cached ? 20 : undefined });
  render(await GameDetailPage({ params: Promise.resolve({ id: '1' }), searchParams: Promise.resolve({}) }));
  expect(screen.getByRole('heading', { name: 'Lookup game' })).toBeTruthy();
  expect(fetchMock).not.toHaveBeenCalled();
  if (cached) {
    expect(screen.getByText('12h main + extras')).toBeTruthy();
    expect(screen.getByText('20h completionist')).toBeTruthy();
    expect(screen.getByText('Cached HLTB')).toBeTruthy();
  }
});

it('shows a date saved before the price arrived on the confirm prompt, not the detected date', async () => {
  getGame.mockReturnValue({
    id: 1,
    steamAppId: 1,
    title: 'Owned game',
    source: 'library',
    genres: [],
    tags: [],
    isOwned: true,
    playtimeMinutes: 0,
    hasPricePaidSuggestion: true,
    pricePaidSuggested: 9.99,
    purchasedAt: '2015-03-02',
    purchasedAtSuggested: '2026-12-01',
  });
  render(await GameDetailPage({ params: Promise.resolve({ id: '1' }), searchParams: Promise.resolve({}) }));
  expect((screen.getByLabelText('Date bought') as HTMLInputElement).value).toBe('2015-03-02');
});

it.each([
  [true, 3 * 24 + 5, 'price from 3 days ago'],
  [false, 10, null],
])('labels the detail price by its age (stale=%s)', async (priceIsStale, priceAgeHours, label) => {
  getGame.mockReturnValue({
    id: 1,
    steamAppId: 1,
    title: 'Priced game',
    source: 'sync',
    genres: [],
    tags: [],
    isWishlisted: true,
    playtimeMinutes: 0,
    currentPrice: 9.99,
    regularPrice: 19.99,
    discountPercent: 50,
    priceIsStale,
    priceAgeHours,
  });
  render(await GameDetailPage({ params: Promise.resolve({ id: '1' }), searchParams: Promise.resolve({}) }));
  expect(screen.getByRole('heading', { name: 'Pricing' })).toBeTruthy();
  if (label) expect(screen.getByText(label)).toBeTruthy();
  else expect(screen.queryByText(/price from|price date unknown/)).toBeNull();
});
