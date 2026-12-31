/**
 * Onboarding Drain Orchestrator
 *
 * Runs the enrichment pipeline in stages so a brand-new user has charts and
 * scores within minutes instead of waiting nights for cron to catch up.
 *
 * Stages (in order; the plan lives in `@/lib/onboarding/drain-plan`):
 *   1. steam-playtime (syncSteamPlaytime) — reviewer-hours batches, ~3s per game (Steam)
 *   2. price-history  (primePriceHistory) — full library, ~1s per game (ITAD)
 *   3. metadata       (refreshMetadata)   — full library, ~3s per game (Steam)
 *   4. reviews        (syncReviews)       — full library, ~3s per game (Steam)
 *
 * Drain modes:
 *   - 'full'      : all 4 stages
 *   - 'lite'      : steam-playtime + price-history + metadata
 *   - 'cron-only' : drain nothing — the wizard step just stamps state and exits
 *
 * Steam reviewer hours run first and need no extra account, so a missing or
 * failing IsThereAnyDeal key cannot hold them back. Without an ITAD key the
 * price stage is left out of the plan instead of being attempted.
 *
 * Concurrency: one drain per process. Cron callbacks gate on `isDraining()` so
 * scheduled tasks don't compete for the same APIs while the drain runs.
 *
 * Rate-limit handling: any stage that catches a 429-shaped error (or hits a
 * failure-rate floor) flips the drain into a 24h pause. The wizard banner
 * surfaces the pause; cron resumes the queue the next night.
 */

import { isDemoMode } from '@/lib/demo';
import { hasItadApiKey } from '@/lib/config';
import { refuseTestMode } from '../../../scripts/test-mode-policy.mjs';
import { primePriceHistory } from './price-history-backfill';
import { refreshMetadata } from './metadata';
import { syncReviews } from './reviews';
import { syncSteamPlaytime } from './steam-playtime';
import { updateOnboardingState, getOnboardingState } from '@/lib/onboarding/state';
import { milestones } from '@/lib/onboarding/milestones';
import { createNotification } from '@/lib/notifications/create';
import {
  DRAIN_STAGE_BUDGETS,
  describeDrainStages,
  planDrainStages,
} from '@/lib/onboarding/drain-plan';
import type {
  DrainMode,
  DrainProgress,
  DrainStage,
  DrainStageProgress,
  OnboardingState,
} from '@/lib/onboarding/types';
import type { SyncResult } from './types';

const PAUSE_DURATION_MS = 24 * 60 * 60 * 1000;
const FAILURE_FLOOR_RATIO = 0.8;
const FAILURE_FLOOR_MIN_ATTEMPTS = 10;

const STAGE_LABELS: Record<DrainStage, string> = {
  'steam-playtime': 'Steam reviewer hours',
  'price-history': 'Price history',
  metadata: 'Metadata',
  reviews: 'Reviews',
};

interface DrainRuntime {
  isRunning: boolean;
  abortController: AbortController | null;
  mode: DrainMode | null;
  stage: DrainStage | null;
  userId: string | null;
  plan: DrainStage[];
  stageStats: Record<DrainStage, DrainStageProgress>;
  // Exposed for tests: resolves when the background drain finishes, regardless
  // of outcome (complete, paused, cancelled). Production callers should not
  // rely on this — use polling via `getDrainProgress()` instead.
  completion: Promise<void> | null;
}

// The orchestrator is single-instance — Hoard runs as one Node process per
// deployment — but route handlers, pages and the scheduler can load separate
// copies of this module. The runtime lives on globalThis so every copy sees
// the same drain; only a process restart clears it, which is what lets a
// started-but-unfinished saved state be reported as interrupted.
const DRAIN_RUNTIME_KEY = Symbol.for('hoard.drain.runtime');
const runtimeRegistry = globalThis as unknown as Record<symbol, DrainRuntime | undefined>;
const runtime: DrainRuntime =
  runtimeRegistry[DRAIN_RUNTIME_KEY] ??
  (runtimeRegistry[DRAIN_RUNTIME_KEY] = {
    isRunning: false,
    abortController: null,
    mode: null,
    stage: null,
    userId: null,
    plan: [],
    stageStats: makeEmptyStageStats(),
    completion: null,
  });

function makeEmptyStageStats(): Record<DrainStage, DrainStageProgress> {
  return {
    'steam-playtime': { stage: 'steam-playtime', processed: 0, total: 0, succeeded: 0, apiCalls: 0 },
    'price-history': { stage: 'price-history', processed: 0, total: 0, succeeded: 0, apiCalls: 0 },
    metadata: { stage: 'metadata', processed: 0, total: 0, succeeded: 0, apiCalls: 0 },
    reviews: { stage: 'reviews', processed: 0, total: 0, succeeded: 0, apiCalls: 0 },
  };
}

export function isDraining(): boolean {
  return runtime.isRunning;
}

/**
 * 429 detection. Sync functions catch most upstream errors themselves and
 * stamp `failed++`, so this matches three signals:
 *   - HTTP 429 status text bubbling up via a thrown Error
 *   - "too many requests" / "rate limit" prose from a provider
 *   - Steam's prose 429s ("api rate-limit exceeded")
 */
export function isRateLimit(err: unknown): boolean {
  if (!err) return false;
  const msg = err instanceof Error ? err.message : String(err);
  return /\b429\b|too many requests|rate.?limit/i.test(msg);
}

type SyncFn = (
  onProgress?: (processed: number, total: number, ctx?: { gameName?: string; status?: string }) => void,
  signal?: AbortSignal,
  userId?: string,
) => Promise<SyncResult>;

const STAGE_SYNC_FNS: Record<DrainStage, SyncFn> = {
  // Same batch rule as the nightly job (getGamesForSteamPlaytimeSync), and the
  // same per-game lock the game page uses.
  'steam-playtime': (onProgress, signal) => syncSteamPlaytime(onProgress, signal),
  'price-history': primePriceHistory,
  metadata: refreshMetadata,
  // syncReviews doesn't take a userId — it enriches the shared queue
  reviews: (onProgress, signal) => syncReviews(onProgress, signal),
};

/**
 * Stages whose batches leave a failed game due, so a batch in which every read
 * failed would only be followed by a batch of the same games. Such a batch
 * ends the stage; the nightly job retries those games on its own schedule.
 */
const STOP_WHEN_NOTHING_RESOLVED: ReadonlySet<DrainStage> = new Set<DrainStage>(['steam-playtime']);

interface StageRunResult {
  attempted: number;
  succeeded: number;
  failed: number;
  cancelled: boolean;
  rateLimited: boolean;
  error?: Error;
}

async function runStage(
  stage: DrainStage,
  userId: string,
  signal: AbortSignal,
): Promise<StageRunResult> {
  const budget = DRAIN_STAGE_BUDGETS[stage];
  let cumAttempted = 0;
  let cumSucceeded = 0;
  let cumFailed = 0;
  const syncFn = STAGE_SYNC_FNS[stage];

  // Each underlying syncFn caps each call at its own batch size, so we loop
  // until the queue is empty or the cumulative attempts reach the budget.
  while (cumAttempted < budget) {
    if (signal.aborted) {
      return {
        attempted: cumAttempted,
        succeeded: cumSucceeded,
        failed: cumFailed,
        cancelled: true,
        rateLimited: false,
      };
    }

    try {
      // Games the running batch has already enriched, so a first median shows
      // up in the progress before the whole batch is done.
      let batchMatched = 0;
      const result = await syncFn(
        (processed, total, ctx) => {
          if (ctx?.status === 'matched') batchMatched++;
          const previous = runtime.stageStats[stage];
          runtime.stageStats[stage] = {
            stage,
            processed: cumAttempted + processed,
            total: Math.max(total + cumAttempted, previous.total),
            succeeded: Math.max(previous.succeeded, cumSucceeded + batchMatched),
            apiCalls: previous.apiCalls,
          };
        },
        signal,
        userId,
      );

      cumAttempted += result.stats.attempted;
      cumSucceeded += result.stats.succeeded;
      cumFailed += result.stats.failed;

      const previous = runtime.stageStats[stage];
      runtime.stageStats[stage] = {
        stage,
        processed: cumAttempted,
        total: Math.max(previous.total, cumAttempted),
        succeeded: cumSucceeded,
        apiCalls: previous.apiCalls + result.stats.attempted, // rough proxy
      };

      // Queue exhausted: nothing left to process this stage.
      if (result.stats.attempted === 0) {
        return {
          attempted: cumAttempted,
          succeeded: cumSucceeded,
          failed: cumFailed,
          cancelled: false,
          rateLimited: false,
        };
      }

      // The upstream throttled this batch and the sync stopped there, as the
      // nightly job does. End the stage without pausing the drain: the games
      // the batch did not reach stay due for the next scheduled run.
      if (result.throttled) {
        return {
          attempted: cumAttempted,
          succeeded: cumSucceeded,
          failed: cumFailed,
          cancelled: signal.aborted,
          rateLimited: false,
        };
      }

      // Probable rate-limit signal: enough attempts to be confident, almost
      // all failing. Upstream sync functions swallow per-game errors so they
      // never throw 429s at us — we infer it from the failure ratio.
      if (
        result.stats.attempted >= FAILURE_FLOOR_MIN_ATTEMPTS &&
        result.stats.failed / result.stats.attempted >= FAILURE_FLOOR_RATIO
      ) {
        return {
          attempted: cumAttempted,
          succeeded: cumSucceeded,
          failed: cumFailed,
          cancelled: false,
          rateLimited: true,
        };
      }

      if (
        STOP_WHEN_NOTHING_RESOLVED.has(stage) &&
        result.stats.succeeded + result.stats.skipped === 0
      ) {
        return {
          attempted: cumAttempted,
          succeeded: cumSucceeded,
          failed: cumFailed,
          cancelled: signal.aborted,
          rateLimited: false,
        };
      }
    } catch (err) {
      if (isRateLimit(err)) {
        return {
          attempted: cumAttempted,
          succeeded: cumSucceeded,
          failed: cumFailed,
          cancelled: false,
          rateLimited: true,
        };
      }
      const wrapped = err instanceof Error ? err : new Error(String(err));
      return {
        attempted: cumAttempted,
        succeeded: cumSucceeded,
        failed: cumFailed,
        cancelled: false,
        rateLimited: false,
        error: wrapped,
      };
    }
  }

  return {
    attempted: cumAttempted,
    succeeded: cumSucceeded,
    failed: cumFailed,
    cancelled: false,
    rateLimited: false,
  };
}

export interface StartDrainOptions {
  mode: DrainMode;
  userId: string;
}

export interface StartDrainResult {
  started: boolean;
  reason?: 'already-running' | 'demo-mode';
}

/** Prices need an IsThereAnyDeal key; if the key can't be read, leave prices out. */
function itadAvailable(): boolean {
  try {
    return hasItadApiKey();
  } catch {
    return false;
  }
}

/**
 * Kick off the drain in the background. Returns immediately — the caller
 * polls `getDrainProgress()` for status. Refuses when a drain is already
 * running or demo mode is on.
 */
export function startDrain(options: StartDrainOptions): StartDrainResult {
  refuseTestMode('Onboarding drain');
  if (isDemoMode()) {
    return { started: false, reason: 'demo-mode' };
  }
  if (runtime.isRunning) {
    return { started: false, reason: 'already-running' };
  }

  // cron-only: stamp state and exit. The wizard step does the same thing
  // server-side; we keep this here so the API path stays uniform. Nothing is
  // fetched now: the nightly jobs, Steam reviewer hours included, do the work.
  if (options.mode === 'cron-only') {
    const now = new Date().toISOString();
    updateOnboardingState(options.userId, {
      drainMode: 'cron-only',
      drainStartedAt: now,
      drainCompletedAt: now,
      drainPauseReason: null,
      drainPausedUntil: null,
    });
    return { started: true };
  }

  const plan = planDrainStages(options.mode, { itadAvailable: itadAvailable() });
  const abortController = new AbortController();
  runtime.isRunning = true;
  runtime.abortController = abortController;
  runtime.mode = options.mode;
  runtime.userId = options.userId;
  runtime.stage = null;
  runtime.plan = plan;
  runtime.stageStats = makeEmptyStageStats();

  const startedAt = new Date().toISOString();
  updateOnboardingState(options.userId, {
    drainMode: options.mode,
    drainStartedAt: startedAt,
    drainCompletedAt: null,
    drainPauseReason: null,
    drainPausedUntil: null,
  });

  runtime.completion = runDrain(options.mode, plan, options.userId, abortController.signal).catch((err) => {
    console.error('[Drain] Unexpected orchestrator error:', err);
  });

  return { started: true };
}

/**
 * Test-only helper: returns the in-flight drain promise so a test can await
 * a deterministic completion. Production code should not use this.
 */
export function _drainCompletionForTests(): Promise<void> | null {
  return runtime.completion;
}

async function runDrain(
  mode: DrainMode,
  stages: DrainStage[],
  userId: string,
  signal: AbortSignal,
): Promise<void> {
  console.log(`[Drain] Starting ${mode} drain for ${userId} — ${stages.length} stages (${stages.join(', ')})`);

  // Track which progress milestones we've crossed this run. Lets us fire
  // each one exactly on the stage that crosses it, instead of triggering
  // fireMilestone (and two settings round-trips) for every subsequent stage
  // in the same band.
  let crossed25 = false;
  let crossed50 = false;

  try {
    for (let i = 0; i < stages.length; i++) {
      const stage = stages[i];
      runtime.stage = stage;
      console.log(`[Drain] Stage: ${stage}`);
      const result = await runStage(stage, userId, signal);
      console.log(
        `[Drain]   ${stage} done: attempted=${result.attempted} succeeded=${result.succeeded} failed=${result.failed} cancelled=${result.cancelled} rateLimited=${result.rateLimited}`,
      );

      if (result.cancelled) {
        const now = new Date().toISOString();
        updateOnboardingState(userId, {
          drainPauseReason: 'manual',
          drainPausedUntil: null,
          drainCompletedAt: null,
          drainStartedAt: getOnboardingState(userId).drainStartedAt ?? now,
        });
        return;
      }

      if (result.rateLimited) {
        const pausedUntil = new Date(Date.now() + PAUSE_DURATION_MS).toISOString();
        updateOnboardingState(userId, {
          drainPauseReason: 'rate-limit',
          drainPausedUntil: pausedUntil,
        });
        createNotification(userId, 'drain-paused', {
          title: 'Enrichment paused — rate limited',
          body: `${STAGE_LABELS[stage]} hit an upstream rate limit. Cron will resume the queue on the next scheduled run.`,
          link: '/onboarding',
          metadata: { stage, pausedUntil },
        });
        console.warn(`[Drain] Stage ${stage} rate-limited — paused until ${pausedUntil}`);
        return;
      }

      // Stage finished cleanly — fire 25%/50% milestone the first time this
      // run crosses each threshold. Subsequent stages that land in the same
      // band must not re-enter fireMilestone (idempotent at the settings
      // layer, but the cross-stage check avoids two needless DB reads).
      const percentDone = ((i + 1) / stages.length) * 100;
      if (!crossed25 && percentDone >= 25) {
        crossed25 = true;
        // Skip the 25% embed entirely when the next stage will already
        // cross 50%, so a 2-stage drain doesn't spam two embeds in a row.
        if (percentDone < 50) {
          await milestones.drainProgress(userId, mode, 25);
        }
      }
      if (!crossed50 && percentDone >= 50 && percentDone < 100) {
        crossed50 = true;
        await milestones.drainProgress(userId, mode, 50);
      }
    }

    const completedAt = new Date().toISOString();
    updateOnboardingState(userId, {
      drainCompletedAt: completedAt,
      drainPauseReason: null,
      drainPausedUntil: null,
    });
    const summary = describeDrainStages(stages);
    createNotification(userId, 'drain-complete', {
      title: 'Initial enrichment finished',
      body: `First pass done: ${summary}. Nightly runs fill in anything it did not reach.`,
      link: '/',
      metadata: { mode, stages },
    });
    await milestones.drainComplete(userId, mode, summary);
    console.log(`[Drain] All stages complete for ${userId}`);
  } finally {
    runtime.isRunning = false;
    runtime.abortController = null;
    runtime.stage = null;
    runtime.mode = null;
    runtime.userId = null;
    runtime.plan = [];
  }
}

/**
 * Stop the in-flight drain. Stamps `drainPauseReason: 'manual'` so the wizard
 * banner reflects the cancellation. Returns false if no drain was running.
 */
export function cancelDrain(): boolean {
  if (!runtime.isRunning || !runtime.abortController) return false;
  runtime.abortController.abort();
  return true;
}

export function getDrainProgress(): DrainProgress {
  const state = runtime.userId ? getOnboardingState(runtime.userId) : null;
  const overallProcessed = Object.values(runtime.stageStats).reduce((sum, s) => sum + s.processed, 0);
  const overallTotal = Object.values(runtime.stageStats).reduce((sum, s) => sum + s.total, 0);

  return {
    stage: runtime.stage,
    stages: { ...runtime.stageStats },
    plannedStages: [...runtime.plan],
    running: runtime.isRunning,
    paused: state?.drainPauseReason !== null && state?.drainPauseReason !== undefined,
    pauseReason: state?.drainPauseReason ?? null,
    pausedUntil: state?.drainPausedUntil ?? null,
    mode: runtime.mode ?? state?.drainMode ?? null,
    overallProcessed,
    overallTotal,
    startedAt: state?.drainStartedAt ?? null,
    completedAt: state?.drainCompletedAt ?? null,
  };
}

/**
 * A saved drain that started, never finished, and was never paused, while no
 * drain runs in this process: a restart (or a crash) cut it short. This covers
 * state saved by earlier versions too, whose stage list no longer exists.
 */
function wasInterrupted(state: OnboardingState): boolean {
  return (
    state.drainStartedAt !== null &&
    state.drainCompletedAt === null &&
    state.drainPauseReason === null &&
    state.drainMode !== null &&
    state.drainMode !== 'cron-only'
  );
}

/**
 * Returns a snapshot for a specific user, even when the orchestrator isn't
 * running (e.g. after a server restart). Used by the wizard's progress
 * polling so the UI keeps rendering meaningful state.
 */
export function getDrainProgressForUser(userId: string): DrainProgress {
  if (runtime.isRunning && runtime.userId === userId) return getDrainProgress();

  const state = getOnboardingState(userId);
  const interrupted = wasInterrupted(state);
  return {
    stage: null,
    stages: makeEmptyStageStats(),
    plannedStages: [],
    running: false,
    paused: state.drainPauseReason !== null || interrupted,
    pauseReason: state.drainPauseReason ?? (interrupted ? 'interrupted' : null),
    pausedUntil: state.drainPausedUntil,
    mode: state.drainMode,
    overallProcessed: 0,
    overallTotal: 0,
    startedAt: state.drainStartedAt,
    completedAt: state.drainCompletedAt,
  };
}
