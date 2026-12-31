// @vitest-environment jsdom
import type { PropsWithChildren } from 'react';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, seedGame, seedPriceSnapshot, seedUserGame, type TestDb } from '@/lib/db/test-helpers';

// What a reader sees while a game has few prices of its current link: the real page, card
// and deals page over real queries on an in-memory database. Only the network, the
// session, the router, the chart drawing and unrelated cards are replaced.
let db: TestDb;
vi.mock('@/lib/db/index', async () => ({
  getDb: () => db,
  schema: await vi.importActual('@/lib/db/schema'),
}));
vi.mock('@/lib/auth-helpers', () => ({ getSession: async () => ({ user: { id: 'default' } }) }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  usePathname: () => '/deals',
  useSearchParams: () => new URLSearchParams(),
  notFound: () => { throw new Error('not found'); },
  redirect: () => { throw new Error('redirect'); },
}));
vi.mock('@/components/games/SteamPlaytimeAutoFetch', () => ({ SteamPlaytimeAutoFetch: () => null }));
vi.mock('@/components/games/ITADOverviewCard', () => ({ ITADOverviewCard: () => null }));
vi.mock('@/components/games/GameUserControls', () => ({ GameUserControls: () => null }));
vi.mock('@/components/games/GameImage', () => ({ GameImage: () => null }));
vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: PropsWithChildren) => <>{children}</>,
  AreaChart: ({ data }: { data: Array<{ snapshotDate: string }> }) => (
    <div data-testid="chart">{data.map((d) => d.snapshotDate).join(' ')}</div>
  ),
  Area: () => null,
  XAxis: () => null,
  YAxis: () => null,
  Tooltip: () => null,
  ReferenceLine: () => null,
  CartesianGrid: () => null,
}));

import DealsPage from '@/app/(app)/deals/page';
import { GameCard } from '@/components/games/GameCard';
import { getEnrichedGames, getPriceHistory } from '@/lib/db/queries';
import GameDetailPage from './page';

const TITLE = 'Made-up Game';
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
const monthOf = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });

let gameId: number;

beforeEach(() => {
  db = createTestDb();
  gameId = seedGame(db, { steamAppId: 4242, title: TITLE, itadGameId: 'current-entry', isReleased: true });
  seedUserGame(db, gameId, { isWishlisted: true });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/prices/ensure-history')) {
      return Response.json({ data: { status: 'already-backfilled', itadLinked: true, missCount: 0 } });
    }
    if (url.endsWith('/prices?limit=5000')) return Response.json({ data: getPriceHistory(gameId, 5000) });
    throw new Error(`Unexpected request: ${url}`);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const current = (days: number, priceCurrent: number) =>
  seedPriceSnapshot(db, gameId, {
    snapshotDate: ago(days), priceCurrent, priceRegular: 20, isHistoricalLow: true, historicalLowPrice: priceCurrent,
    fetchedItadId: 'current-entry',
  });
/** A cheaper and a dearer price of the link before, one of them today at another store. */
const earlier = () => {
  seedPriceSnapshot(db, gameId, { snapshotDate: ago(60), priceCurrent: 30, fetchedItadId: 'earlier-entry' });
  seedPriceSnapshot(db, gameId, {
    store: 'gog', snapshotDate: ago(0), priceCurrent: 5, isHistoricalLow: true, historicalLowPrice: 5,
    fetchedItadId: 'earlier-entry',
  });
};

async function openPage(): Promise<HTMLElement> {
  const { container } = render(
    await GameDetailPage({ params: Promise.resolve({ id: String(gameId) }), searchParams: Promise.resolve({}) }),
  );
  await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
  return container;
}
const saleLine = (container: HTMLElement) => container.querySelector('[data-recurrence-kind]')?.textContent ?? null;

describe.each([
  ['a newly followed game', () => {}, false],
  ['a game whose link was replaced', earlier, true],
])('the first day of %s', (_name, seedEarlier, hasEarlier) => {
  beforeEach(() => {
    seedEarlier();
    current(0, 10);
  });

  it('the card shows the price and since when it is tracked, and no all-time low as a number', () => {
    const [game] = getEnrichedGames({ view: 'wishlist' }, 1, 24, 'default').games;
    const { container } = render(<GameCard game={game} from="wishlist" />);

    expect(screen.getByText('$10.00')).toBeTruthy();
    expect(saleLine(container)).toBe(`Lowest seen · tracking since ${monthOf(ago(0))}`);
    expect(container.textContent).not.toMatch(/New low|ATL|all-time|Historical low/i);
    expect(container.textContent).not.toContain('$5.00');
  });

  it('the page shows the same line, the ATL badge, the historical low, and a sentence for the chart or the marked earlier prices', async () => {
    const container = await openPage();

    expect(saleLine(container)).toBe(`Lowest seen · tracking since ${monthOf(ago(0))}`);
    expect(screen.getByText('ATL')).toBeTruthy();
    expect(screen.getByText('Historical low: $10.00')).toBeTruthy();
    const button = hasEarlier ? 'Refresh from ITAD' : 'Backfill from ITAD';
    expect((screen.getByRole('button', { name: button }) as HTMLButtonElement).disabled).toBe(false);
    // The earlier price of today is left out: only the one from before the first current day is drawn.
    expect(screen.queryByTestId('chart')?.textContent).toBe(hasEarlier ? `${ago(60)} ${ago(0)}` : undefined);
    expect(screen.queryAllByText(/^Prices before .* come from an earlier IsThereAnyDeal entry/)).toHaveLength(hasEarlier ? 1 : 0);
    expect(screen.queryAllByText('Hoard has prices from only one day for this game.')).toHaveLength(hasEarlier ? 0 : 1);
    expect(container.textContent).not.toMatch(/New low|\$5\.00/);
  });

  it('the deals page does not list it under "New all-time lows"', async () => {
    render(await DealsPage({ searchParams: Promise.resolve({}) }));

    const section = (name: string) => {
      const found = screen.getByRole('heading', { name }).closest('section');
      if (!found) throw new Error(`No section ${name}`);
      return within(found);
    };
    expect(section('New all-time lows').queryByText(TITLE)).toBeNull();
    expect(section('Deepest discounts').getByText(TITLE)).toBeTruthy();
  });
});

describe('the game page after a replaced link', () => {
  it('charts the days of the current link only, from their first date', async () => {
    earlier();
    current(1, 12);
    current(0, 10);

    await openPage();

    expect(screen.getByTestId('chart').textContent).toBe(`${ago(1)} ${ago(0)}`);
    expect(screen.getByText(`Historical data from ${monthOf(ago(1))}`)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Refresh from ITAD' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows no price, and offers to check again, until the new link answers', async () => {
    earlier();

    const container = await openPage();

    expect(screen.queryByRole('heading', { name: 'Pricing' })).toBeNull();
    expect(screen.getByText('IsThereAnyDeal has no price history for this game yet.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Check again' }) as HTMLButtonElement).disabled).toBe(false);
    expect(container.textContent).not.toContain('$5.00');
  });
});
