// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PriceRecurrence, PriceRecurrenceKind } from '@/lib/scoring/priceRecurrence';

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

describe('the pricing block says new low, repeat or not judgeable', () => {
  const priced = {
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
    historicalLow: 9.99,
    isAtHistoricalLow: true,
  };
  const rec = (kind: PriceRecurrenceKind, extra: Partial<PriceRecurrence> = {}): PriceRecurrence => ({
    kind, priorEpisodes: 0, lastSeen: null, previousLow: null, trackingSince: '2025-03-14', ...extra,
  });

  async function pricingLine(priceRecurrence: PriceRecurrence | undefined): Promise<string | null> {
    getGame.mockReturnValue({ ...priced, priceRecurrence });
    const { container } = render(
      await GameDetailPage({ params: Promise.resolve({ id: '1' }), searchParams: Promise.resolve({}) }),
    );
    expect(container.textContent).not.toContain('Currently at ATL');
    return container.querySelector('[data-recurrence-kind]')?.textContent ?? null;
  }

  it.each([
    ['new', rec('new', { previousLow: 14.99 }), 'New low · was $14.99'],
    ['repeat', rec('repeat', { priorEpisodes: 1, lastSeen: '2025-11-20', previousLow: 9.99 }),
      'Back at its low · 2nd time near this price, last in Nov 2025'],
    ['first-recorded', rec('first-recorded'), 'First recorded price'],
    ['regular-reduced', rec('regular-reduced'), 'Regular price reduced'],
    ['unknown', rec('unknown'), 'Lowest seen · tracking since Mar 2025'],
    ['none', rec('none'), null],
    ['absent', undefined, null],
  ] as const)('%s', async (_kind, recurrence, expected) => {
    expect(await pricingLine(recurrence)).toBe(expected);
  });
});
