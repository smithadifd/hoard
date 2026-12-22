/**
 * Steam-Review Playtime Sampling
 *
 * Samples reviewer playtime medians so the playtime-divergence signal
 * (reviewer hours vs story length) has data without opening each game's page.
 * Every Steam reviewer-playtime read goes through {@link applyReviewPlaytimeRead},
 * so the nightly batch, the game page and the manual refresh classify a
 * response the same way:
 *   - a complete read with at least STEAM_PLAYTIME_MIN_SAMPLE positive
 *     playtimes stores the median and resets the miss count,
 *   - a complete read with fewer is a real miss and lengthens the backoff,
 *   - an unreadable or throttled response is a failure: the cached median, its
 *     timestamp and the miss count stay as they were.
 *
 * Bounded + gentle by design (free, low-friction tenet):
 *   - the batch comes from {@link getGamesForSteamPlaytimeSync}: wishlist games
 *     first, a share of owned games, deduplicated, at most BATCH_SIZE per run,
 *   - 3s between games (the reviews endpoint shares the ~200 req / 5 min
 *     Steam budget),
 *   - the run stops at the first throttled response and on cancellation; the
 *     games it did not reach stay due for the next run,
 *   - a game is never sampled twice at once (batch and game page share a lock).
 */

import { getSteamClient, getAndResetSteamApiCalls, type ReviewPlaytimeRead } from '../steam/client';
import {
  getGamesForSteamPlaytimeSync,
  updateGameSteamPlaytime,
  recordSteamPlaytimeFailure,
  createSyncLog,
  completeSyncLog,
} from '../db/queries';
import { computePlaytimeStats, type PlaytimeStats } from '../utils/playtime';
import { STEAM_PLAYTIME_MIN_SAMPLE } from '../playtimeSource';
import { STEAM_PLAYTIME_BATCH_SIZE } from '../freshness';
import type { SyncResult, ProgressCallback } from './types';
import { SUCCESS_RATE_THRESHOLDS, syncSuccessRate } from './health';

const DELAY_MS = 3000; // Reviews endpoint shares the ~200 req / 5 min Steam budget

/** `sample`: median stored. `small`: real miss. `failure`/`throttled`: nothing changed but the attempt record. */
export type SteamPlaytimeOutcome = 'sample' | 'small' | 'failure' | 'throttled';

export interface SteamPlaytimeApplied {
  outcome: SteamPlaytimeOutcome;
  stats: PlaytimeStats | null;
}

/** Record one Steam reviewer-playtime read against a game. */
export function applyReviewPlaytimeRead(gameId: number, read: ReviewPlaytimeRead): SteamPlaytimeApplied {
  if (read.status !== 'complete') {
    recordSteamPlaytimeFailure(gameId);
    return { outcome: read.status === 'throttled' ? 'throttled' : 'failure', stats: null };
  }
  const stats = computePlaytimeStats(read.playtimes);
  if (stats && stats.sampleSize >= STEAM_PLAYTIME_MIN_SAMPLE) {
    updateGameSteamPlaytime(gameId, stats); // stores median + resets miss count + recomputes deal score
    return { outcome: 'sample', stats };
  }
  updateGameSteamPlaytime(gameId, null); // too small / no sample → increments miss count (backoff)
  return { outcome: 'small', stats: null };
}

// Shared through globalThis: route handlers and the scheduler can load
// separate copies of this module.
const IN_FLIGHT_KEY = Symbol.for('hoard.steamPlaytime.inFlight');
const registry = globalThis as unknown as Record<symbol, Set<number> | undefined>;
const inFlight: Set<number> = registry[IN_FLIGHT_KEY] ?? (registry[IN_FLIGHT_KEY] = new Set<number>());

/**
 * Read and record one game's reviewer playtimes, unless the same game is
 * already being sampled (`busy`, no Steam call). A thrown request is recorded
 * as a failure and rethrown.
 */
export async function sampleSteamPlaytime(
  game: { id: number; steamAppId: number },
): Promise<SteamPlaytimeApplied | 'busy'> {
  if (inFlight.has(game.id)) return 'busy';
  inFlight.add(game.id);
  try {
    let read: ReviewPlaytimeRead;
    try {
      read = await getSteamClient().readReviewPlaytimes(game.steamAppId);
    } catch (error) {
      recordSteamPlaytimeFailure(game.id);
      throw error;
    }
    return applyReviewPlaytimeRead(game.id, read);
  } finally {
    inFlight.delete(game.id);
  }
}

/** Wait between games; resolves early when the run is cancelled. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

export async function syncSteamPlaytime(
  onProgress?: ProgressCallback,
  signal?: AbortSignal,
): Promise<SyncResult> {
  const syncLogId = createSyncLog('steam_playtime');

  try {
    const gamesToSync = getGamesForSteamPlaytimeSync().slice(0, STEAM_PLAYTIME_BATCH_SIZE);

    console.log(`[SteamPlaytimeSync] Processing a batch of ${gamesToSync.length} games due a playtime sample`);

    if (gamesToSync.length === 0) {
      completeSyncLog(syncLogId, 'success', 0, undefined, 0, 0, getAndResetSteamApiCalls());
      return {
        stats: { attempted: 0, succeeded: 0, failed: 0, skipped: 0 },
        syncLogId,
        message: 'No wishlist or library games are due a playtime sample',
      };
    }

    let attempted = 0;
    let succeeded = 0;
    let failed = 0;
    let skipped = 0;
    let throttled = false;
    let cancelled = false;

    for (let index = 0; index < gamesToSync.length; index++) {
      const game = gamesToSync[index];
      if (signal?.aborted) {
        cancelled = true;
        console.log(`[SteamPlaytimeSync] Cancelled after ${attempted} games`);
        break;
      }

      onProgress?.(index, gamesToSync.length, { gameName: game.title, status: 'processing' });

      let outcome: SteamPlaytimeOutcome;
      try {
        const result = await sampleSteamPlaytime(game);
        // The game page is sampling this game right now: leave it to that read.
        if (result === 'busy') {
          onProgress?.(index + 1, gamesToSync.length, { gameName: game.title, status: 'skipped' });
          continue;
        }
        outcome = result.outcome;
      } catch (error) {
        console.error(`[SteamPlaytimeSync] Error sampling "${game.title}":`, error);
        outcome = 'failure';
      }
      attempted++;

      if (outcome === 'sample') {
        succeeded++;
        onProgress?.(index + 1, gamesToSync.length, { gameName: game.title, status: 'matched' });
      } else if (outcome === 'small') {
        skipped++;
        onProgress?.(index + 1, gamesToSync.length, { gameName: game.title, status: 'skipped' });
      } else {
        failed++;
        onProgress?.(index + 1, gamesToSync.length, { gameName: game.title, status: 'error' });
      }

      // Throttled: stop here. The games not reached keep their state and stay
      // due, so the next run picks them up.
      if (outcome === 'throttled') {
        throttled = true;
        console.warn(`[SteamPlaytimeSync] Steam throttled the reviews endpoint; stopping after ${attempted} games`);
        break;
      }

      // Rate limit: space requests so we stay polite to the Steam reviews endpoint.
      if (index < gamesToSync.length - 1) await pause(DELAY_MS, signal);
    }

    const message = `${succeeded} sampled, ${skipped} too few reviews, ${failed} failed out of ${attempted}` +
      (throttled ? '; stopped: Steam throttled' : cancelled ? '; cancelled' : '');
    console.log(`[SteamPlaytimeSync] Done: ${message}`);
    // Too-few-reviews games are expected skips; only failed fetches count against the rate.
    const successRate = syncSuccessRate('steam_playtime', { attempted, succeeded, skipped });
    const threshold = SUCCESS_RATE_THRESHOLDS['steam_playtime'] ?? 0.3;
    const logStatus = throttled || successRate < threshold ? 'partial' : 'success';
    completeSyncLog(syncLogId, logStatus, succeeded, undefined, attempted, failed, getAndResetSteamApiCalls());
    return { stats: { attempted, succeeded, failed, skipped }, syncLogId, message, throttled };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    completeSyncLog(syncLogId, 'error', 0, message, undefined, undefined, getAndResetSteamApiCalls());
    throw error;
  }
}
