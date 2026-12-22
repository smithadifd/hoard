// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, seedGame, seedPriceSnapshot, seedUserGame, type TestDb } from '@/lib/db/test-helpers';
import { games, priceSnapshots } from '@/lib/db/schema';

// A real price check, then the real page, on one in-memory database. Only the
// provider, the chained jobs, the session and unrelated cards are replaced.
let db: TestDb;
vi.mock('@/lib/db/index', async () => ({
  getDb: () => db,
  schema: await vi.importActual('@/lib/db/schema'),
}));
vi.mock('@/lib/config', async () => ({
  ...(await vi.importActual<typeof import('@/lib/config')>('@/lib/config')),
  getEffectiveConfig: () => ({ itadApiKey: 'test-key' }),
}));
vi.mock('@/lib/sync/alerts', () => ({ checkPriceAlerts: async () => undefined }));
vi.mock('@/lib/sync/releases', () => ({ checkReleaseStatus: async () => undefined }));

const { getOverview, lookupBySteamAppIds } = vi.hoisted(() => ({ getOverview: vi.fn(), lookupBySteamAppIds: vi.fn() }));
vi.mock('@/lib/itad/client', () => ({
  getITADClient: () => ({ getOverview, lookupBySteamAppIds }),
  getAndResetItadApiCalls: () => 0,
}));

vi.mock('@/lib/auth-helpers', () => ({ getSession: async () => ({ user: { id: 'default' } }) }));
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
vi.mock('@/components/games/GameUserControls', () => ({ GameUserControls: () => null }));
vi.mock('@/components/games/GameImage', () => ({ GameImage: () => null }));

import { syncPrices } from '@/lib/sync/prices';
import GameDetailPage from './page';

const ANY_NOTE = /checked daily/i;
const LAST_PRICE = '2026-04-20';

const offer = (id: string, currency: string) => ({
  id,
  current: { price: { amount: 15, currency }, regular: { amount: 20, currency }, cut: 25, shop: { id: 61, name: 'Steam' } },
  urls: {},
});

/** What ITAD answers, by its own id. An id not listed gets no answer. */
let answers: Record<string, unknown>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-06-20T12:00:00Z'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  db = createTestDb();
  answers = { 'live-entry': offer('live-entry', 'USD') };
  getOverview.mockReset().mockImplementation(async (ids: string[]) => ids.flatMap((id) => answers[id] ?? []));
  lookupBySteamAppIds.mockReset().mockResolvedValue(new Map());
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function openPage(id: number) {
  render(await GameDetailPage({ params: Promise.resolve({ id: String(id) }), searchParams: Promise.resolve({}) }));
}

describe('a followed game with a price on one day and then silence', () => {
  let quiet: number;

  beforeEach(() => {
    quiet = seedGame(db, { steamAppId: 4242, title: 'Quiet Game', itadGameId: 'quiet-entry', isReleased: true });
    const live = seedGame(db, { steamAppId: 4243, title: 'Ordinary Game', itadGameId: 'live-entry', isReleased: true });
    for (const id of [quiet, live]) {
      seedUserGame(db, id, { isWishlisted: true });
      seedPriceSnapshot(db, id, { snapshotDate: LAST_PRICE });
    }
  });

  const priceDays = () =>
    db.select({ day: priceSnapshots.snapshotDate }).from(priceSnapshots)
      .where(eq(priceSnapshots.gameId, quiet)).all().map(({ day }) => day).sort();

  it('is linked again and priced when its stored id no longer answers', async () => {
    answers['current-entry'] = offer('current-entry', 'USD');
    lookupBySteamAppIds.mockResolvedValue(new Map([[4242, 'current-entry']]));

    await syncPrices(undefined, undefined, 'default');

    expect(db.select({ link: games.itadGameId }).from(games).where(eq(games.id, quiet)).get()?.link).toBe('current-entry');
    expect(priceDays()).toEqual([LAST_PRICE, '2026-06-20']);
    await openPage(quiet);
    expect(screen.queryByText(ANY_NOTE)).toBeNull();
  });

  it.each([
    ['with no current price', { id: 'quiet-entry', current: null, urls: {} }],
    ['only in another currency', offer('quiet-entry', 'GBP')],
  ])('is counted, and the page says why, when IsThereAnyDeal answers %s', async (_case, answer) => {
    answers['quiet-entry'] = answer;

    const result = await syncPrices(undefined, undefined, 'default');

    expect(result.stats).toEqual({ attempted: 2, succeeded: 1, failed: 0, skipped: 1 });
    expect(result.message).toContain('no usable price 1');
    expect(priceDays()).toEqual([LAST_PRICE]);
    await openPage(quiet);
    expect(screen.getByText(
      'Checked daily, but no new price for 61 days: IsThereAnyDeal has no current US dollar price.',
    )).toBeTruthy();
  });

  it('is not explained by a reason older than its last price, which a cancelled run stored', async () => {
    answers['quiet-entry'] = offer('quiet-entry', 'GBP');
    await syncPrices(undefined, undefined, 'default');

    // The next day the game is priced, and the run is cancelled right after.
    vi.setSystemTime(new Date('2026-06-21T12:00:00Z'));
    answers['quiet-entry'] = offer('quiet-entry', 'USD');
    const controller = new AbortController();
    await syncPrices((_done, _total, detail) => {
      if (detail?.gameName === 'Quiet Game') controller.abort();
    }, controller.signal, 'default');
    expect(priceDays()).toEqual([LAST_PRICE, '2026-06-21']);

    vi.setSystemTime(new Date('2026-07-01T12:00:00Z'));
    await openPage(quiet);
    expect(screen.getByText('Checked daily, but no new price for 10 days.')).toBeTruthy();
  });
});

describe('the page tells the card', () => {
  const open = async (isReleased: boolean, isWishlisted: boolean) => {
    const id = seedGame(db, { steamAppId: 4242, title: 'Unpriced Game', isReleased });
    seedUserGame(db, id, { isOwned: !isWishlisted, isWishlisted });
    await openPage(id);
  };

  it('that a game is not followed', async () => {
    await open(true, false);
    expect(screen.getByText('Not on your wishlist or watchlist, so prices are not checked daily.')).toBeTruthy();
  });

  it('that a followed game is unreleased', async () => {
    await open(false, true);
    expect(screen.queryByText(ANY_NOTE)).toBeNull();
  });

  it('that this is the demo', async () => {
    vi.stubEnv('DEMO_MODE', 'true');
    await open(true, true);
    expect(screen.queryByText(ANY_NOTE)).toBeNull();
  });
});
