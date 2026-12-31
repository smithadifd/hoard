import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DrainProgress, OnboardingState } from '@/lib/onboarding/types';

vi.mock('@/lib/demo', () => ({
  isDemoMode: vi.fn().mockReturnValue(false),
}));

vi.mock('@/lib/config', () => ({
  hasItadApiKey: vi.fn().mockReturnValue(true),
}));

vi.mock('./price-history-backfill', () => ({
  primePriceHistory: vi.fn(),
}));

vi.mock('./metadata', () => ({
  refreshMetadata: vi.fn(),
}));

vi.mock('./reviews', () => ({
  syncReviews: vi.fn(),
}));

vi.mock('./steam-playtime', () => ({
  syncSteamPlaytime: vi.fn(),
}));

vi.mock('@/lib/notifications/create', () => ({
  createNotification: vi.fn(),
}));

vi.mock('@/lib/onboarding/milestones', () => ({
  milestones: {
    drainProgress: vi.fn().mockResolvedValue(undefined),
    drainComplete: vi.fn().mockResolvedValue(undefined),
  },
}));

// In-memory state store so updateOnboardingState writes round-trip back to
// getOnboardingState reads. Mirrors production behavior without DB.
let mockState: OnboardingState = makeDefaultState();
function makeDefaultState(): OnboardingState {
  return {
    wizardCompletedAt: null,
    steamConnectedAt: null,
    drainStartedAt: null,
    drainCompletedAt: null,
    drainMode: null,
    drainPauseReason: null,
    drainPausedUntil: null,
    checklistDismissed: false,
    triagePromptDismissedAt: null,
  };
}

vi.mock('@/lib/onboarding/state', () => ({
  updateOnboardingState: vi.fn((_userId: string, patch: Partial<OnboardingState>) => {
    mockState = { ...mockState, ...patch };
    return mockState;
  }),
  getOnboardingState: vi.fn(() => mockState),
}));

import {
  startDrain,
  cancelDrain,
  isDraining,
  isRateLimit,
  getDrainProgress,
  getDrainProgressForUser,
  _drainCompletionForTests,
} from './drain';
import { primePriceHistory } from './price-history-backfill';
import { refreshMetadata } from './metadata';
import { syncReviews } from './reviews';
import { syncSteamPlaytime } from './steam-playtime';
import { updateOnboardingState } from '@/lib/onboarding/state';
import { createNotification } from '@/lib/notifications/create';
import { milestones } from '@/lib/onboarding/milestones';
import { hasItadApiKey } from '@/lib/config';
import { isDemoMode } from '@/lib/demo';
import type { SyncResult } from './types';

const mockPrime = vi.mocked(primePriceHistory);
const mockMetadata = vi.mocked(refreshMetadata);
const mockReviews = vi.mocked(syncReviews);
const mockPlaytime = vi.mocked(syncSteamPlaytime);
const mockUpdate = vi.mocked(updateOnboardingState);
const mockNotify = vi.mocked(createNotification);
const mockDrainComplete = vi.mocked(milestones.drainComplete);
const mockItad = vi.mocked(hasItadApiKey);
const mockDemo = vi.mocked(isDemoMode);

function makeResult(stats: Partial<SyncResult['stats']>): SyncResult {
  return {
    syncLogId: 1,
    stats: { attempted: 0, succeeded: 0, failed: 0, skipped: 0, ...stats },
  };
}

function emptyResult(): SyncResult {
  return makeResult({ attempted: 0, succeeded: 0, failed: 0, skipped: 0 });
}

async function waitForDrain(): Promise<void> {
  const p = _drainCompletionForTests();
  if (p) await p;
}

function allSyncCalls(): number {
  return (
    mockPlaytime.mock.calls.length +
    mockPrime.mock.calls.length +
    mockMetadata.mock.calls.length +
    mockReviews.mock.calls.length
  );
}

describe('isRateLimit', () => {
  it('matches HTTP 429 messages', () => {
    expect(isRateLimit(new Error('HTTP 429 Too Many Requests'))).toBe(true);
  });

  it('matches rate-limit prose', () => {
    expect(isRateLimit(new Error('You have been rate-limited'))).toBe(true);
    expect(isRateLimit(new Error('too many requests'))).toBe(true);
    expect(isRateLimit('rate limit exceeded')).toBe(true);
  });

  it('returns false for unrelated errors', () => {
    expect(isRateLimit(new Error('connection refused'))).toBe(false);
    expect(isRateLimit(null)).toBe(false);
    expect(isRateLimit(undefined)).toBe(false);
  });
});

describe('startDrain', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDemo.mockReturnValue(false);
    mockItad.mockReturnValue(true);
    mockState = makeDefaultState();
    mockPlaytime.mockReset().mockResolvedValue(emptyResult());
    mockPrime.mockReset().mockResolvedValue(emptyResult());
    mockMetadata.mockReset().mockResolvedValue(emptyResult());
    mockReviews.mockReset().mockResolvedValue(emptyResult());
  });
  it('refuses test-mode drain admission before changing state or calling providers', async () => {
    vi.stubEnv('HOARD_TEST_MODE', 'true');
    try {
      expect(() => startDrain({ mode: 'lite', userId: 'fixture-player' })).toThrow('Onboarding drain is unavailable in test mode');
      await waitForDrain();
      expect(allSyncCalls()).toBe(0);
      expect(mockUpdate).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });


  it('refuses when demo mode is on and makes no provider call', async () => {
    mockDemo.mockReturnValue(true);
    const result = startDrain({ mode: 'lite', userId: 'user-1' });
    expect(result.started).toBe(false);
    expect(result.reason).toBe('demo-mode');
    await waitForDrain();
    expect(allSyncCalls()).toBe(0);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('stamps state and exits immediately for cron-only mode, with zero provider calls now', async () => {
    const result = startDrain({ mode: 'cron-only', userId: 'user-1' });
    expect(result.started).toBe(true);
    expect(mockUpdate).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({
        drainMode: 'cron-only',
        drainStartedAt: expect.any(String),
        drainCompletedAt: expect.any(String),
      }),
    );
    expect(isDraining()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Steam reviewer hours included: cron only defers them to the nightly job.
    expect(allSyncCalls()).toBe(0);
    expect(getDrainProgressForUser('user-1')).toMatchObject({ paused: false, pauseReason: null, plannedStages: [] });
  });

  it('refuses a second concurrent drain', async () => {
    let playtimeCalled: () => void = () => {};
    const inFlight = new Promise<void>((resolve) => {
      playtimeCalled = resolve;
    });
    mockPlaytime.mockImplementation((_progress, signal) => {
      playtimeCalled();
      return new Promise<SyncResult>((resolve) => {
        signal?.addEventListener('abort', () => resolve(emptyResult()));
      });
    });

    const first = startDrain({ mode: 'lite', userId: 'user-1' });
    expect(first.started).toBe(true);
    await inFlight;

    const second = startDrain({ mode: 'lite', userId: 'user-1' });
    expect(second.started).toBe(false);
    expect(second.reason).toBe('already-running');

    cancelDrain();
    await waitForDrain();
  });

  it('runs lite mode stages in order (steam-playtime, price-history, metadata) and stamps drainCompletedAt', async () => {
    const seenOrder: string[] = [];
    mockPlaytime.mockImplementation(async () => {
      seenOrder.push('steam-playtime');
      return emptyResult();
    });
    mockPrime.mockImplementation(async () => {
      seenOrder.push('price-history');
      return emptyResult();
    });
    mockMetadata.mockImplementation(async () => {
      seenOrder.push('metadata');
      return emptyResult();
    });

    const result = startDrain({ mode: 'lite', userId: 'user-1' });
    expect(result.started).toBe(true);
    expect(getDrainProgress().plannedStages).toEqual(['steam-playtime', 'price-history', 'metadata']);

    await waitForDrain();

    expect(seenOrder).toEqual(['steam-playtime', 'price-history', 'metadata']);
    expect(mockReviews).not.toHaveBeenCalled();

    const completeCall = mockUpdate.mock.calls.find(
      ([, patch]) => patch.drainCompletedAt !== undefined && patch.drainCompletedAt !== null,
    );
    expect(completeCall).toBeDefined();
    expect(isDraining()).toBe(false);
  });

  it('runs full mode stages in order (steam-playtime, price-history, metadata, reviews)', async () => {
    const seenOrder: string[] = [];
    mockPrime.mockImplementation(async () => {
      seenOrder.push('price-history');
      return emptyResult();
    });
    mockMetadata.mockImplementation(async () => {
      seenOrder.push('metadata');
      return emptyResult();
    });
    mockReviews.mockImplementation(async () => {
      seenOrder.push('reviews');
      return emptyResult();
    });
    mockPlaytime.mockImplementation(async () => {
      seenOrder.push('steam-playtime');
      return emptyResult();
    });

    startDrain({ mode: 'full', userId: 'user-1' });
    await waitForDrain();

    expect(seenOrder).toEqual(['steam-playtime', 'price-history', 'metadata', 'reviews']);
    // One batch through the nightly job's own entry point, with a progress
    // callback and the drain's abort signal.
    expect(mockPlaytime).toHaveBeenCalledTimes(1);
    expect(mockPlaytime).toHaveBeenCalledWith(expect.any(Function), expect.any(AbortSignal));
  });

  it.each(['lite', 'full'] as const)(
    'runs %s without an IsThereAnyDeal key: Steam stages only, and never claims prices',
    async (mode) => {
      mockItad.mockReturnValue(false);
      mockPlaytime
        .mockResolvedValueOnce(makeResult({ attempted: 2, succeeded: 2 }))
        .mockResolvedValueOnce(emptyResult());

      startDrain({ mode, userId: 'user-1' });
      const planned = getDrainProgress().plannedStages;
      await waitForDrain();

      expect(planned).not.toContain('price-history');
      expect(planned[0]).toBe('steam-playtime');
      expect(mockPrime).not.toHaveBeenCalled();
      expect(mockPlaytime).toHaveBeenCalledTimes(2);
      expect(mockMetadata).toHaveBeenCalled();
      expect(mockState.drainCompletedAt).not.toBeNull();
      const complete = mockNotify.mock.calls.find(([, type]) => type === 'drain-complete');
      expect(complete?.[2].body).toContain('Steam reviewer hours');
      expect(complete?.[2].body).not.toMatch(/price/i);
      expect(mockDrainComplete.mock.calls[0][2]).not.toMatch(/price/i);
    },
  );

  it('samples Steam reviewer hours before a failing IsThereAnyDeal stage pauses the drain', async () => {
    const seenOrder: string[] = [];
    mockPlaytime.mockImplementation(async () => {
      seenOrder.push('steam-playtime');
      return mockPlaytime.mock.calls.length === 1 ? makeResult({ attempted: 4, succeeded: 3, skipped: 1 }) : emptyResult();
    });
    // 20 attempts, 18 failed = 90% failure, above the 80% floor
    mockPrime.mockImplementation(async () => {
      seenOrder.push('price-history');
      return makeResult({ attempted: 20, failed: 18, succeeded: 2 });
    });

    startDrain({ mode: 'full', userId: 'user-1' });
    await waitForDrain();

    expect(seenOrder).toEqual(['steam-playtime', 'steam-playtime', 'price-history']);
    expect(mockState.drainPauseReason).toBe('rate-limit');
    expect(mockMetadata).not.toHaveBeenCalled();
  });

  it('halts on rate-limit and pauses the drain for 24h', async () => {
    mockPrime.mockResolvedValueOnce(makeResult({ attempted: 2, succeeded: 2 }))
             .mockResolvedValueOnce(emptyResult());
    // Metadata throws a 429-shaped error
    mockMetadata.mockRejectedValueOnce(new Error('HTTP 429 Too Many Requests'));

    startDrain({ mode: 'full', userId: 'user-1' });
    await waitForDrain();

    const pauseCall = mockUpdate.mock.calls.find(
      ([, patch]) => patch.drainPauseReason === 'rate-limit',
    );
    expect(pauseCall).toBeDefined();
    expect(pauseCall![1].drainPausedUntil).toBeTruthy();

    // Reviews should never run because metadata halted the drain
    expect(mockReviews).not.toHaveBeenCalled();

    // No drainCompletedAt was stamped
    const completeCall = mockUpdate.mock.calls.find(
      ([, patch]) => patch.drainCompletedAt !== undefined && patch.drainCompletedAt !== null,
    );
    expect(completeCall).toBeUndefined();
    expect(isDraining()).toBe(false);
  });

  it('halts on high failure-ratio signal (probable upstream rate-limit)', async () => {
    // 20 attempts, 18 failed = 90% failure, above the 80% floor
    mockPrime.mockResolvedValueOnce(makeResult({ attempted: 20, failed: 18, succeeded: 2 }));

    startDrain({ mode: 'lite', userId: 'user-1' });
    await waitForDrain();

    const pauseCall = mockUpdate.mock.calls.find(
      ([, patch]) => patch.drainPauseReason === 'rate-limit',
    );
    expect(pauseCall).toBeDefined();
    expect(mockMetadata).not.toHaveBeenCalled();
  });

  it('honours cancelDrain by stamping manual pause reason', async () => {
    let resolvePrime: (r: SyncResult) => void = () => {};
    let primeCalled: () => void = () => {};
    const primeInFlight = new Promise<void>((resolve) => {
      primeCalled = resolve;
    });

    mockPrime.mockImplementation(() => {
      primeCalled();
      return new Promise<SyncResult>((resolve) => {
        resolvePrime = resolve;
      });
    });

    startDrain({ mode: 'lite', userId: 'user-1' });
    await primeInFlight;

    expect(cancelDrain()).toBe(true);
    // Resolve the in-flight stage so the loop can continue and notice the abort
    resolvePrime(makeResult({ attempted: 1, succeeded: 1 }));
    await waitForDrain();

    const cancelCall = mockUpdate.mock.calls.find(
      ([, patch]) => patch.drainPauseReason === 'manual',
    );
    expect(cancelCall).toBeDefined();
    expect(mockMetadata).not.toHaveBeenCalled();
    expect(isDraining()).toBe(false);
    // A cancelled drain reads as a manual pause, not as an interrupted one.
    expect(getDrainProgressForUser('user-1')).toMatchObject({ paused: true, pauseReason: 'manual' });
  });

  it('exposes per-stage progress via getDrainProgress', async () => {
    let resolvePrime: (r: SyncResult) => void = () => {};
    let primeProgressEmitted: () => void = () => {};
    const primeStarted = new Promise<void>((resolve) => {
      primeProgressEmitted = resolve;
    });

    mockPrime.mockImplementation((onProgress) => {
      onProgress?.(5, 100, { gameName: 'Test', status: 'processing' });
      primeProgressEmitted();
      return new Promise<SyncResult>((resolve) => {
        resolvePrime = resolve;
      });
    });

    startDrain({ mode: 'lite', userId: 'user-1' });
    await primeStarted;

    const progress = getDrainProgress();
    expect(progress.running).toBe(true);
    expect(progress.stage).toBe('price-history');
    expect(progress.stages['price-history'].processed).toBeGreaterThan(0);
    expect(getDrainProgressForUser('user-1').running).toBe(true);

    cancelDrain();
    resolvePrime(emptyResult());
    await waitForDrain();
  });

  describe('Steam playtime stage', () => {
    function findPause() {
      return mockUpdate.mock.calls.find(([, patch]) => patch.drainPauseReason === 'rate-limit');
    }

    function findComplete() {
      return mockUpdate.mock.calls.find(
        ([, patch]) => patch.drainCompletedAt !== undefined && patch.drainCompletedAt !== null,
      );
    }

    it('shows the first median and stage progress while the first batch is still running', async () => {
      const seen: DrainProgress[] = [];
      let otherCallsDuringFirstBatch = -1;
      mockPlaytime
        .mockImplementationOnce(async (onProgress) => {
          onProgress?.(0, 4, { gameName: 'Hades', status: 'processing' });
          onProgress?.(1, 4, { gameName: 'Hades', status: 'matched' });
          onProgress?.(2, 4, { gameName: 'Celeste', status: 'skipped' });
          seen.push(getDrainProgress());
          otherCallsDuringFirstBatch = allSyncCalls() - mockPlaytime.mock.calls.length;
          return makeResult({ attempted: 4, succeeded: 3, skipped: 1 });
        })
        .mockResolvedValueOnce(emptyResult());

      startDrain({ mode: 'full', userId: 'user-1' });
      await waitForDrain();

      expect(seen).toHaveLength(1);
      expect(seen[0].stage).toBe('steam-playtime');
      // Steam reviewer hours run before any other stage has touched the library.
      expect(otherCallsDuringFirstBatch).toBe(0);
      expect(seen[0].stages['steam-playtime']).toMatchObject({ processed: 2, total: 4, succeeded: 1 });
      // The stage keeps taking batches until the queue is empty.
      expect(mockPlaytime).toHaveBeenCalledTimes(2);
      expect(getDrainProgress().stages['steam-playtime']).toMatchObject({ processed: 4, succeeded: 3 });
      expect(findComplete()).toBeDefined();
    });

    it('ends the stage on a throttled batch without pausing the drain', async () => {
      mockPlaytime
        .mockResolvedValueOnce({ ...makeResult({ attempted: 3, succeeded: 2, failed: 1 }), throttled: true })
        // Any further batch would be another round of Steam reads after a throttle.
        .mockResolvedValue(makeResult({ attempted: 5, succeeded: 5 }));

      startDrain({ mode: 'full', userId: 'user-1' });
      await waitForDrain();

      expect(mockPlaytime).toHaveBeenCalledTimes(1);
      expect(findPause()).toBeUndefined();
      expect(findComplete()).toBeDefined();
      expect(mockMetadata).toHaveBeenCalled();
      expect(isDraining()).toBe(false);
    });

    it('ends the stage when every read in a batch failed', async () => {
      // Failed games stay due, so the next batch would read the same games again.
      mockPlaytime
        .mockResolvedValueOnce(makeResult({ attempted: 3, failed: 3 }))
        .mockResolvedValue(makeResult({ attempted: 5, succeeded: 5 }));

      startDrain({ mode: 'full', userId: 'user-1' });
      await waitForDrain();

      expect(mockPlaytime).toHaveBeenCalledTimes(1);
      expect(findPause()).toBeUndefined();
      expect(findComplete()).toBeDefined();
    });

    it.each([
      {
        response: 'throttled',
        result: { ...makeResult({ attempted: 3, succeeded: 2, failed: 1 }), throttled: true },
      },
      {
        response: 'unreadable',
        result: makeResult({ attempted: 3, failed: 3 }),
      },
    ])('preserves manual pause when cancelled during a $response batch', async ({ result }) => {
      const { promise: batch, resolve: resolveBatch } = Promise.withResolvers<SyncResult>();
      const { promise: inFlight, resolve: batchStarted } = Promise.withResolvers<void>();
      mockPlaytime.mockImplementationOnce(() => {
        batchStarted();
        return batch;
      });

      startDrain({ mode: 'full', userId: 'user-1' });
      await inFlight;
      expect(cancelDrain()).toBe(true);
      resolveBatch(result);
      await waitForDrain();

      expect(mockState.drainPauseReason).toBe('manual');
      expect(mockState.drainCompletedAt).toBeNull();
      expect(mockState.drainPausedUntil).toBeNull();
      expect(findComplete()).toBeUndefined();
      expect(findPause()).toBeUndefined();
      expect(mockPlaytime).toHaveBeenCalledTimes(1);
      expect(mockPrime).not.toHaveBeenCalled();
      expect(isDraining()).toBe(false);
    });

    it('leaves the reviews stage looping past a batch in which every game failed', async () => {
      mockReviews
        .mockResolvedValueOnce(makeResult({ attempted: 3, failed: 3 }))
        .mockResolvedValueOnce(emptyResult());

      startDrain({ mode: 'full', userId: 'user-1' });
      await waitForDrain();

      expect(mockReviews).toHaveBeenCalledTimes(2);
      expect(mockPlaytime).toHaveBeenCalledTimes(1);
    });
  });
});

describe('getDrainProgressForUser after a restart', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockState = makeDefaultState();
  });

  it('reports a started, unfinished, unpaused drain as interrupted, not as running', () => {
    // Saved by a drain that was running when the process stopped, including one
    // saved before the stage list changed.
    mockState = { ...makeDefaultState(), drainMode: 'full', drainStartedAt: '2026-12-20T00:00:00.000Z' };

    const progress = getDrainProgressForUser('user-1');

    expect(progress.running).toBe(false);
    expect(progress.paused).toBe(true);
    expect(progress.pauseReason).toBe('interrupted');
    expect(progress.completedAt).toBeNull();
    expect(progress.plannedStages).toEqual([]);
    expect(allSyncCalls()).toBe(0);
  });

  it.each([
    ['finished', { drainMode: 'full', drainStartedAt: '2026-12-20T00:00:00.000Z', drainCompletedAt: '2026-12-20T01:00:00.000Z' }, false, null],
    ['rate-limited', { drainMode: 'lite', drainStartedAt: '2026-12-20T00:00:00.000Z', drainPauseReason: 'rate-limit' }, true, 'rate-limit'],
    ['cancelled', { drainMode: 'lite', drainStartedAt: '2026-12-20T00:00:00.000Z', drainPauseReason: 'manual' }, true, 'manual'],
    ['never started', {}, false, null],
  ] as const)('leaves a %s drain as it was saved', (_name, patch, paused, reason) => {
    mockState = { ...makeDefaultState(), ...patch } as OnboardingState;

    const progress = getDrainProgressForUser('user-1');

    expect(progress.paused).toBe(paused);
    expect(progress.pauseReason).toBe(reason);
  });
});
