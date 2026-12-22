/**
 * Onboarding Drain Orchestrator
 *
 * Runs the enrichment pipeline in stages so a brand-new user has charts and
 * scores within minutes instead of waiting nights for cron to catch up.
 *
 * Stages (in order):
 *   1. price-history (primePriceHistory)  — full library, ~1s per game (ITAD)
 *   2. metadata      (refreshMetadata)    — full library, ~3s per game (Steam)
 *   3. hltb          (syncHltb)           — capped at 300 games (HLTB scraper)
 *   4. reviews       (syncReviews)        — full library, ~3s per game (Steam)
 *   5. steam-playtime (syncSteamPlaytime) — reviewer-hours batches, ~3s per game (Steam)
 *
 * Drain modes:
 *   - 'full'      : all 5 stages
 *   - 'lite'      : price-history + metadata only
 *   - 'cron-only' : drain nothing — the wizard step just stamps state and exits
 *
 * Concurrency: module-level guard. Cron callbacks gate on `isDraining()` so
 * scheduled tasks don't compete for the same APIs while the drain runs.
 *
 * Rate-limit handling: any stage that catches a 429-shaped error (or hits a
 * failure-rate floor) flips the drain into a 24h pause. The wizard banner
 * surfaces the pause; cron resumes the queue the next night.
 */

import { isDemoMode } from '@/lib/demo';
import { primePriceHistory } from './price-history-backfill';
import { refreshMetadata } from './metadata';
import { syncHltb } from './hltb';
import { syncReviews } from './reviews';
import { syncSteamPlaytime } from './steam-playtime';
import { updateOnboardingState, getOnboardingState } from '@/lib/onboarding/state';
import { milestones } from '@/lib/onboarding/milestones';
import { createNotification } from '@/lib/notifications/create';
import type {
  DrainMode,
  DrainProgress,
  DrainStage,
  DrainStageProgress,
} from '@/lib/onboarding/types';
import type { SyncResult } from './types';

const HLTB_CAP = 300;
const PAUSE_DURATION_MS = 24 * 60 * 60 * 1000;
const FAILURE_FLOOR_RATIO = 0.8;
const FAILURE_FLOOR_MIN_ATTEMPTS = 10;

// API-call budget per stage. Each stage hard-stops once the cumulative
// `attempted` count crosses the budget (cheap proxy — exact counts live in
// sync_log.api_calls). Values mirror the plan: keep the drain inside one
// quota window per upstream API.
const BUDGETS: Record<DrainStage, number> = {
  'price-history': 3000,
  metadata: 750, // ~1500 Steam calls (2 per game)
  hltb: HLTB_CAP,
  reviews: 500, // ~1000 Steam calls (2 per game)
  'steam-playtime': 500, // up to ~1000 Steam calls (at most 2 review pages per game)
};

const STAGES_BY_MODE: Record<DrainMode, DrainStage[]> = {
  full: ['price-history', 'metadata', 'hltb', 'reviews', 'steam-playtime'],
  lite: ['price-history', 'metadata'],
  'cron-only': [],
};

const STAGE_LABELS: Record<DrainStage, string> = {
  'price-history': 'Price history',
  metadata: 'Metadata',
  hltb: 'HowLongToBeat',
  reviews: 'Reviews',
  'steam-playtime': 'Steam reviewer hours',
};

// Module-level state. The orchestrator is single-instance — Hoard runs as one
// Node process per deployment.
let isRunning = false;
let abortController: AbortController | null = null;
let currentMode: DrainMode | null = null;
let currentStage: DrainStage | null = null;
let currentUserId: string | null = null;
let stageStats: Record<DrainStage, DrainStageProgress> = makeEmptyStageStats();
// Exposed for tests: resolves when the background drain finishes, regardless
// of outcome (complete, paused, cancelled). Production callers should not
// rely on this — use polling via `getDrainProgress()` instead.
let drainCompletion: Promise<void> | null = null;

function makeEmptyStageStats(): Record<DrainStage, DrainStageProgress> {
  return {
    'price-history': { stage: 'price-history', processed: 0, total: 0, apiCalls: 0 },
    metadata: { stage: 'metadata', processed: 0, total: 0, apiCalls: 0 },
    hltb: { stage: 'hltb', processed: 0, total: 0, apiCalls: 0 },
    reviews: { stage: 'reviews', processed: 0, total: 0, apiCalls: 0 },
    'steam-playtime': { stage: 'steam-playtime', processed: 0, total: 0, apiCalls: 0 },
  };
}

export function isDraining(): boolean {
  return isRunning;
}

/**
 * 429 detection. Sync functions catch most upstream errors themselves and
 * stamp `failed++`, so this matches three signals:
 *   - HTTP 429 status text bubbling up via a thrown Error
 *   - "too many requests" / "rate limit" prose from a scraper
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
  'price-history': primePriceHistory,
  metadata: refreshMetadata,
  // syncHltb/syncReviews don't take a userId — they enrich the shared queue
  hltb: (onProgress, signal) => syncHltb(onProgress, signal),
  reviews: (onProgress, signal) => syncReviews(onProgress, signal),
  // Same batch rule as the nightly job (getGamesForSteamPlaytimeSync), and the
  // same per-game lock the game page uses.
  'steam-playtime': (onProgress, signal) => syncSteamPlaytime(onProgress, signal),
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
  const budget = BUDGETS[stage];
  let cumAttempted = 0;
  let cumSucceeded = 0;
  let cumFailed = 0;
  const syncFn = STAGE_SYNC_FNS[stage];

  // For HLTB we cap by attempted count; other stages cap by budget too, but
  // since each underlying syncFn caps each call at its own BATCH_SIZE (100),
  // we just loop until the queue is empty or we hit the budget.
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
      const result = await syncFn(
        (processed, total) => {
          stageStats[stage] = {
            stage,
            processed: cumAttempted + processed,
            total: Math.max(total + cumAttempted, stageStats[stage].total),
            apiCalls: stageStats[stage].apiCalls,
          };
        },
        signal,
        userId,
      );

      cumAttempted += result.stats.attempted;
      cumSucceeded += result.stats.succeeded;
      cumFailed += result.stats.failed;

      stageStats[stage] = {
        stage,
        processed: cumAttempted,
        total: Math.max(stageStats[stage].total, cumAttempted),
        apiCalls: stageStats[stage].apiCalls + result.stats.attempted, // rough proxy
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

/**
 * Kick off the drain in the background. Returns immediately — the caller
 * polls `getDrainProgress()` for status. Throws if the orchestrator is
 * already running.
 */
export function startDrain(options: StartDrainOptions): StartDrainResult {
  if (isDemoMode()) {
    return { started: false, reason: 'demo-mode' };
  }
  if (isRunning) {
    return { started: false, reason: 'already-running' };
  }

  // cron-only: stamp state and exit. The wizard step does the same thing
  // server-side; we keep this here so the API path stays uniform.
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

  isRunning = true;
  abortController = new AbortController();
  currentMode = options.mode;
  currentUserId = options.userId;
  currentStage = null;
  stageStats = makeEmptyStageStats();

  const startedAt = new Date().toISOString();
  updateOnboardingState(options.userId, {
    drainMode: options.mode,
    drainStartedAt: startedAt,
    drainCompletedAt: null,
    drainPauseReason: null,
    drainPausedUntil: null,
  });

  drainCompletion = runDrain(options.mode, options.userId, abortController.signal).catch((err) => {
    console.error('[Drain] Unexpected orchestrator error:', err);
  });

  return { started: true };
}

/**
 * Test-only helper: returns the in-flight drain promise so a test can await
 * a deterministic completion. Production code should not use this.
 */
export function _drainCompletionForTests(): Promise<void> | null {
  return drainCompletion;
}

async function runDrain(
  mode: DrainMode,
  userId: string,
  signal: AbortSignal,
): Promise<void> {
  const stages = STAGES_BY_MODE[mode];
  console.log(`[Drain] Starting ${mode} drain for ${userId} — ${stages.length} stages`);

  // Track which progress milestones we've crossed this run. Lets us fire
  // each one exactly on the stage that crosses it, instead of triggering
  // fireMilestone (and two settings round-trips) for every subsequent stage
  // in the same band.
  let crossed25 = false;
  let crossed50 = false;

  try {
    for (let i = 0; i < stages.length; i++) {
      const stage = stages[i];
      currentStage = stage;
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
        // cross 50%, so a 2-stage lite mode doesn't spam two embeds in a row.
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
    createNotification(userId, 'drain-complete', {
      title: 'Initial enrichment finished',
      body: `Your library has prices, metadata${mode === 'full' ? ', play-time estimates, and reviews' : ''} ready to use.`,
      link: '/',
      metadata: { mode },
    });
    await milestones.drainComplete(userId, mode);
    console.log(`[Drain] All stages complete for ${userId}`);
  } finally {
    isRunning = false;
    abortController = null;
    currentStage = null;
    currentMode = null;
    currentUserId = null;
  }
}

/**
 * Stop the in-flight drain. Stamps `drainPauseReason: 'manual'` so the wizard
 * banner reflects the cancellation. Returns false if no drain was running.
 */
export function cancelDrain(): boolean {
  if (!isRunning || !abortController) return false;
  abortController.abort();
  return true;
}

export function getDrainProgress(): DrainProgress {
  const state = currentUserId ? getOnboardingState(currentUserId) : null;
  const overallProcessed = Object.values(stageStats).reduce((sum, s) => sum + s.processed, 0);
  const overallTotal = Object.values(stageStats).reduce((sum, s) => sum + s.total, 0);

  return {
    stage: currentStage,
    stages: { ...stageStats },
    running: isRunning,
    paused: state?.drainPauseReason !== null && state?.drainPauseReason !== undefined,
    pauseReason: state?.drainPauseReason ?? null,
    pausedUntil: state?.drainPausedUntil ?? null,
    mode: currentMode ?? state?.drainMode ?? null,
    overallProcessed,
    overallTotal,
    startedAt: state?.drainStartedAt ?? null,
    completedAt: state?.drainCompletedAt ?? null,
  };
}

/**
 * Returns a snapshot for a specific user, even when the orchestrator isn't
 * running (e.g. after a server restart). Used by the wizard's progress
 * polling so the UI keeps rendering meaningful state.
 */
export function getDrainProgressForUser(userId: string): DrainProgress {
  if (currentUserId === userId) return getDrainProgress();

  const state = getOnboardingState(userId);
  return {
    stage: null,
    stages: makeEmptyStageStats(),
    running: false,
    paused: state.drainPauseReason !== null,
    pauseReason: state.drainPauseReason,
    pausedUntil: state.drainPausedUntil,
    mode: state.drainMode,
    overallProcessed: 0,
    overallTotal: 0,
    startedAt: state.drainStartedAt,
    completedAt: state.drainCompletedAt,
  };
}
