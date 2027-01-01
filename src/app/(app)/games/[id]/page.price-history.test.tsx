// @vitest-environment jsdom
import type { PropsWithChildren } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// The page with its real price-history provider, chart and no-price card; only the
// network, the router, the chart drawing and unrelated cards are replaced.
const { getGame, refresh } = vi.hoisted(() => ({ getGame: vi.fn(), refresh: vi.fn() }));
vi.mock('@/lib/auth-helpers', () => ({ getSession: async () => ({ user: { id: 'default' } }) }));
vi.mock('@/lib/db/queries', () => ({
  getEnrichedGameById: getGame,
  getPriceAlertForGame: () => ({ targetPrice: 20, isActive: true, notifyOnThreshold: true }),
  getSetting: () => null,
  getScoringConfig: () => ({
    weights: { priceWeight: 0.3, reviewWeight: 0.25, valueWeight: 0.25, interestWeight: 0.2 },
    thresholds: {
      maxDollarsPerHour: { overwhelminglyPositive: 4, veryPositive: 3, positive: 2, mixed: 1, negative: 0.5 },
    },
  }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh }),
  notFound: () => { throw new Error('not found'); },
  redirect: () => { throw new Error('redirect'); },
}));
vi.mock('@/components/games/SteamPlaytimeAutoFetch', () => ({ SteamPlaytimeAutoFetch: () => null }));
vi.mock('@/components/games/ITADOverviewCard', () => ({ ITADOverviewCard: () => null }));
vi.mock('@/components/games/GameImage', () => ({ GameImage: () => null }));
vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: PropsWithChildren) => <>{children}</>,
  AreaChart: ({ children }: PropsWithChildren) => <div data-testid="chart">{children}</div>,
  Area: () => null,
  XAxis: () => null,
  YAxis: () => null,
  Tooltip: () => null,
  ReferenceLine: () => null,
  CartesianGrid: () => null,
}));

import GameDetailPage from './page';

const ENSURE = '/api/games/1/prices/ensure-history';
const READ = '/api/games/1/prices?limit=5000';
const NO_HISTORY = 'IsThereAnyDeal has no price history for this game yet.';

let ensureReply: Record<string, unknown>;
const fetchMock = vi.fn();

const unpriced = {
  id: 1,
  steamAppId: 1,
  title: 'A game',
  source: 'library',
  genres: [],
  tags: [],
  isOwned: true,
  isWishlisted: false,
  isWatchlisted: false,
  playtimeMinutes: 0,
  personalInterest: 3,
};
const priced = { ...unpriced, currentPrice: 9.99, regularPrice: 19.99, discountPercent: 50, historicalLow: 9.99 };
const lookedUp = { ...unpriced, source: 'lookup', isOwned: false };

const row = (snapshotDate: string) => ({
  snapshotDate, priceCurrent: 9.99, priceRegular: 19.99, historicalLowPrice: null, store: 'Steam', discountPercent: 50,
});

const counts = () => ({
  ensure: fetchMock.mock.calls.filter(([url]) => url === ENSURE).length,
  reads: fetchMock.mock.calls.filter(([url]) => url === READ).length,
  refreshes: refresh.mock.calls.length,
});

async function pageFor(game: Record<string, unknown>) {
  getGame.mockReturnValue(game);
  return GameDetailPage({ params: Promise.resolve({ id: '1' }), searchParams: Promise.resolve({}) });
}
async function settle() {
  await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
}
function sectionOf(heading: string): HTMLElement {
  const section = screen.getByRole('heading', { name: heading }).closest('section');
  if (!section) throw new Error(`"${heading}" is not in a section`);
  return section;
}

beforeEach(() => {
  vi.clearAllMocks();
  ensureReply = { status: 'already-backfilled', itadLinked: true, missCount: 0 };
  fetchMock.mockImplementation(async (url: string) => {
    if (url === ENSURE) return Response.json({ data: ensureReply });
    if (url === READ) return Response.json({ data: [row('2026-12-02'), row('2026-12-01')] });
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('keeps the watch-only price edit and history provider through the first offer', async () => {
  ensureReply = { status: 'backfilled', inserted: 2, events: 2, itadLinked: true, missCount: 0 };
  const watched = { ...lookedUp, isWatchlisted: true };
  const view = render(await pageFor(watched));
  await settle();
  const input = screen.getByPlaceholderText('No price target') as HTMLInputElement;
  expect(input.value).toBe('20.00');
  fireEvent.change(input, { target: { value: '18.75' } });
  expect(screen.queryByRole('heading', { name: 'Pricing' })).toBeNull();
  expect(input.compareDocumentPosition(sectionOf('Price History')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  view.rerender(await pageFor({ ...watched, currentPrice: 24, historicalLow: 20, regularPrice: 30 }));
  await settle();
  expect(screen.getByPlaceholderText('No price target')).toBe(input);
  expect(input.value).toBe('18.75');
  const order = [sectionOf('Pricing'), input, screen.getByTestId('chart'), sectionOf('Hours')];
  for (let i = 1; i < order.length; i++) {
    expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
  expect(screen.getByLabelText(/Price alert at [$]20.00 or less/)).toBeTruthy();
  expect(counts()).toEqual({ ensure: 1, reads: 1, refreshes: 1 });
});

it('fetches once when the refresh it asked for brings the first price and the Pricing card', async () => {
  ensureReply = { status: 'backfilled', inserted: 2, events: 2, itadLinked: true, missCount: 0 };
  const view = render(await pageFor(unpriced));
  await settle();
  expect(screen.queryByRole('heading', { name: 'Pricing' })).toBeNull();
  expect(counts()).toEqual({ ensure: 1, reads: 0, refreshes: 1 });

  view.rerender(await pageFor(priced));
  await settle();
  expect(within(sectionOf('Pricing')).getByTestId('chart')).toBeTruthy();
  expect(counts()).toEqual({ ensure: 1, reads: 1, refreshes: 1 });

  view.rerender(await pageFor(priced));
  await settle();
  expect(counts()).toEqual({ ensure: 1, reads: 1, refreshes: 1 });
});

it('keeps the chart inside the Pricing card for a priced library game, with no card of its own', async () => {
  render(await pageFor(priced));
  await settle();
  const pricing = sectionOf('Pricing');
  expect(within(pricing).getByTestId('chart')).toBeTruthy();
  expect(screen.getAllByRole('heading', { name: 'Price History' })).toHaveLength(1);
  expect(sectionOf('Price History')).toBe(pricing);
});

it('keeps the Price History card with the chart for a looked-up game', async () => {
  render(await pageFor(lookedUp));
  await settle();
  expect(screen.queryByRole('heading', { name: 'Pricing' })).toBeNull();
  expect(within(sectionOf('Price History')).getByTestId('chart')).toBeTruthy();
});

it('shows a small Price History card, and reads no prices, for a library game with no price', async () => {
  render(await pageFor(unpriced));
  await settle();
  expect(screen.queryByRole('heading', { name: 'Pricing' })).toBeNull();
  const card = sectionOf('Price History');
  expect(within(card).getByText(NO_HISTORY)).toBeTruthy();
  expect(within(card).getByRole('button', { name: 'Check again' })).toBeTruthy();
  expect(counts()).toEqual({ ensure: 1, reads: 0, refreshes: 0 });
});
