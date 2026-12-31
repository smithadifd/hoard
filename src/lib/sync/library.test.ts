import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';

let sqlite: Database.Database;
vi.mock('../db', () => ({ getDb: () => ({ $client: sqlite }) }));
beforeEach(() => { sqlite = new Database(':memory:'); });
afterEach(() => sqlite.close());

// Mock external dependencies before importing the module under test
vi.mock('../steam/client', () => ({
  getSteamClient: vi.fn(),
  getAndResetSteamApiCalls: vi.fn().mockReturnValue(0),
}));

vi.mock('../db/queries', () => ({
  upsertGameFromSteam: vi.fn(),
  upsertUserGame: vi.fn(),
  insertPlaytimeSnapshot: vi.fn(),
  createSyncLog: vi.fn(),
  completeSyncLog: vi.fn(),
  getFirstUserId: vi.fn(),
  getExistingGamesByAppIds: vi.fn(),
  getPreOwnershipState: vi.fn(),
  cascadePurchaseCleanup: vi.fn(),
  reconcileOwnership: vi.fn(),
  capturePricePaidSuggestions: vi.fn(),
  capturePurchaseDateSuggestions: vi.fn(),
  countOwnedGames: vi.fn(),
  getSetting: vi.fn(),
}));

vi.mock('../notifications/dispatch', () => ({
  emitNotification: vi.fn(),
}));

vi.mock('./net-new-prices', () => ({
  fetchNetNewPrices: vi.fn(),
}));

import { syncLibrary } from './library';
import { getSteamClient } from '../steam/client';
import type { SteamClient } from '../steam/client';
import {
  upsertGameFromSteam,
  upsertUserGame,
  insertPlaytimeSnapshot,
  createSyncLog,
  completeSyncLog,
  getFirstUserId,
  getExistingGamesByAppIds,
  getPreOwnershipState,
  cascadePurchaseCleanup,
  reconcileOwnership,
  capturePricePaidSuggestions,
  capturePurchaseDateSuggestions,
  countOwnedGames,
  getSetting,
} from '../db/queries';
import { emitNotification } from '../notifications/dispatch';
import { fetchNetNewPrices } from './net-new-prices';

const mockGetSteamClient = vi.mocked(getSteamClient);
const mockUpsertGame = vi.mocked(upsertGameFromSteam);
const mockUpsertUserGame = vi.mocked(upsertUserGame);
const mockInsertSnapshot = vi.mocked(insertPlaytimeSnapshot);
const mockCreateSyncLog = vi.mocked(createSyncLog);
const mockCompleteSyncLog = vi.mocked(completeSyncLog);
const mockGetFirstUserId = vi.mocked(getFirstUserId);
const mockGetExisting = vi.mocked(getExistingGamesByAppIds);
const mockGetPreOwnership = vi.mocked(getPreOwnershipState);
const mockCascadePurchase = vi.mocked(cascadePurchaseCleanup);
const mockReconcile = vi.mocked(reconcileOwnership);
const mockCapture = vi.mocked(capturePricePaidSuggestions);
const mockCaptureDate = vi.mocked(capturePurchaseDateSuggestions);
const mockCountOwned = vi.mocked(countOwnedGames);
const mockGetSetting = vi.mocked(getSetting);
const mockEmit = vi.mocked(emitNotification);
const mockFetchNetNew = vi.mocked(fetchNetNewPrices);

// Each case stubs only the SteamClient methods it actually exercises, so the stub
// never structurally matches the full class. Funnel every stub through this one
// helper rather than casting at each site: the widening then lives in a single
// greppable place, and the mapped-key parameter still rejects a stub naming a
// method SteamClient does not have — which is the drift this file needs to catch.
function asSteamClient(
  stub: { [K in keyof SteamClient]?: unknown },
): ReturnType<typeof getSteamClient> {
  return stub as unknown as ReturnType<typeof getSteamClient>;
}

function makeSteamGame(appid: number, name: string, playtime = 0, recentPlaytime?: number, lastPlayed?: number) {
  return {
    appid,
    name,
    playtime_forever: playtime,
    playtime_2weeks: recentPlaytime,
    rtime_last_played: lastPlayed ?? 0,
    img_icon_url: '',
  };
}

describe('syncLibrary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateSyncLog.mockReturnValue(42);
    mockGetFirstUserId.mockReturnValue('user-1');
    mockUpsertGame.mockReturnValue(1);
    mockGetExisting.mockReturnValue(new Map());
    mockGetPreOwnership.mockReturnValue([]);
    mockReconcile.mockReturnValue(0);
    mockCapture.mockReturnValue([]);
    // Default: library already has owned games (past the initial import), so the
    // net-new price-fetch lane is eligible. Tests that assert first-import behavior
    // override this to 0.
    mockCountOwned.mockReturnValue(5);
    mockFetchNetNew.mockResolvedValue({ snapshotted: 0 });
    mockGetSetting.mockReturnValue(null); // null → suggestions enabled (!== 'false')
    mockEmit.mockResolvedValue({ inAppDelivered: false, discordDelivered: false, inAppStatus: 'suppressed', discordStatus: 'suppressed' });
  });

  it('syncs all games from Steam into the database', async () => {
    const games = [
      makeSteamGame(440, 'Team Fortress 2', 1000),
      makeSteamGame(570, 'Dota 2', 500),
    ];

    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 2, games }),
    }));
    mockUpsertGame.mockReturnValueOnce(10).mockReturnValueOnce(20);

    const result = await syncLibrary();

    expect(mockCreateSyncLog).toHaveBeenCalledWith('steam_library');
    expect(mockUpsertGame).toHaveBeenCalledTimes(2);
    expect(mockUpsertGame).toHaveBeenCalledWith(
      expect.objectContaining({ steamAppId: 440, title: 'Team Fortress 2' })
    );
    expect(mockUpsertUserGame).toHaveBeenCalledTimes(2);
    expect(mockUpsertUserGame).toHaveBeenCalledWith(
      10,
      expect.objectContaining({ isOwned: true, playtimeMinutes: 1000 }),
      'user-1'
    );
    expect(mockCompleteSyncLog).toHaveBeenCalledWith(42, 'success', 2, undefined, 2, 0, 0);
    expect(result.stats).toEqual({ attempted: 2, succeeded: 2, failed: 0, skipped: 0 });
    expect(result.syncLogId).toBe(42);
  });

  it('uses provided userId instead of getFirstUserId', async () => {
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({
        game_count: 1,
        games: [makeSteamGame(440, 'TF2', 100)],
      }),
    }));

    await syncLibrary(undefined, undefined, 'custom-user');

    expect(mockUpsertUserGame).toHaveBeenCalledWith(1, expect.anything(), 'custom-user');
    expect(mockGetFirstUserId).not.toHaveBeenCalled();
  });

  it('calls onProgress for each game processed', async () => {
    const games = [
      makeSteamGame(1, 'Game A'),
      makeSteamGame(2, 'Game B'),
      makeSteamGame(3, 'Game C'),
    ];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 3, games }),
    }));

    const onProgress = vi.fn();
    await syncLibrary(onProgress);

    expect(onProgress).toHaveBeenCalledTimes(3);
    expect(onProgress).toHaveBeenCalledWith(1, 3, { gameName: 'Game A' });
    expect(onProgress).toHaveBeenCalledWith(2, 3, { gameName: 'Game B' });
    expect(onProgress).toHaveBeenCalledWith(3, 3, { gameName: 'Game C' });
  });

  it('stops early when AbortSignal is triggered', async () => {
    const controller = new AbortController();
    const games = [
      makeSteamGame(1, 'Game A'),
      makeSteamGame(2, 'Game B'),
      makeSteamGame(3, 'Game C'),
    ];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 3, games }),
    }));

    // Abort after the first game is processed
    mockUpsertGame.mockImplementation(() => {
      controller.abort();
      return 1;
    });

    const result = await syncLibrary(undefined, controller.signal);

    // Should only process the first game (abort checked at top of loop iteration 2)
    expect(result.stats.succeeded).toBe(1);
    // Cancellation is recorded as 'partial' (never 'success'), with the unprocessed
    // remainder reported as skipped.
    expect(mockCompleteSyncLog).toHaveBeenCalledWith(
      42,
      'partial',
      1,
      'Cancelled after 1 of 3 games',
      3,
      0,
      0,
    );
    expect(result.stats).toEqual({ attempted: 3, succeeded: 1, failed: 0, skipped: 2 });
    // A cancelled run must not reconcile ownership — it never saw the full owned set.
    expect(mockReconcile).not.toHaveBeenCalled();
  });

  it('does NOT run purchase cleanup for precomputed-but-unprocessed games on cancel (bug a)', async () => {
    const controller = new AbortController();
    const games = [
      makeSteamGame(1, 'Processed'),
      makeSteamGame(2, 'Unprocessed'),
      makeSteamGame(3, 'Unprocessed 2'),
    ];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 3, games }),
    }));
    // All three are known games that just flipped wishlist→owned (would be cleaned up).
    mockGetExisting.mockReturnValue(new Map([
      [1, { id: 10, title: 'Processed' }],
      [2, { id: 20, title: 'Unprocessed' }],
      [3, { id: 30, title: 'Unprocessed 2' }],
    ]));
    mockGetPreOwnership.mockReturnValue([
      { gameId: 10, wasOwned: false, wasWishlisted: true },
      { gameId: 20, wasOwned: false, wasWishlisted: true },
      { gameId: 30, wasOwned: false, wasWishlisted: true },
    ]);
    // Abort while processing the first game → only game id 10 is processed.
    mockUpsertGame.mockImplementation(() => {
      controller.abort();
      return 10;
    });

    await syncLibrary(undefined, controller.signal);

    // Cleanup runs ONLY for the processed purchase (id 10), never the precomputed
    // set [10, 20, 30]. On main this asserts fail: cleanup runs over the full set.
    expect(mockCascadePurchase).toHaveBeenCalledTimes(1);
    expect(mockCascadePurchase).toHaveBeenCalledWith([10], 'user-1');
    // And the run is recorded partial, not success.
    expect(mockCompleteSyncLog).toHaveBeenCalledWith(
      42,
      'partial',
      1,
      expect.stringContaining('Cancelled'),
      3,
      0,
      0,
    );
  });

  it('reconciles ownership for a genuine, non-empty owned response (bug b)', async () => {
    const games = [makeSteamGame(440, 'TF2', 100), makeSteamGame(570, 'Dota 2', 50)];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 2, games }),
    }));
    mockUpsertGame.mockReturnValueOnce(10).mockReturnValueOnce(20);
    mockReconcile.mockReturnValue(1); // one previously-owned game absent → unowned

    await syncLibrary();

    // Reconcile is handed exactly the gameIds confirmed owned this run.
    expect(mockReconcile).toHaveBeenCalledTimes(1);
    expect(mockReconcile).toHaveBeenCalledWith([10, 20], 'user-1');
    // A successful, non-cancelled run is still recorded success.
    expect(mockCompleteSyncLog).toHaveBeenCalledWith(42, 'success', 2, undefined, 2, 0, 0);
  });

  it('does NOT reconcile ownership on a transient empty owned response (bug b guard)', async () => {
    // Steam returned a 200 with an empty games array — a hiccup, NOT "you own
    // nothing". Reconciling here would wipe the whole library.
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 0, games: [] }),
    }));

    await syncLibrary();

    expect(mockReconcile).not.toHaveBeenCalled();
    // The sync still completes normally — it just doesn't touch ownership.
    expect(mockCompleteSyncLog).toHaveBeenCalledWith(42, 'success', 0, undefined, 0, 0, 0);
  });

  it('does NOT reconcile a truncated-but-successful owned response (bug b completeness guard)', async () => {
    // Steam claims game_count=5 but only returned 2 games (pagination bug /
    // partial success). Reconciling here would unown the 3 missing REAL games.
    const games = [makeSteamGame(440, 'TF2', 100), makeSteamGame(570, 'Dota 2', 50)];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 5, games }),
    }));
    mockUpsertGame.mockReturnValueOnce(10).mockReturnValueOnce(20);

    await syncLibrary();

    // total (2) < game_count (5) → not provably complete → reconcile skipped.
    expect(mockReconcile).not.toHaveBeenCalled();
    // The upserts still ran; the sync succeeds — it just doesn't mass-unown.
    expect(mockUpsertUserGame).toHaveBeenCalledTimes(2);
    expect(mockCompleteSyncLog).toHaveBeenCalledWith(42, 'success', 2, undefined, 2, 0, 0);
  });

  it('does NOT reconcile when game_count is absent (cannot prove completeness)', async () => {
    // No game_count field → completeness is unprovable → skip rather than trust
    // a possibly-truncated list.
    const games = [makeSteamGame(440, 'TF2', 100)];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ games }),
    }));
    mockUpsertGame.mockReturnValue(10);

    await syncLibrary();

    expect(mockReconcile).not.toHaveBeenCalled();
  });

  it('records lastPlayed when rtime_last_played > 0', async () => {
    const games = [makeSteamGame(440, 'TF2', 100, 10, 1700000000)];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 1, games }),
    }));

    await syncLibrary();

    expect(mockUpsertUserGame).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        lastPlayed: new Date(1700000000 * 1000).toISOString(),
      }),
      'user-1'
    );
  });

  it('sets lastPlayed to undefined when rtime_last_played is 0', async () => {
    const games = [makeSteamGame(440, 'TF2', 100, 10, 0)];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 1, games }),
    }));

    await syncLibrary();

    expect(mockUpsertUserGame).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ lastPlayed: undefined }),
      'user-1'
    );
  });

  it('propagates Steam API errors and logs sync failure', async () => {
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockRejectedValue(new Error('API key is invalid')),
    }));

    await expect(syncLibrary()).rejects.toThrow('API key is invalid');
    expect(mockCompleteSyncLog).toHaveBeenCalledWith(42, 'error', 0, 'API key is invalid', undefined, undefined, 0);
  });

  it('handles non-Error exceptions in catch block', async () => {
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockRejectedValue('string error'),
    }));

    await expect(syncLibrary()).rejects.toBe('string error');
    expect(mockCompleteSyncLog).toHaveBeenCalledWith(42, 'error', 0, 'Unknown error', undefined, undefined, 0);
  });

  it('cascades alerts + wishlist cleanup when a wishlisted game appears in the library', async () => {
    const games = [
      makeSteamGame(440, 'TF2', 100), // newly purchased: was wishlisted, now owned
      makeSteamGame(570, 'Dota 2', 50), // already owned previously
    ];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 2, games }),
    }));
    mockUpsertGame.mockReturnValueOnce(10).mockReturnValueOnce(20);
    mockGetExisting.mockReturnValue(new Map([
      [440, { id: 10, title: 'TF2' }],
      [570, { id: 20, title: 'Dota 2' }],
    ]));
    mockGetPreOwnership.mockReturnValue([
      { gameId: 10, wasOwned: false, wasWishlisted: true },
      { gameId: 20, wasOwned: true, wasWishlisted: false },
    ]);

    await syncLibrary();

    expect(mockCascadePurchase).toHaveBeenCalledTimes(1);
    expect(mockCascadePurchase).toHaveBeenCalledWith([10], 'user-1');
  });

  it('does not cascade when no wishlist→owned transitions occur', async () => {
    const games = [makeSteamGame(570, 'Dota 2', 50)];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 1, games }),
    }));
    mockUpsertGame.mockReturnValue(20);
    mockGetExisting.mockReturnValue(new Map([[570, { id: 20, title: 'Dota 2' }]]));
    mockGetPreOwnership.mockReturnValue([
      { gameId: 20, wasOwned: true, wasWishlisted: false },
    ]);

    await syncLibrary();

    expect(mockCascadePurchase).not.toHaveBeenCalled();
  });

  it('collapses N price-paid captures from one sync into a single digest notification', async () => {
    const games = [makeSteamGame(440, 'TF2', 100), makeSteamGame(570, 'Dota 2', 50)];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 2, games }),
    }));
    mockUpsertGame.mockReturnValueOnce(10).mockReturnValueOnce(20);
    mockGetExisting.mockReturnValue(new Map([
      [440, { id: 10, title: 'TF2' }],
      [570, { id: 20, title: 'Dota 2' }],
    ]));
    mockGetPreOwnership.mockReturnValue([
      { gameId: 10, wasOwned: false, wasWishlisted: true },
      { gameId: 20, wasOwned: false, wasWishlisted: true },
    ]);
    mockCapture.mockReturnValue([
      { gameId: 10, title: 'TF2', suggested: 4.99, asOf: '2026-06-01' },
      { gameId: 20, title: 'Dota 2', suggested: 9.99, asOf: '2026-06-02' },
    ]);

    await syncLibrary();

    // One fan-out for the whole batch — not one per game.
    expect(mockEmit).toHaveBeenCalledTimes(1);
    const event = mockEmit.mock.calls[0][0];
    expect(event.category).toBe('price-paid-suggestion');
    expect(event.inApp?.title).toContain('2 games');
    expect(event.inApp?.metadata).toMatchObject({ count: 2 });
    expect((event.inApp?.metadata as { games: unknown[] }).games).toHaveLength(2);
  });

  it('renders a single price-paid capture naturally (not "1 game")', async () => {
    const games = [makeSteamGame(440, 'TF2', 100)];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 1, games }),
    }));
    mockUpsertGame.mockReturnValue(10);
    mockGetExisting.mockReturnValue(new Map([[440, { id: 10, title: 'TF2' }]]));
    mockGetPreOwnership.mockReturnValue([
      { gameId: 10, wasOwned: false, wasWishlisted: true },
    ]);
    mockCapture.mockReturnValue([
      { gameId: 10, title: 'TF2', suggested: 4.99, asOf: '2026-06-01' },
    ]);

    await syncLibrary();

    expect(mockEmit).toHaveBeenCalledTimes(1);
    const event = mockEmit.mock.calls[0][0];
    expect(event.inApp?.title).toBe('Confirm what you paid for TF2');
    expect(event.inApp?.title).not.toContain('1 game');
    expect(event.inApp?.link).toBe('/games/10');
  });

  it('does not notify when no price-paid suggestions are captured', async () => {
    const games = [makeSteamGame(570, 'Dota 2', 50)];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 1, games }),
    }));
    mockUpsertGame.mockReturnValue(20);
    mockGetExisting.mockReturnValue(new Map([[570, { id: 20, title: 'Dota 2' }]]));
    mockGetPreOwnership.mockReturnValue([
      { gameId: 20, wasOwned: false, wasWishlisted: true },
    ]);
    mockCapture.mockReturnValue([]);

    await syncLibrary();

    expect(mockEmit).not.toHaveBeenCalled();
  });

  it('fetches ITAD prices for a net-new owned add that was never wishlisted, then captures a suggestion', async () => {
    // A brand-new game (not in `existing`, no prior row) added straight as owned.
    const games = [makeSteamGame(999, 'New Purchase', 120)];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 1, games }),
    }));
    mockUpsertGame.mockReturnValue(77);
    mockGetExisting.mockReturnValue(new Map()); // never seen before
    mockGetPreOwnership.mockReturnValue([]); // no prior row
    mockFetchNetNew.mockResolvedValue({ snapshotted: 1 });
    mockCapture.mockReturnValue([
      { gameId: 77, title: 'New Purchase', suggested: 19.99, asOf: '2026-07-01' },
    ]);

    await syncLibrary();

    // Net-new lane fetched a price for the new owned add...
    expect(mockFetchNetNew).toHaveBeenCalledWith([77]);
    // ...then captured a suggestion off the fresh snapshot...
    expect(mockCapture).toHaveBeenCalledWith([77], 'user-1');
    // ...and surfaced the nudge.
    expect(mockEmit).toHaveBeenCalledTimes(1);
    expect(mockEmit.mock.calls[0][0].inApp?.title).toBe('Confirm what you paid for New Purchase');
  });

  it('does NOT fetch net-new prices on the first library import (no prior owned games)', async () => {
    mockCountOwned.mockReturnValue(0); // initial import — drain owns this
    const games = [makeSteamGame(999, 'New Purchase', 120)];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 1, games }),
    }));
    mockUpsertGame.mockReturnValue(77);
    mockGetExisting.mockReturnValue(new Map());
    mockGetPreOwnership.mockReturnValue([]);

    await syncLibrary();

    expect(mockFetchNetNew).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it('does NOT run the net-new lane for a game that was previously wishlisted', async () => {
    // Wishlisted-then-owned goes through the existing purchase lane, not net-new.
    const games = [makeSteamGame(440, 'TF2', 100)];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 1, games }),
    }));
    mockUpsertGame.mockReturnValue(10);
    mockGetExisting.mockReturnValue(new Map([[440, { id: 10, title: 'TF2' }]]));
    mockGetPreOwnership.mockReturnValue([
      { gameId: 10, wasOwned: false, wasWishlisted: true },
    ]);

    await syncLibrary();

    expect(mockFetchNetNew).not.toHaveBeenCalled();
  });

  it('skips the net-new capture when the ITAD fetch yields no snapshot (honest boundary)', async () => {
    const games = [makeSteamGame(999, 'Obscure Game', 30)];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 1, games }),
    }));
    mockUpsertGame.mockReturnValue(88);
    mockGetExisting.mockReturnValue(new Map());
    mockGetPreOwnership.mockReturnValue([]);
    mockFetchNetNew.mockResolvedValue({ snapshotted: 0 }); // no price found

    await syncLibrary();

    expect(mockFetchNetNew).toHaveBeenCalledWith([88]);
    // No snapshot → no capture → no nudge (never fabricate a number).
    expect(mockCapture).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it('does not run the net-new lane when suggestions are disabled', async () => {
    mockGetSetting.mockReturnValue('false'); // master opt-out
    const games = [makeSteamGame(999, 'New Purchase', 120)];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 1, games }),
    }));
    mockUpsertGame.mockReturnValue(77);
    mockGetExisting.mockReturnValue(new Map());
    mockGetPreOwnership.mockReturnValue([]);

    await syncLibrary();

    expect(mockFetchNetNew).not.toHaveBeenCalled();
  });

  it('suggests a purchase date for a wishlist→owned purchase', async () => {
    const games = [makeSteamGame(440, 'TF2', 100)];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 1, games }),
    }));
    mockUpsertGame.mockReturnValue(10);
    mockGetExisting.mockReturnValue(new Map([[440, { id: 10, title: 'TF2' }]]));
    mockGetPreOwnership.mockReturnValue([{ gameId: 10, wasOwned: false, wasWishlisted: true }]);

    await syncLibrary();

    expect(mockCaptureDate).toHaveBeenCalledWith([10], 'user-1');
  });

  it('suggests a purchase date for a net-new owned add even when ITAD finds no price', async () => {
    const games = [makeSteamGame(999, 'Obscure Game', 30)];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 1, games }),
    }));
    mockUpsertGame.mockReturnValue(88);
    mockGetExisting.mockReturnValue(new Map());
    mockGetPreOwnership.mockReturnValue([]);
    mockFetchNetNew.mockResolvedValue({ snapshotted: 0 });

    await syncLibrary();

    expect(mockCaptureDate).toHaveBeenCalledWith([88], 'user-1');
  });

  it('does not suggest purchase dates when suggestions are disabled', async () => {
    mockGetSetting.mockReturnValue('false');
    const games = [makeSteamGame(440, 'TF2', 100)];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 1, games }),
    }));
    mockUpsertGame.mockReturnValue(10);
    mockGetExisting.mockReturnValue(new Map([[440, { id: 10, title: 'TF2' }]]));
    mockGetPreOwnership.mockReturnValue([{ gameId: 10, wasOwned: false, wasWishlisted: true }]);

    await syncLibrary();

    expect(mockCaptureDate).not.toHaveBeenCalled();
  });

  it('sets playtimeRecentMinutes to 0 when playtime_2weeks is undefined', async () => {
    const games = [makeSteamGame(440, 'TF2', 100, undefined)];
    mockGetSteamClient.mockReturnValue(asSteamClient({
      getOwnedGames: vi.fn().mockResolvedValue({ game_count: 1, games }),
    }));

    await syncLibrary();

    expect(mockUpsertUserGame).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ playtimeRecentMinutes: 0 }),
      'user-1'
    );
  });

  describe('playtime snapshots (time-series preservation)', () => {
    function twoOwnedGames() {
      const games = [
        makeSteamGame(440, 'TF2', 100, 10, 1700000000),
        makeSteamGame(570, 'Dota 2', 200, 0, 0),
      ];
      mockGetSteamClient.mockReturnValue(asSteamClient({
        getOwnedGames: vi.fn().mockResolvedValue({ game_count: 2, games }),
      }));
      mockUpsertGame.mockReturnValueOnce(10).mockReturnValueOnce(20);
      mockGetExisting.mockReturnValue(new Map([
        [440, { id: 10, title: 'TF2' }],
        [570, { id: 20, title: 'Dota 2' }],
      ]));
      mockGetPreOwnership.mockReturnValue([
        { gameId: 10, wasOwned: true, wasWishlisted: false },
        { gameId: 20, wasOwned: true, wasWishlisted: false },
      ]);
    }

    it('writes one snapshot per game with the incoming Steam totals', async () => {
      twoOwnedGames();

      await syncLibrary();

      expect(mockInsertSnapshot).toHaveBeenCalledTimes(2);
      expect(mockInsertSnapshot).toHaveBeenNthCalledWith(1, {
        gameId: 10,
        userId: 'user-1',
        playtimeMinutes: 100,
        recentMinutes: 10,
        lastPlayed: new Date(1700000000 * 1000).toISOString(),
      });
      expect(mockInsertSnapshot).toHaveBeenNthCalledWith(2, {
        gameId: 20,
        userId: 'user-1',
        playtimeMinutes: 200,
        recentMinutes: 0,
        lastPlayed: undefined, // never played → no lastPlayed
      });
    });

    it('snapshots BEFORE overwriting user_games for every game (history preserved)', async () => {
      twoOwnedGames();

      await syncLibrary();

      const snapshotOrder = mockInsertSnapshot.mock.invocationCallOrder;
      const overwriteOrder = mockUpsertUserGame.mock.invocationCallOrder;
      expect(snapshotOrder).toHaveLength(2);
      expect(overwriteOrder).toHaveLength(2);

      // Per game, the snapshot is captured before the upsert that overwrites it —
      // this is what stops the sync from destroying the prior total.
      expect(snapshotOrder[0]).toBeLessThan(overwriteOrder[0]);
      expect(snapshotOrder[1]).toBeLessThan(overwriteOrder[1]);

      // And the snapshot records exactly the total the upsert then writes.
      expect(mockInsertSnapshot.mock.calls[0][0].playtimeMinutes).toBe(
        mockUpsertUserGame.mock.calls[0][1].playtimeMinutes,
      );
    });
  });
});
