// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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
  getSetting: () => null,
  getScoringConfig: () => scoringConfig,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  notFound: () => { throw new Error('not found'); },
  redirect: () => { throw new Error('redirect'); },
}));
vi.mock('@/components/games/SteamPlaytimeAutoFetch', () => ({ SteamPlaytimeAutoFetch: () => null }));
vi.mock('@/components/games/ITADOverviewCard', () => ({ ITADOverviewCard: () => null }));
vi.mock('@/components/prices/PriceHistoryProvider', () => ({
  PriceHistoryProvider: ({ children }: { children: unknown }) => children,
}));
vi.mock('@/components/prices/PriceHistoryChart', () => ({ PriceHistoryChart: () => null }));
vi.mock('@/components/prices/PriceHistoryEmpty', () => ({ NoPriceHistoryCard: () => null }));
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
  expect(screen.getByRole('group', { name: 'Choose the estimate for cost per hour' })).toBeTruthy();
  expect(screen.getByText('8h of play to reach your $3/h target')).toBeTruthy();
  expect(screen.getByText('No playtime estimate')).toBeTruthy();
  expect(screen.getByText('Interest uses the default, not your rating.')).toBeTruthy();
  expect(screen.getByTestId('purchase-basis').closest('details')?.open).toBe(false);
  fireEvent.click(screen.getByText('Sources and math'));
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
  expect(screen.getByText('$24 ÷ 12h = $2.00/h')).toBeTruthy();
  expect(screen.getByText('Story: cached HowLongToBeat estimate.')).toBeTruthy();
  expect(screen.getByText('$24 ÷ $3/h = 8h of your play. This isn’t a length estimate.')).toBeTruthy();
  expect(screen.getByText('12h')).toBeTruthy();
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
    expect(screen.getByText('$1.50/h')).toBeTruthy();
    expect(screen.getByText('$0.60/h')).toBeTruthy();
    expect(screen.getByText('In use').parentElement?.textContent).toContain('Steam reviewers’ median');
    expect(screen.getByTestId('purchase-basis').textContent)
      .toBe("$/hr basis: Automatic: ~50h reviewers' median playtime (from 120 reviews)");
  });

  it('D4: the toggle shows Automatic selected and says which source it resolved to', async () => {
    await renderPage({ ...both, playtimeSource: 'auto' });
    expect(screen.getByRole('button', { name: /Automatic/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Main story' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText('In use').parentElement?.textContent).toContain('Steam reviewers’ median');
  });

  it('E2: an explicit story choice with no story hours stays selected and says it is using the median', async () => {
    await renderPage({ ...both, hltbMain: undefined, playtimeSource: 'hltb', playtimeSourceChosenAt: '2026-12-01T00:00:00.000Z' });
    expect(screen.getByRole('button', { name: 'Main story' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('In use').parentElement?.textContent).toContain('Steam reviewers’ median');
    expect(screen.getByText('Main story · Not available')).toBeTruthy();
    expect(screen.getByTestId('purchase-basis').textContent).toMatch(/^\$\/hr basis: Your choice: ~50h reviewers' median/);
  });

  it('E3: an automatic row with no median and no story still offers the toggle', async () => {
    await renderPage({ playtimeSource: 'auto' });
    expect(screen.getByRole('button', { name: /Automatic/ }).getAttribute('aria-pressed')).toBe('true');
    expect((screen.getByRole('button', { name: 'Main story' }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole('button', { name: 'Steam reviewers’ median' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('No playtime estimate')).toBeTruthy();
    expect(screen.queryByText('In use')).toBeNull();
  });

  it('D8: a free offer has no deal breakdown or $/hr but still names its basis', async () => {
    await renderPage({ ...both, playtimeSource: 'auto', currentPrice: 0, valueTargetState: 'free' });
    expect(screen.queryByText('Value ($/hr)')).toBeNull();
    expect(screen.queryByText(/\/hr$/)).toBeNull();
    expect(screen.getByTestId('purchase-basis').textContent).toContain("reviewers' median playtime");
  });
});

describe('reviewer hours against story length on the detail view', () => {
  const both = { hltbMain: 20, steamPlaytimeMedian: 50, steamPlaytimeSampleSize: 1200, isReleased: true };

  async function renderPage(game: Record<string, unknown>) {
    getGame.mockReturnValue(pricedWishlist(game));
    render(await GameDetailPage({ params: Promise.resolve({ id: '1' }), searchParams: Promise.resolve({}) }));
    if (game.source !== 'lookup') {
      fireEvent.click(screen.getByText('Sources and math'));
      expect(screen.getByTestId('purchase-basis').closest('details')?.open).toBe(true);
    }
    return screen.queryByTestId('playtime-comparison');
  }

  it.each([
    ['above', 50, "Reviewers' median is 30 hours more than the main story", '50 hours', /side content, idle time, multiplayer or repeat play/],
    ['below', 19, "Reviewers' median is 1 hour less than the main story", '19 hours', /before the story is finished/],
    ['equal', 20, "Reviewers' median and the main story match at 20 hours", '20 hours', /does not show that reviewers finished/],
  ] as const)('%s: names the gap, both sources and the sample', async (_kind, median, headline, shown, explanation) => {
    const section = await renderPage({ ...both, steamPlaytimeMedian: median });
    expect(section?.closest('details')?.open).toBe(true);
    expect(screen.getByText(headline)).toBeTruthy();
    expect(screen.getByText(`Reviewers' median: ${shown} (Steam, from 1,200 reviews)`)).toBeTruthy();
    expect(screen.getByText('Main story: 20 hours (HowLongToBeat, cached)')).toBeTruthy();
    expect(section?.textContent).toMatch(explanation);
    expect(section?.textContent).not.toMatch(/replayab|completionist|\d\s*[x×%]/i);
  });

  it('names a main story the user entered', async () => {
    await renderPage({ ...both, hltbManual: true });
    expect(screen.getByText('Main story: 20 hours (entered by you)')).toBeTruthy();
  });

  it('stays the same whichever $/hour basis is selected', async () => {
    const seen: string[] = [];
    const bases: string[] = [];
    for (const playtimeSource of ['auto', 'hltb', 'steam_reviews']) {
      const section = await renderPage({ ...both, playtimeSource });
      seen.push(section?.textContent ?? 'missing');
      bases.push(screen.getByTestId('purchase-basis').textContent ?? '');
      cleanup();
    }
    expect(bases[0]).toContain('50h');
    expect(bases[1]).toContain('20h main story');
    expect(seen[0]).toContain('30 hours more than the main story');
    expect(new Set(seen).size).toBe(1);
  });

  it.each([
    ['a story basis that fell back to the median', { hltbMain: undefined, playtimeSource: 'hltb' }, /^50h$/],
    ['a zero main story', { hltbMain: 0 }, /^50h$/],
    ['a reviews basis that fell back to the story', { steamPlaytimeMedian: undefined, playtimeSource: 'steam_reviews' }, /^20h$/],
    ['a nonpositive median', { steamPlaytimeMedian: 0 }, /^20h$/],
    ['too few reviews', { steamPlaytimeSampleSize: 19 }, /^20h$/],
    ['an unreleased game', { isReleased: false }, /^20h$/],
  ])('shows no comparison for %s and keeps the single figure', async (_case, overrides, tile) => {
    expect(await renderPage({ ...both, ...overrides })).toBeNull();
    expect(screen.queryByText(/than the main story|match at/)).toBeNull();
    expect(screen.getByText(tile)).toBeTruthy();
  });

  it('also compares for a looked-up game that has not been added', async () => {
    expect(await renderPage({ ...both, source: 'lookup', isWishlisted: false })).not.toBeNull();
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
  expect(screen.getByText('No hourly target')).toBeTruthy();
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
  [true, 3 * 24 + 5, 'Price from Dec 12, 2026'],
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
    priceLastUpdated: '2026-12-12',
  });
  render(await GameDetailPage({ params: Promise.resolve({ id: '1' }), searchParams: Promise.resolve({}) }));
  expect(screen.getByRole('heading', { name: 'Price' })).toBeTruthy();
  // Once by the price in the header, once in the badge that opens the price history.
  if (label) expect(screen.getAllByText(label).map(node => node.closest('header') !== null)).toEqual([true, false]);
  else expect(screen.queryByText(/price from|price date unknown/i)).toBeNull();
  expect(screen.getByText(priceIsStale ? 'At $9.99 · Dec 12, 2026' : 'At $9.99')).toBeTruthy();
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

describe('the header of a game that is not owned', () => {
  const known = { bestStore: 'Steam', storeUrl: 'https://example.org', reviewCount: 1200, developer: 'Fixture Workshop', releaseDate: '2026-01-05' };
  const earlyAccess = { isEarlyAccess: true, metadataLastUpdated: '2026-12-12T00:00:00.000Z' };
  async function open(overrides: Record<string, unknown> = {}) {
    getGame.mockReturnValue(pricedWishlist({ ...known, ...overrides }));
    return render(await GameDetailPage({ params: Promise.resolve({ id: '1' }), searchParams: Promise.resolve({}) })).container;
  }
  const header = (container: HTMLElement) => container.querySelector('header')!;
  const about = () => screen.queryByRole('heading', { name: 'About' })?.closest('section')?.textContent;

  const sampled = { steamPlaytimeMedian: 68.7, steamPlaytimeSampleSize: 214 };

  it('says in the one line of reviews what half of the recent reviewers played', async () => {
    expect(header(await open(sampled)).textContent)
      .toBe('Priced wishlistPrice$24Steam90% positive, 1,200 Steam reviews, half of recent reviewers played 68 hours or more');
  });

  it.each([
    ['a priced game', {}, 'Priced wishlistPrice$24Steam90% positive, 1,200 Steam reviews'],
    ['Early Access', earlyAccess, 'Priced wishlistPrice$24SteamEarly Access90% positive, 1,200 Steam reviews'],
    ['a free game', { currentPrice: 0 }, 'Priced wishlistPrice$0.00Steam90% positive, 1,200 Steam reviews'],
    ['no data', { currentPrice: undefined, bestStore: undefined, reviewScore: undefined, reviewCount: undefined },
      'Priced wishlistNo price dataNo reviews'],
  ])('is the art, the title, the price with its store and one line of reviews: %s', async (_case, overrides, text) => {
    const top = header(await open(overrides));
    expect(top.textContent).toBe(text);
    // The art is a row of its own, above all the rest.
    expect(top.firstElementChild).toBe(screen.getByTestId('game-banner'));
    expect(top.firstElementChild?.nextElementSibling?.textContent).toBe(text);
    expect(top.querySelector('button, input, details')).toBeNull();
  });

  it('asks for the wide art of this game, and for none without a Steam app id', async () => {
    expect(header(await open({ steamAppId: 42 })).querySelector('source')?.srcset).toContain(encodeURIComponent('/steam/apps/42/library_hero.jpg'));
    cleanup();
    expect(header(await open({ steamAppId: undefined })).querySelector('source')).toBeNull();
  });

  it('says that a free game has no hourly target in the price history', async () => {
    const container = await open({ currentPrice: 0 });
    const line = screen.getByText('Free — no hourly target applies');
    expect(line.closest('section')?.querySelector('h2')?.textContent).toBe('Price History');
    expect(header(container).contains(line)).toBe(false);
  });

  it('closes the About card with who made it, when, and the Early Access refresh', async () => {
    await open({ ...earlyAccess, description: 'A made-up game.' });
    expect(about()).toBe('AboutA made-up game.DeveloperFixture WorkshopReleased2026-01-05Early Access details refreshed12/12/2026');
  });

  it.each([
    ['only the refresh date of an Early Access game', earlyAccess, 'AboutEarly Access details refreshed12/12/2026'],
    ['only a developer', { developer: 'Fixture Workshop' }, 'AboutDeveloperFixture Workshop'],
    ['nothing', {}, undefined],
    ['a refresh date outside Early Access', { ...earlyAccess, isEarlyAccess: false }, undefined],
  ])('draws the About card for what there is to say: %s', async (_case, overrides, text) => {
    await open({ developer: undefined, releaseDate: undefined, ...overrides });
    expect(about()).toBe(text);
  });

  it.each([
    ['owned', { isOwned: true, source: 'library' }, true],
    ['looked-up', { isWishlisted: false, source: 'lookup' }, false],
  ])('leaves the page of an %s game as it was', async (_case, overrides, priced) => {
    const container = await open({ ...earlyAccess, ...sampled, ...overrides, isWatchlisted: priced });
    expect(container.querySelector('header')).toBeNull();
    expect(container.textContent).not.toMatch(/half of recent reviewers/i);
    expect(screen.queryByTestId('game-banner')).toBeNull();
    expect(container.textContent).toContain('In Early Access — last refreshed 12/12/2026');
    expect(container.textContent).toContain('Fixture Workshop·2026-01-05');
    expect(about()).toBeUndefined();
    expect(screen.queryByRole('heading', { name: 'Pricing' }) !== null).toBe(priced);
    if (!priced) return;
    expect(screen.getByRole('button', { name: 'Auto Deal Alerts Enabled' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove from Watchlist' }).className.split(' ')).toContain('bg-primary');
  });
});

it('decodes stored description entities as plain text, not markup', async () => {
  getGame.mockReturnValue(pricedWishlist({
    description: 'Explore &quot;Orbit&quot; &amp; &lt;b&gt;bright trails&lt;/b&gt;.',
  }));
  const { container } = render(await GameDetailPage({
    params: Promise.resolve({ id: '1' }), searchParams: Promise.resolve({}),
  }));
  expect(screen.getByText('Explore "Orbit" & <b>bright trails</b>.')).toBeTruthy();
  expect(container.querySelector('b')).toBeNull();
});
