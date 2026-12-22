import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../steam/client', () => ({
  getSteamClient: vi.fn(),
  getAndResetSteamApiCalls: vi.fn().mockReturnValue(0),
}));

vi.mock('../db/queries', () => ({
  getGamesForSteamPlaytimeSync: vi.fn(),
  updateGameSteamPlaytime: vi.fn(),
  recordSteamPlaytimeFailure: vi.fn(),
  createSyncLog: vi.fn(),
  completeSyncLog: vi.fn(),
}));

// computePlaytimeStats + STEAM_PLAYTIME_MIN_SAMPLE are real — exercising the
// actual median/threshold logic the sync relies on.
import { syncSteamPlaytime, sampleSteamPlaytime, applyReviewPlaytimeRead } from './steam-playtime';
import { getSteamClient, type ReviewPlaytimeRead } from '../steam/client';
import {
  getGamesForSteamPlaytimeSync,
  updateGameSteamPlaytime,
  recordSteamPlaytimeFailure,
  createSyncLog,
  completeSyncLog,
} from '../db/queries';

const mockGetSteamClient = vi.mocked(getSteamClient);
const mockGetGames = vi.mocked(getGamesForSteamPlaytimeSync);
const mockUpdatePlaytime = vi.mocked(updateGameSteamPlaytime);
const mockRecordFailure = vi.mocked(recordSteamPlaytimeFailure);
const mockCreateSyncLog = vi.mocked(createSyncLog);
const mockCompleteSyncLog = vi.mocked(completeSyncLog);

function makeGame(id: number, title: string) {
  return { id, title, steamAppId: id * 100, reason: 'missing' as const };
}

// `n` reviewer playtimes (minutes), all 120 → median 2.0 hours.
function sampleMinutes(n: number): number[] {
  return Array.from({ length: n }, () => 120);
}

function complete(playtimes: number[]): ReviewPlaytimeRead {
  return { status: 'complete', playtimes };
}

function makeMockSteamClient(overrides: Record<string, unknown> = {}) {
  return {
    readReviewPlaytimes: vi.fn().mockResolvedValue(complete([])),
    ...overrides,
  } as unknown as ReturnType<typeof getSteamClient>;
}

describe('syncSteamPlaytime', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockCreateSyncLog.mockReturnValue(42);
    mockGetGames.mockReturnValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns early with message when no games are due a sample', async () => {
    mockGetGames.mockReturnValue([]);

    const result = await syncSteamPlaytime();

    expect(result.stats).toEqual({ attempted: 0, succeeded: 0, failed: 0, skipped: 0 });
    expect(result.message).toContain('due a playtime sample');
    expect(mockCompleteSyncLog).toHaveBeenCalledWith(42, 'success', 0, undefined, 0, 0, 0);
  });

  it('stores the median when the sample meets the minimum size', async () => {
    mockGetGames.mockReturnValue([makeGame(1, 'Hades')]);
    mockGetSteamClient.mockReturnValue(makeMockSteamClient({
      readReviewPlaytimes: vi.fn().mockResolvedValue(complete(sampleMinutes(25))),
    }));

    const promise = syncSteamPlaytime();
    await vi.advanceTimersByTimeAsync(3000);
    const result = await promise;

    expect(mockUpdatePlaytime).toHaveBeenCalledWith(1, { medianHours: 2, sampleSize: 25 });
    expect(result.stats.succeeded).toBe(1);
    expect(result.stats.attempted).toBe(1);
  });

  it('marks a miss (null) when the sample is below the minimum size', async () => {
    mockGetGames.mockReturnValue([makeGame(1, 'Niche Game')]);
    mockGetSteamClient.mockReturnValue(makeMockSteamClient({
      readReviewPlaytimes: vi.fn().mockResolvedValue(complete(sampleMinutes(5))),
    }));

    const promise = syncSteamPlaytime();
    await vi.advanceTimersByTimeAsync(3000);
    const result = await promise;

    expect(mockUpdatePlaytime).toHaveBeenCalledWith(1, null);
    expect(result.stats.skipped).toBe(1);
    expect(result.stats.succeeded).toBe(0);
  });

  it('counts an unavailable Steam read as failed and records no miss', async () => {
    mockGetGames.mockReturnValue([makeGame(1, 'Unreviewed Game')]);
    mockGetSteamClient.mockReturnValue(makeMockSteamClient({
      readReviewPlaytimes: vi.fn().mockResolvedValue({ status: 'unavailable' }),
    }));

    const promise = syncSteamPlaytime();
    await vi.advanceTimersByTimeAsync(3000);
    const result = await promise;

    // A miss would push the game's next sample out on the backoff schedule for
    // something that was Steam's fault, not the game's.
    expect(mockUpdatePlaytime).not.toHaveBeenCalled();
    expect(mockRecordFailure).toHaveBeenCalledWith(1);
    expect(result.stats.failed).toBe(1);
    expect(result.stats.skipped).toBe(0);
    // An unreadable response is a failure, not a throttle: the run went on.
    expect(result.throttled).toBe(false);
    expect(mockCompleteSyncLog).toHaveBeenCalledWith(42, 'partial', 0, undefined, 1, 1, 0);
  });

  it('does not mark the run partial when games are only skipped for too few reviews', async () => {
    mockGetGames.mockReturnValue([makeGame(1, 'Niche A'), makeGame(2, 'Niche B')]);
    mockGetSteamClient.mockReturnValue(makeMockSteamClient({
      readReviewPlaytimes: vi.fn().mockResolvedValue(complete(sampleMinutes(3))),
    }));

    const promise = syncSteamPlaytime();
    await vi.advanceTimersByTimeAsync(6000);
    await promise;

    expect(mockCompleteSyncLog).toHaveBeenCalledWith(42, 'success', 0, undefined, 2, 0, 0);
  });

  it('counts per-game errors as failed, not crashed', async () => {
    mockGetGames.mockReturnValue([makeGame(1, 'Erroring Game'), makeGame(2, 'Good Game')]);
    mockGetSteamClient.mockReturnValue(makeMockSteamClient({
      readReviewPlaytimes: vi.fn()
        .mockRejectedValueOnce(new Error('Steam timeout'))
        .mockResolvedValueOnce(complete(sampleMinutes(30))),
    }));

    const promise = syncSteamPlaytime();
    await vi.advanceTimersByTimeAsync(6000);
    const result = await promise;

    expect(result.stats.failed).toBe(1);
    expect(result.stats.succeeded).toBe(1);
    expect(result.stats.attempted).toBe(2);
    expect(mockRecordFailure).toHaveBeenCalledWith(1);
    expect(mockCompleteSyncLog).toHaveBeenCalledWith(42, 'success', 1, undefined, 2, 1, 0);
  });

  it('limits the batch to 50 games per run', async () => {
    const manyGames = Array.from({ length: 80 }, (_, i) => makeGame(i + 1, `Game ${i + 1}`));
    mockGetGames.mockReturnValue(manyGames);

    const fetchFn = vi.fn().mockResolvedValue(complete(sampleMinutes(25)));
    mockGetSteamClient.mockReturnValue(makeMockSteamClient({ readReviewPlaytimes: fetchFn }));

    const promise = syncSteamPlaytime();
    await vi.advanceTimersByTimeAsync(160_000); // 50 games * 3s + buffer
    await promise;

    expect(fetchFn).toHaveBeenCalledTimes(50);
  });

  it('stops when the AbortSignal is triggered', async () => {
    const controller = new AbortController();
    mockGetGames.mockReturnValue([makeGame(1, 'A'), makeGame(2, 'B'), makeGame(3, 'C')]);

    const fetchFn = vi.fn().mockImplementation(async () => {
      controller.abort();
      return complete(sampleMinutes(25));
    });
    mockGetSteamClient.mockReturnValue(makeMockSteamClient({ readReviewPlaytimes: fetchFn }));

    const promise = syncSteamPlaytime(undefined, controller.signal);
    await vi.advanceTimersByTimeAsync(6000);
    const result = await promise;

    expect(result.stats.attempted).toBe(1);
    expect(result.stats.succeeded).toBe(1);
  });

  it('cancels during the wait between games without touching the games it did not reach', async () => {
    const controller = new AbortController();
    mockGetGames.mockReturnValue([makeGame(1, 'A'), makeGame(2, 'B'), makeGame(3, 'C')]);
    const fetchFn = vi.fn().mockResolvedValue(complete(sampleMinutes(25)));
    mockGetSteamClient.mockReturnValue(makeMockSteamClient({ readReviewPlaytimes: fetchFn }));

    const promise = syncSteamPlaytime(undefined, controller.signal);
    await vi.advanceTimersByTimeAsync(1000); // inside the 3s wait after game 1
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    const result = await promise;

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(result.stats).toEqual({ attempted: 1, succeeded: 1, failed: 0, skipped: 0 });
    expect(result.message).toContain('cancelled');
    expect(mockUpdatePlaytime).toHaveBeenCalledTimes(1);
    expect(mockRecordFailure).not.toHaveBeenCalled();
  });

  it('stops at the first throttled response and leaves the rest of the batch untouched', async () => {
    mockGetGames.mockReturnValue([makeGame(1, 'A'), makeGame(2, 'B'), makeGame(3, 'C')]);
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(complete(sampleMinutes(25)))
      .mockResolvedValueOnce({ status: 'throttled' })
      .mockResolvedValue(complete(sampleMinutes(25)));
    mockGetSteamClient.mockReturnValue(makeMockSteamClient({ readReviewPlaytimes: fetchFn }));

    const promise = syncSteamPlaytime();
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await promise;

    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(result.stats).toEqual({ attempted: 2, succeeded: 1, failed: 1, skipped: 0 });
    expect(result.message).toContain('stopped: Steam throttled');
    expect(result.throttled).toBe(true);
    // The throttled game records a failure (no miss); game 3 is not touched.
    expect(mockRecordFailure).toHaveBeenCalledWith(2);
    expect(mockUpdatePlaytime).not.toHaveBeenCalledWith(2, null);
    expect(mockUpdatePlaytime).not.toHaveBeenCalledWith(3, expect.anything());
    expect(mockCompleteSyncLog).toHaveBeenCalledWith(42, 'partial', 1, undefined, 2, 1, 0);
  });

  it('skips a game the game page is already sampling, without a second Steam call', async () => {
    let release!: (read: ReviewPlaytimeRead) => void;
    const fetchFn = vi.fn()
      .mockReturnValueOnce(new Promise<ReviewPlaytimeRead>((resolve) => { release = resolve; }))
      .mockResolvedValue(complete(sampleMinutes(25)));
    mockGetSteamClient.mockReturnValue(makeMockSteamClient({ readReviewPlaytimes: fetchFn }));
    mockGetGames.mockReturnValue([makeGame(7, 'Open page'), makeGame(8, 'Other')]);

    const pageRead = sampleSteamPlaytime({ id: 7, steamAppId: 700 });
    const promise = syncSteamPlaytime();
    await vi.advanceTimersByTimeAsync(5000);
    const result = await promise;
    release(complete(sampleMinutes(30)));
    await pageRead;

    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn).toHaveBeenNthCalledWith(2, 800);
    expect(result.stats).toEqual({ attempted: 1, succeeded: 1, failed: 0, skipped: 0 });
  });

  it('reports onProgress for each game with the correct status', async () => {
    mockGetGames.mockReturnValue([makeGame(1, 'Sampled Game'), makeGame(2, 'Thin Game')]);
    mockGetSteamClient.mockReturnValue(makeMockSteamClient({
      readReviewPlaytimes: vi.fn()
        .mockResolvedValueOnce(complete(sampleMinutes(25)))
        .mockResolvedValueOnce(complete(sampleMinutes(3))),
    }));

    const onProgress = vi.fn();
    const promise = syncSteamPlaytime(onProgress);
    await vi.advanceTimersByTimeAsync(6000);
    await promise;

    expect(onProgress).toHaveBeenCalledWith(0, 2, { gameName: 'Sampled Game', status: 'processing' });
    expect(onProgress).toHaveBeenCalledWith(1, 2, { gameName: 'Sampled Game', status: 'matched' });
    expect(onProgress).toHaveBeenCalledWith(1, 2, { gameName: 'Thin Game', status: 'processing' });
    expect(onProgress).toHaveBeenCalledWith(2, 2, { gameName: 'Thin Game', status: 'skipped' });
  });

  it('propagates fatal errors and logs sync failure', async () => {
    mockGetGames.mockImplementation(() => { throw new Error('DB connection failed'); });

    await expect(syncSteamPlaytime()).rejects.toThrow('DB connection failed');
    expect(mockCompleteSyncLog).toHaveBeenCalledWith(42, 'error', 0, 'DB connection failed', undefined, undefined, 0);
  });
});

describe('applyReviewPlaytimeRead', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('treats 19 usable observations as a miss and 20 as a sample', () => {
    expect(applyReviewPlaytimeRead(1, complete([...sampleMinutes(19), 0, 0]))).toEqual({ outcome: 'small', stats: null });
    expect(mockUpdatePlaytime).toHaveBeenLastCalledWith(1, null);

    expect(applyReviewPlaytimeRead(2, complete(sampleMinutes(20)))).toEqual({
      outcome: 'sample', stats: { medianHours: 2, sampleSize: 20 },
    });
    expect(mockUpdatePlaytime).toHaveBeenLastCalledWith(2, { medianHours: 2, sampleSize: 20 });
  });

  it('stores the median of a skewed sample, not the mean', () => {
    // 15 players at 1h and 6 idle accounts at 500h: the mean is about 144h.
    const skewed = [...Array.from({ length: 15 }, () => 60), ...Array.from({ length: 6 }, () => 30_000)];

    expect(applyReviewPlaytimeRead(1, complete(skewed)).stats).toEqual({ medianHours: 1, sampleSize: 21 });
  });

  it('records unavailable and throttled reads as failures and never as a miss', () => {
    expect(applyReviewPlaytimeRead(1, { status: 'unavailable' }).outcome).toBe('failure');
    expect(applyReviewPlaytimeRead(2, { status: 'throttled' }).outcome).toBe('throttled');

    expect(mockRecordFailure.mock.calls).toEqual([[1], [2]]);
    expect(mockUpdatePlaytime).not.toHaveBeenCalled();
  });
});
