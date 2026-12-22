// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PriceRecurrence, PriceRecurrenceKind } from '@/lib/scoring/priceRecurrence';
import { calculateDealScore } from '@/lib/scoring/engine';

const { getGame, scoringConfig } = vi.hoisted(() => {
  const scoringConfig = {
    weights: { priceWeight: 0.3, reviewWeight: 0.25, valueWeight: 0.25, interestWeight: 0.2 },
    thresholds: {
      maxDollarsPerHour: {
        overwhelminglyPositive: 4,
        veryPositive: 3,
        positive: 2,
        mixed: 1,
        negative: 0.5,
      },
    },
  };
  return { getGame: vi.fn(), scoringConfig };
});
vi.mock('@/lib/auth-helpers', () => ({ getSession: async () => ({ user: { id: 'default' } }) }));
vi.mock('@/lib/db/queries', () => ({
  getEnrichedGameById: getGame,
  getPriceAlertForGame: () => null,
  getScoringConfig: () => scoringConfig,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  notFound: () => { throw new Error('not found'); },
  redirect: () => { throw new Error('redirect'); },
}));
vi.mock('@/components/games/SteamPlaytimeAutoFetch', () => ({ SteamPlaytimeAutoFetch: () => null }));
vi.mock('@/components/games/EnsurePriceHistory', () => ({ EnsurePriceHistory: () => null }));
vi.mock('@/components/games/ITADOverviewCard', () => ({ ITADOverviewCard: () => null }));
vi.mock('@/components/prices/PriceHistoryChart', () => ({ PriceHistoryChart: () => null }));
vi.mock('@/components/games/GameUserControls', () => ({ GameUserControls: () => null }));
vi.mock('@/components/games/GameImage', () => ({ GameImage: () => null }));

import GameDetailPage from './page';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function pricedWishlist(overrides: Record<string, unknown> = {}) {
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
    playtimeMinutes: 0,
    personalInterest: 3,
    isCoop: false,
    isMultiplayer: false,
    currentPrice: 24,
    regularPrice: 24,
    historicalLow: 24,
    reviewScore: 90,
    valueTargetState: 'hours',
    valueTargetHours: 8,
    valueTargetHourlyRate: 3,
    ...overrides,
  };
}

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

it('shows 8 hours on the detail view when there is no duration data, without filling the value score', async () => {
  getGame.mockReturnValue(pricedWishlist());
  render(await GameDetailPage({ params: Promise.resolve({ id: '1' }), searchParams: Promise.resolve({ from: 'wishlist' }) }));
  expect(screen.getByRole('heading', { name: 'Your value target' })).toBeTruthy();
  expect(screen.getByText(
    'Meets your $3.00/hr target if you play 8 hours — a condition on your play, not a length estimate.',
  )).toBeTruthy();
  const valueRow = screen.getByText('Value ($/hr)').parentElement;
  expect(valueRow?.textContent).toContain('No data');
  const neutral = calculateDealScore({
    currentPrice: 24,
    regularPrice: 24,
    historicalLow: 24,
    reviewPercent: 90,
    hltbMainHours: null,
    personalInterest: 3,
  }, scoringConfig.weights, scoringConfig.thresholds);
  const ifTargetWereTheEstimate = calculateDealScore({
    currentPrice: 24,
    regularPrice: 24,
    historicalLow: 24,
    reviewPercent: 90,
    hltbMainHours: 8,
    personalInterest: 3,
  }, scoringConfig.weights, scoringConfig.thresholds);
  expect(ifTargetWereTheEstimate.overall).not.toBe(neutral.overall);
  expect(screen.getByText(new RegExp(`${neutral.overall} —`))).toBeTruthy();
  expect(screen.queryByText(new RegExp(`${ifTargetWereTheEstimate.overall} —`))).toBeNull();
});

it('distinguishes a length estimate from the target by source on the detail view', async () => {
  getGame.mockReturnValue(pricedWishlist({ hltbMain: 12 }));
  render(await GameDetailPage({ params: Promise.resolve({ id: '1' }), searchParams: Promise.resolve({}) }));
  expect(screen.getByText(
    'Meets your $3.00/hr target if you play 8 hours — not the HowLongToBeat estimate (12 hours main).',
  )).toBeTruthy();
  expect(screen.getByText('12h main')).toBeTruthy();
  expect(screen.getByText('Value ($/hr)').parentElement?.textContent).not.toContain('No data');
});

describe('purchase basis on the detail view', () => {
  const both = { hltbMain: 20, steamPlaytimeMedian: 50, steamPlaytimeSampleSize: 120, isReleased: true };
  const prices = { currentPrice: 30, regularPrice: 60, historicalLow: 30, reviewScore: 85 };

  async function renderPage(game: Record<string, unknown>) {
    getGame.mockReturnValue(pricedWishlist({ ...prices, ...game }));
    render(await GameDetailPage({ params: Promise.resolve({ id: '1' }), searchParams: Promise.resolve({}) }));
  }

  it('D1: an automatic row scores, chips and labels the reviewers\' median', async () => {
    await renderPage({ ...both, playtimeSource: 'auto' });
    const onMedian = calculateDealScore({
      currentPrice: 30, regularPrice: 60, historicalLow: 30, reviewPercent: 85, hltbMainHours: 50, personalInterest: 3,
    }, scoringConfig.weights, scoringConfig.thresholds);
    const onStory = calculateDealScore({
      currentPrice: 30, regularPrice: 60, historicalLow: 30, reviewPercent: 85, hltbMainHours: 5, personalInterest: 3,
    }, scoringConfig.weights, scoringConfig.thresholds);
    expect(onMedian.overall).not.toBe(onStory.overall);
    expect(screen.getByText(new RegExp(`${onMedian.overall} —`))).toBeTruthy();
    const tile = screen.getByText(/reviewers' median playtime$/);
    expect(tile.textContent).toContain('$/hr basis');
    expect(screen.getByTestId('purchase-basis').textContent)
      .toBe("$/hr basis: Automatic: ~50h reviewers' median playtime (from 120 reviews)");
  });

  it('D4: the toggle shows Automatic selected and says which source it resolved to', async () => {
    await renderPage({ ...both, playtimeSource: 'auto' });
    expect(screen.getByRole('button', { name: /Automatic/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: /Story/ }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText(/^Automatic: using Steam reviewers' median playtime/)).toBeTruthy();
  });

  it('E2: an explicit story choice with no story hours stays selected and says it is using the median', async () => {
    await renderPage({ ...both, hltbMain: undefined, playtimeSource: 'hltb', playtimeSourceChosenAt: '2026-12-01T00:00:00.000Z' });
    expect(screen.getByRole('button', { name: /Story/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText(/^No story hours — \$\/hour is using Steam reviewers' median playtime/)).toBeTruthy();
    expect(screen.getByTestId('purchase-basis').textContent).toMatch(/^\$\/hr basis: Your choice: ~50h reviewers' median/);
  });

  it('E3: an automatic row with no median and no story still offers the toggle', async () => {
    await renderPage({ playtimeSource: 'auto' });
    expect(screen.getByRole('button', { name: /Automatic/ }).getAttribute('aria-pressed')).toBe('true');
    expect((screen.getByRole('button', { name: /Story/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: /Reviews/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/no estimate, so value is scored neutral/)).toBeTruthy();
  });

  it('D8: a free offer has no deal breakdown or $/hr but still names its basis', async () => {
    await renderPage({ ...both, playtimeSource: 'auto', currentPrice: 0, valueTargetState: 'free' });
    expect(screen.queryByText('Value ($/hr)')).toBeNull();
    expect(screen.queryByText(/\/hr$/)).toBeNull();
    expect(screen.getByTestId('purchase-basis').textContent).toContain("reviewers' median playtime");
  });
});

it('keeps a free offer and an invalid target as separate detail-view states', async () => {
  getGame.mockReturnValue(pricedWishlist({
    currentPrice: 0,
    valueTargetState: 'free',
    valueTargetHours: undefined,
    valueTargetHourlyRate: undefined,
  }));
  const free = render(await GameDetailPage({ params: Promise.resolve({ id: '1' }), searchParams: Promise.resolve({}) }));
  expect(screen.getByText('Free — no hourly target applies')).toBeTruthy();
  expect(screen.queryByText(/if you play/)).toBeNull();
  expect(screen.queryByText('Value ($/hr)')).toBeNull();
  free.unmount();

  getGame.mockReturnValue(pricedWishlist({
    valueTargetState: 'invalid-target',
    valueTargetHours: undefined,
    valueTargetHourlyRate: undefined,
  }));
  render(await GameDetailPage({ params: Promise.resolve({ id: '1' }), searchParams: Promise.resolve({}) }));
  expect(screen.getByText('No hourly target — cannot say what play would meet it')).toBeTruthy();
  expect(screen.queryByText(/if you play 8 hours/)).toBeNull();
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
