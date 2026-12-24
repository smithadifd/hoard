import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../config', () => ({
  getEffectiveConfig: vi.fn(),
}));

vi.mock('../itad/client', () => ({
  getITADClient: vi.fn(),
  getAndResetItadApiCalls: vi.fn().mockReturnValue(0),
}));

vi.mock('../scoring/engine', async () => ({
  ...(await vi.importActual<typeof import('../scoring/engine')>('../scoring/engine')),
  calculateDealScore: vi.fn(),
}));

vi.mock('../db/queries', () => ({
  getGamesForPriceSync: vi.fn(),
  bulkUpdateGameItadIds: vi.fn(),
  insertPriceSnapshot: vi.fn(),
  createSyncLog: vi.fn(),
  completeSyncLog: vi.fn(),
  getFirstUserId: vi.fn(),
  getScoringConfig: vi.fn(),
  setSetting: vi.fn(),
}));

// Mock the dynamic import of alerts
vi.mock('./alerts', () => ({
  checkPriceAlerts: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./releases', () => ({
  checkReleaseStatus: vi.fn().mockResolvedValue(undefined),
}));

import { syncPrices } from './prices';
import { checkPriceAlerts } from './alerts';
import { checkReleaseStatus } from './releases';
import { getEffectiveConfig } from '../config';
import { getITADClient } from '../itad/client';
import { calculateDealScore } from '../scoring/engine';
import {
  getGamesForPriceSync,
  bulkUpdateGameItadIds,
  insertPriceSnapshot,
  createSyncLog,
  completeSyncLog,
  getFirstUserId,
  getScoringConfig,
} from '../db/queries';

const mockGetConfig = vi.mocked(getEffectiveConfig);
const mockGetITADClient = vi.mocked(getITADClient);
const mockCalculateDealScore = vi.mocked(calculateDealScore);
const mockGetGamesForPriceSync = vi.mocked(getGamesForPriceSync);
const mockBulkUpdateItadIds = vi.mocked(bulkUpdateGameItadIds);
const mockInsertPriceSnapshot = vi.mocked(insertPriceSnapshot);
const mockCreateSyncLog = vi.mocked(createSyncLog);
const mockCompleteSyncLog = vi.mocked(completeSyncLog);
const mockGetFirstUserId = vi.mocked(getFirstUserId);
const mockGetScoringConfig = vi.mocked(getScoringConfig);
const mockCheckAlerts = vi.mocked(checkPriceAlerts);
const mockCheckReleases = vi.mocked(checkReleaseStatus);

function makeGame(id: number, steamAppId: number, title: string, itadGameId?: string, overrides?: {
  reviewScore?: number | null;
  hltbMain?: number | null;
  hltbManual?: boolean | null;
  steamPlaytimeMedian?: number | null;
  steamPlaytimeSampleSize?: number | null;
  playtimeSource?: string | null;
  personalInterest?: number | null;
}) {
  return {
    id,
    steamAppId,
    title,
    itadGameId: itadGameId ?? null,
    reviewScore: overrides?.reviewScore ?? null,
    hltbMain: overrides?.hltbMain ?? null,
    hltbManual: overrides?.hltbManual ?? null,
    steamPlaytimeMedian: overrides?.steamPlaytimeMedian ?? null,
    steamPlaytimeSampleSize: overrides?.steamPlaytimeSampleSize ?? null,
    isReleased: null,
    playtimeSource: overrides?.playtimeSource ?? 'hltb',
    personalInterest: overrides?.personalInterest ?? null,
  };
}

function makeOverview(id: string, currentPrice: number, regularPrice: number, options: {
  cut?: number;
  storeName?: string;
  historicalLow?: number;
  url?: string;
  gameUrl?: string;
} = {}) {
  return {
    id,
    current: {
      price: { amount: currentPrice, currency: 'USD' },
      regular: { amount: regularPrice, currency: 'USD' },
      cut: options.cut ?? Math.round((1 - currentPrice / regularPrice) * 100),
      shop: { name: options.storeName ?? 'Steam' },
      url: options.url,
    },
    lowest: options.historicalLow !== undefined
      ? { price: { amount: options.historicalLow, currency: 'USD' } }
      : undefined,
    urls: { game: options.gameUrl },
  };
}

function makeMockITADClient(overrides: Record<string, unknown> = {}) {
  return {
    lookupBySteamAppIds: vi.fn().mockResolvedValue(new Map()),
    getOverview: vi.fn().mockResolvedValue([]),
    ...overrides,
  } as unknown as ReturnType<typeof getITADClient>;
}

describe('syncPrices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateSyncLog.mockReturnValue(42);
    mockInsertPriceSnapshot.mockReturnValue('stored');
    mockGetFirstUserId.mockReturnValue('user-1');
    mockGetConfig.mockReturnValue({
      itadApiKey: 'test-itad-key',
    } as ReturnType<typeof getEffectiveConfig>);
    mockCalculateDealScore.mockReturnValue({
      overall: 75,
      priceScore: 80,
      reviewScore: 70,
      valueScore: 60,
      interestScore: 50,
    } as ReturnType<typeof calculateDealScore>);
    mockGetScoringConfig.mockReturnValue({
      weights: { priceWeight: 0.30, reviewWeight: 0.25, valueWeight: 0.25, interestWeight: 0.20 },
      thresholds: { maxDollarsPerHour: { overwhelminglyPositive: 4, veryPositive: 3, positive: 2, mixed: 1.5, negative: 1 } },
    } as ReturnType<typeof getScoringConfig>);
  });

  it('throws when ITAD API key is not configured', async () => {
    mockGetConfig.mockReturnValue({
      itadApiKey: '',
    } as ReturnType<typeof getEffectiveConfig>);

    await expect(syncPrices()).rejects.toThrow('ITAD API Key is required');
    expect(mockCreateSyncLog).not.toHaveBeenCalled();
  });

  it('returns early with zero stats when no games need sync', async () => {
    mockGetGamesForPriceSync.mockReturnValue([]);

    const result = await syncPrices();

    expect(result.stats).toEqual({ attempted: 0, succeeded: 0, failed: 0, skipped: 0 });
    expect(mockCompleteSyncLog).toHaveBeenCalledWith(42, 'success', 0, undefined, 0, 0, 0);
  });

  it('resolves missing ITAD IDs before fetching prices', async () => {
    const games = [
      makeGame(1, 440, 'TF2'),      // no itadGameId
      makeGame(2, 570, 'Dota 2', 'dota2'),  // already has itadGameId
    ];
    mockGetGamesForPriceSync.mockReturnValue(games);

    const lookupResult = new Map([[440, 'tf2']]);
    const mockClient = makeMockITADClient({
      lookupBySteamAppIds: vi.fn().mockResolvedValue(lookupResult),
      getOverview: vi.fn().mockResolvedValue([
        makeOverview('tf2', 0, 0, { cut: 0 }),
        makeOverview('dota2', 0, 0, { cut: 0 }),
      ]),
    });
    mockGetITADClient.mockReturnValue(mockClient);

    await syncPrices();

    // Should only look up games without ITAD IDs
    expect(mockClient.lookupBySteamAppIds).toHaveBeenCalledWith(
      [440], expect.any(Function), undefined, undefined, expect.any(Function),
    );
    expect(mockBulkUpdateItadIds).toHaveBeenCalledWith([{ steamAppId: 440, itadGameId: 'tf2' }]);
  });

  it('skips lookup phase when all games already have ITAD IDs', async () => {
    const games = [makeGame(1, 440, 'TF2', 'tf2')];
    mockGetGamesForPriceSync.mockReturnValue(games);

    const mockClient = makeMockITADClient({
      getOverview: vi.fn().mockResolvedValue([makeOverview('tf2', 9.99, 19.99)]),
    });
    mockGetITADClient.mockReturnValue(mockClient);

    await syncPrices();

    expect(mockClient.lookupBySteamAppIds).not.toHaveBeenCalled();
    expect(mockBulkUpdateItadIds).not.toHaveBeenCalled();
  });

  it('inserts price snapshots for games with valid price data', async () => {
    const games = [makeGame(1, 440, 'TF2', 'tf2')];
    mockGetGamesForPriceSync.mockReturnValue(games);

    const mockClient = makeMockITADClient({
      getOverview: vi.fn().mockResolvedValue([
        makeOverview('tf2', 9.99, 19.99, {
          historicalLow: 4.99,
          storeName: 'Steam',
          cut: 50,
          url: 'https://store.steam/app/440',
        }),
      ]),
    });
    mockGetITADClient.mockReturnValue(mockClient);

    const result = await syncPrices();

    expect(mockInsertPriceSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        gameId: 1,
        store: 'Steam',
        priceCurrent: 9.99,
        priceRegular: 19.99,
        discountPercent: 50,
        currency: 'USD',
        isHistoricalLow: false,
        historicalLowPrice: 4.99,
        dealScore: 75,
        fetchedItadId: 'tf2',
      })
    );
    expect(result.stats.succeeded).toBe(1);
    expect(result.stats.attempted).toBe(1);
  });

  it('scores a median-only game off the Steam review median, and an HLTB game off HLTB', async () => {
    mockGetGamesForPriceSync.mockReturnValue([
      makeGame(1, 440, 'Median only', 'median', { steamPlaytimeMedian: 30 }),
      makeGame(2, 441, 'Has HLTB', 'hltb', { hltbMain: 12, steamPlaytimeMedian: 30 }),
    ]);
    mockGetITADClient.mockReturnValue(makeMockITADClient({
      getOverview: vi.fn().mockResolvedValue([
        makeOverview('median', 10, 20, { historicalLow: 5 }),
        makeOverview('hltb', 10, 20, { historicalLow: 5 }),
      ]),
    }));

    await syncPrices();

    expect(mockCalculateDealScore.mock.calls[0][0].hltbMainHours).toBe(30);
    expect(mockCalculateDealScore.mock.calls[1][0].hltbMainHours).toBe(12);
  });

  it('Y1: scores each row on its own basis: legacy story-first, explicit Steam, and automatic', async () => {
    const both = { hltbMain: 20, steamPlaytimeMedian: 50, steamPlaytimeSampleSize: 120 };
    mockGetGamesForPriceSync.mockReturnValue([
      makeGame(1, 440, 'Legacy', 'legacy', { ...both, playtimeSource: 'hltb' }),
      makeGame(2, 441, 'Steam choice', 'steam', { ...both, playtimeSource: 'steam_reviews' }),
      makeGame(3, 442, 'Automatic', 'auto', { ...both, playtimeSource: 'auto' }),
    ]);
    mockGetITADClient.mockReturnValue(makeMockITADClient({
      getOverview: vi.fn().mockResolvedValue([
        makeOverview('legacy', 10, 20, { historicalLow: 5 }),
        makeOverview('steam', 10, 20, { historicalLow: 5 }),
        makeOverview('auto', 10, 20, { historicalLow: 5 }),
      ]),
    }));

    await syncPrices();

    expect(mockCalculateDealScore.mock.calls.map((call) => call[0].hltbMainHours)).toEqual([20, 50, 50]);
  });

  it('detects all-time-low prices', async () => {
    const games = [makeGame(1, 440, 'TF2', 'tf2')];
    mockGetGamesForPriceSync.mockReturnValue(games);

    const mockClient = makeMockITADClient({
      getOverview: vi.fn().mockResolvedValue([
        makeOverview('tf2', 4.99, 19.99, { historicalLow: 4.99 }),
      ]),
    });
    mockGetITADClient.mockReturnValue(mockClient);

    await syncPrices();

    expect(mockInsertPriceSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ isHistoricalLow: true })
    );
  });

  it('detects below-ATL prices as historical low', async () => {
    const games = [makeGame(1, 440, 'TF2', 'tf2')];
    mockGetGamesForPriceSync.mockReturnValue(games);

    const mockClient = makeMockITADClient({
      getOverview: vi.fn().mockResolvedValue([
        makeOverview('tf2', 3.99, 19.99, { historicalLow: 4.99 }),
      ]),
    });
    mockGetITADClient.mockReturnValue(mockClient);

    await syncPrices();

    expect(mockInsertPriceSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ isHistoricalLow: true })
    );
  });

  it('skips games with no price data (currentPrice undefined)', async () => {
    const games = [makeGame(1, 440, 'TF2', 'tf2')];
    mockGetGamesForPriceSync.mockReturnValue(games);

    const mockClient = makeMockITADClient({
      getOverview: vi.fn().mockResolvedValue([{
        id: 'tf2',
        current: { price: {}, regular: {}, cut: 0, shop: { name: 'Steam' } },
        lowest: undefined,
        urls: {},
      }]),
    });
    mockGetITADClient.mockReturnValue(mockClient);

    const result = await syncPrices();

    expect(mockInsertPriceSnapshot).not.toHaveBeenCalled();
    expect(result.stats.skipped).toBe(1);
    expect(result.stats.succeeded).toBe(0);
  });

  it('skips foreign-currency deals (regional storefronts) to keep the USD axis honest', async () => {
    const games = [makeGame(1, 440, 'TF2', 'tf2')];
    mockGetGamesForPriceSync.mockReturnValue(games);

    const mockClient = makeMockITADClient({
      getOverview: vi.fn().mockResolvedValue([{
        id: 'tf2',
        // ITAD handed back a GamesPlanet UK GBP deal as the "current" best price.
        current: {
          price: { amount: 31.99, currency: 'GBP' },
          regular: { amount: 44.99, currency: 'GBP' },
          cut: 29,
          shop: { name: 'GamesPlanet UK' },
        },
        lowest: { price: { amount: 31.99, currency: 'GBP' } },
        urls: {},
      }]),
    });
    mockGetITADClient.mockReturnValue(mockClient);

    const result = await syncPrices();

    expect(mockInsertPriceSnapshot).not.toHaveBeenCalled();
    expect(result.stats.skipped).toBe(1);
    expect(result.stats.succeeded).toBe(0);
  });

  it('does not mark isAtATL when the lowest shop is in a foreign currency (phantom ATL bug)', async () => {
    const games = [makeGame(1, 440, 'TF2', 'tf2')];
    mockGetGamesForPriceSync.mockReturnValue(games);

    // current is USD (valid), lowest is GBP (should be ignored).
    // The GBP amount (31.99) happens to be numerically lower than currentPrice (9.99
    // vs 31.99) — but it should NOT trigger an ATL because currencies differ.
    const mockClient = makeMockITADClient({
      getOverview: vi.fn().mockResolvedValue([{
        id: 'tf2',
        current: {
          price: { amount: 9.99, currency: 'USD' },
          regular: { amount: 19.99, currency: 'USD' },
          cut: 50,
          shop: { name: 'Steam' },
        },
        // Foreign-currency lowest — must NOT be used for ATL comparison
        lowest: { price: { amount: 7.99, currency: 'GBP' } },
        urls: { game: 'https://itad.com/game/tf2' },
      }]),
    });
    mockGetITADClient.mockReturnValue(mockClient);

    await syncPrices();

    expect(mockInsertPriceSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        isHistoricalLow: false,
        historicalLowPrice: undefined,
      })
    );
  });

  it('still marks isAtATL when the lowest shop is in USD and currentPrice <= lowest', async () => {
    const games = [makeGame(1, 440, 'TF2', 'tf2')];
    mockGetGamesForPriceSync.mockReturnValue(games);

    const mockClient = makeMockITADClient({
      getOverview: vi.fn().mockResolvedValue([{
        id: 'tf2',
        current: {
          price: { amount: 4.99, currency: 'USD' },
          regular: { amount: 19.99, currency: 'USD' },
          cut: 75,
          shop: { name: 'Steam' },
        },
        lowest: { price: { amount: 4.99, currency: 'USD' } },
        urls: { game: 'https://itad.com/game/tf2' },
      }]),
    });
    mockGetITADClient.mockReturnValue(mockClient);

    await syncPrices();

    expect(mockInsertPriceSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        isHistoricalLow: true,
        historicalLowPrice: 4.99,
      })
    );
  });

  it('returns early when all games fail ITAD ID resolution', async () => {
    const games = [makeGame(1, 440, 'TF2')]; // no itadGameId
    mockGetGamesForPriceSync.mockReturnValue(games);

    const mockClient = makeMockITADClient({
      lookupBySteamAppIds: vi.fn().mockResolvedValue(new Map()), // no results
      getOverview: vi.fn().mockResolvedValue([]),
    });
    mockGetITADClient.mockReturnValue(mockClient);

    const result = await syncPrices();

    // itadToGame will be empty, so early return
    expect(result.stats).toEqual({ attempted: 0, succeeded: 0, failed: 0, skipped: 0 });
  });

  /** Every lookup of `failing` fails; ITAD knows no other game either. */
  const failLookupsOf = (...failing: number[]) => makeMockITADClient({
    lookupBySteamAppIds: vi.fn(async (ids: number[], _progress, _signal, _titles, onFailedLookup?: (id: number) => void) => {
      for (const id of ids) if (failing.includes(id)) onFailedLookup?.(id);
      return new Map();
    }),
    getOverview: vi.fn(async (ids: string[]) => ids.map((id) => makeOverview(id, 9.99, 19.99))),
  });

  it('logs partial when every lookup failed and no game has a link', async () => {
    mockGetGamesForPriceSync.mockReturnValue([makeGame(1, 440, 'Unlinked A'), makeGame(2, 441, 'Unlinked B')]);
    mockGetITADClient.mockReturnValue(failLookupsOf(440, 441));

    const result = await syncPrices();

    expect(result.stats).toEqual({ attempted: 2, succeeded: 0, failed: 2, skipped: 0 });
    expect(mockCompleteSyncLog).toHaveBeenCalledExactlyOnceWith(42, 'partial', 0, undefined, 2, 2, 0);
  });

  it.each([
    ['success when as many lookups failed as games were priced', 1, 'success'],
    ['partial when more lookups failed than games were priced', 2, 'partial'],
  ] as const)('logs %s', async (_case, failed, status) => {
    mockGetGamesForPriceSync.mockReturnValue([
      makeGame(1, 440, 'Linked', 'linked-entry'), makeGame(2, 441, 'Unlinked A'), makeGame(3, 442, 'Unlinked B'),
    ]);
    mockGetITADClient.mockReturnValue(failLookupsOf(...[441, 442].slice(0, failed)));

    const result = await syncPrices();

    expect(result.stats).toEqual({ attempted: 1 + failed, succeeded: 1, failed, skipped: 0 });
    expect(mockCompleteSyncLog).toHaveBeenCalledExactlyOnceWith(42, status, 1, undefined, 1 + failed, failed, 0);
  });

  it('handles deal score calculation failure gracefully', async () => {
    const games = [makeGame(1, 440, 'TF2', 'tf2')];
    mockGetGamesForPriceSync.mockReturnValue(games);
    mockCalculateDealScore.mockImplementation(() => { throw new Error('scoring error'); });

    const mockClient = makeMockITADClient({
      getOverview: vi.fn().mockResolvedValue([makeOverview('tf2', 9.99, 19.99)]),
    });
    mockGetITADClient.mockReturnValue(mockClient);

    const result = await syncPrices();

    // Should still insert snapshot with undefined dealScore
    expect(mockInsertPriceSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ dealScore: undefined })
    );
    expect(result.stats.succeeded).toBe(1);
  });

  it('stops processing when AbortSignal is triggered', async () => {
    const controller = new AbortController();
    const games = [
      makeGame(1, 440, 'TF2', 'tf2'),
      makeGame(2, 570, 'Dota 2', 'dota2'),
    ];
    mockGetGamesForPriceSync.mockReturnValue(games);

    mockInsertPriceSnapshot.mockImplementation(() => {
      controller.abort();
      return 'stored';
    });

    const mockClient = makeMockITADClient({
      getOverview: vi.fn().mockResolvedValue([
        makeOverview('tf2', 9.99, 19.99),
        makeOverview('dota2', 4.99, 29.99),
      ]),
    });
    mockGetITADClient.mockReturnValue(mockClient);

    const result = await syncPrices(undefined, controller.signal);

    expect(result.stats.succeeded).toBe(1);
  });

  it('calls onProgress during processing', async () => {
    const games = [makeGame(1, 440, 'TF2', 'tf2')];
    mockGetGamesForPriceSync.mockReturnValue(games);

    const mockClient = makeMockITADClient({
      getOverview: vi.fn().mockResolvedValue([makeOverview('tf2', 9.99, 19.99)]),
    });
    mockGetITADClient.mockReturnValue(mockClient);

    const onProgress = vi.fn();
    await syncPrices(onProgress);

    expect(onProgress).toHaveBeenCalledWith(1, 1, { gameName: 'TF2' });
  });

  it('chains alert checking after successful price sync', async () => {
    const games = [makeGame(1, 440, 'TF2', 'tf2')];
    mockGetGamesForPriceSync.mockReturnValue(games);

    const mockClient = makeMockITADClient({
      getOverview: vi.fn().mockResolvedValue([makeOverview('tf2', 9.99, 19.99)]),
    });
    mockGetITADClient.mockReturnValue(mockClient);

    await syncPrices();

    // Alert check is dynamically imported — verify it doesn't throw
    // (the mock above makes checkPriceAlerts a no-op)
    expect(mockCompleteSyncLog).toHaveBeenCalledWith(42, 'success', 1, undefined, 1, 0, 0);
  });

  it('propagates ITAD API errors and logs sync failure', async () => {
    const games = [makeGame(1, 440, 'TF2', 'tf2')];
    mockGetGamesForPriceSync.mockReturnValue(games);

    mockGetITADClient.mockReturnValue(makeMockITADClient({
      getOverview: vi.fn().mockRejectedValue(new Error('ITAD rate limited')),
    }));

    await expect(syncPrices()).rejects.toThrow('ITAD rate limited');
    expect(mockCompleteSyncLog).toHaveBeenCalledWith(42, 'error', 0, 'ITAD rate limited', undefined, undefined, 0);
  });

  it('uses "Best Price" as default store when shop name is missing', async () => {
    const games = [makeGame(1, 440, 'TF2', 'tf2')];
    mockGetGamesForPriceSync.mockReturnValue(games);

    const mockClient = makeMockITADClient({
      getOverview: vi.fn().mockResolvedValue([{
        id: 'tf2',
        current: {
          price: { amount: 9.99, currency: 'USD' },
          regular: { amount: 19.99, currency: 'USD' },
          cut: 50,
          shop: {},
          url: undefined,
        },
        lowest: undefined,
        urls: { game: 'https://itad.com/game/tf2' },
      }]),
    });
    mockGetITADClient.mockReturnValue(mockClient);

    await syncPrices();

    expect(mockInsertPriceSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        store: 'Best Price',
        url: 'https://itad.com/game/tf2',
      })
    );
  });

  it('does not include source=lookup games that getGamesForPriceSync excludes', async () => {
    // getGamesForPriceSync uses INNER JOIN user_games, so source='lookup' games
    // with no user_games row will never appear in its results.
    // This test verifies that syncPrices only processes what the query returns —
    // if getGamesForPriceSync returns nothing (as it would for a lookup-only game),
    // no price snapshots are inserted.
    mockGetGamesForPriceSync.mockReturnValue([]); // simulates no user-linked games

    const result = await syncPrices();

    expect(result.stats.attempted).toBe(0);
    expect(mockInsertPriceSnapshot).not.toHaveBeenCalled();
  });

  describe('release check', () => {
    const noStats = { attempted: 0, succeeded: 0, failed: 0, skipped: 0 };
    // The two runs that return before any price is fetched.
    const earlyReturns: Array<[string, ReturnType<typeof makeGame>[]]> = [
      ['no game to price', []],
      ['no game linked', [makeGame(1, 4242, 'Paper Lanterns')]],
    ];

    beforeEach(() => {
      mockGetITADClient.mockReturnValue(makeMockITADClient());
    });

    it.each(earlyReturns)('runs once with %s, without the alert check', async (_case, followed) => {
      mockGetGamesForPriceSync.mockReturnValue(followed);

      await syncPrices();

      expect(mockCheckReleases).toHaveBeenCalledTimes(1);
      expect(mockCheckAlerts).not.toHaveBeenCalled();
    });

    it('runs exactly once on a full run', async () => {
      mockGetGamesForPriceSync.mockReturnValue([makeGame(1, 4242, 'Paper Lanterns', 'lanterns')]);
      mockGetITADClient.mockReturnValue(makeMockITADClient({
        getOverview: vi.fn().mockResolvedValue([makeOverview('lanterns', 9.99, 19.99)]),
      }));

      await syncPrices();

      expect(mockCheckReleases).toHaveBeenCalledTimes(1);
    });

    it.each(earlyReturns)('does not fail the run when it throws with %s', async (_case, followed) => {
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
      mockGetGamesForPriceSync.mockReturnValue(followed);
      mockCheckReleases.mockRejectedValueOnce(new Error('release check broke'));

      const result = await syncPrices();

      expect(result.stats).toEqual(noStats);
      expect(result.syncLogId).toBe(42);
      expect(mockCompleteSyncLog).toHaveBeenCalledTimes(1);
      expect(mockCompleteSyncLog).toHaveBeenCalledWith(42, 'success', 0, undefined, 0, 0, 0);
      errorLog.mockRestore();
    });
  });
});
