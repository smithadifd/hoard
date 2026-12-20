/**
 * HLTB Duration Sync
 *
 * Fetches game duration estimates from HowLongToBeat for all games
 * missing HLTB data (or with stale data older than 90 days).
 * Persists results to the games table for use in value scoring.
 */

import { getHLTBClient, getAndResetHltbApiCalls, HLTBProviderError } from '../hltb/client';
import {
  getGamesForHltbSync,
  updateGameHltbData,
  createSyncLog,
  completeSyncLog,
} from '../db/queries';
import type { SyncResult, ProgressCallback } from './types';
import { SUCCESS_RATE_THRESHOLDS } from './health';

const SIMILARITY_THRESHOLD = 0.4;
const BATCH_SIZE = 100; // Process up to 100 games per sync run
// When HLTB keeps failing to answer, stop the batch instead of hammering it.
const MAX_CONSECUTIVE_PROVIDER_FAILURES = 3;

export async function syncHltb(onProgress?: ProgressCallback, signal?: AbortSignal): Promise<SyncResult> {
  const syncLogId = createSyncLog('hltb');

  try {
    const allGames = getGamesForHltbSync();
    const gamesToSync = allGames.slice(0, BATCH_SIZE);

    console.log(`[HLTBSync] ${allGames.length} games need HLTB data, processing batch of ${gamesToSync.length}`);

    if (gamesToSync.length === 0) {
      completeSyncLog(syncLogId, 'success', 0, undefined, 0, 0, getAndResetHltbApiCalls());
      return {
        stats: { attempted: 0, succeeded: 0, failed: 0, skipped: 0 },
        syncLogId,
        message: 'All games already have HLTB data (refreshes after 90 days)',
      };
    }

    const client = getHLTBClient();
    let attempted = 0;
    let succeeded = 0;
    let failed = 0;
    let skipped = 0;
    let consecutiveProviderFailures = 0;
    let providerDown = false;

    for (const game of gamesToSync) {
      if (signal?.aborted) {
        console.log(`[HLTBSync] Cancelled after ${attempted} games`);
        break;
      }

      onProgress?.(attempted, gamesToSync.length, { gameName: game.title, status: 'processing' });
      attempted++;

      try {
        const result = await client.search(game.title);
        consecutiveProviderFailures = 0;

        if (result && result.similarity >= SIMILARITY_THRESHOLD) {
          updateGameHltbData(game.id, {
            hltbId: parseInt(result.id, 10) || undefined,
            hltbMain: result.gameplayMain > 0 ? result.gameplayMain : undefined,
            hltbMainExtra: result.gameplayMainExtra > 0 ? result.gameplayMainExtra : undefined,
            hltbCompletionist: result.gameplayCompletionist > 0 ? result.gameplayCompletionist : undefined,
          }, false);
          succeeded++;
          onProgress?.(attempted, gamesToSync.length, { gameName: game.title, status: 'matched' });
        } else {
          // Mark as checked with incremented miss count (triggers backoff)
          updateGameHltbData(game.id, {}, true);
          skipped++;
          onProgress?.(attempted, gamesToSync.length, { gameName: game.title, status: 'skipped' });
        }
      } catch (error) {
        // A provider failure is not a miss: leave the game's miss count and
        // last-updated stamp alone so it is retried at the normal cadence.
        console.error(`[HLTBSync] Error searching for "${game.title}":`, error);
        failed++;
        onProgress?.(attempted, gamesToSync.length, { gameName: game.title, status: 'error' });
        if (error instanceof HLTBProviderError) {
          consecutiveProviderFailures++;
          if (consecutiveProviderFailures >= MAX_CONSECUTIVE_PROVIDER_FAILURES) {
            providerDown = true;
            console.warn(`[HLTBSync] Stopping early: HLTB failed to answer ${consecutiveProviderFailures} searches in a row`);
            break;
          }
        } else {
          consecutiveProviderFailures = 0;
        }
      }

      // Rate limiting: 1s between requests (be polite to HLTB)
      if (attempted < gamesToSync.length) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }

    console.log(`[HLTBSync] Done: ${succeeded} matched, ${skipped} skipped, ${failed} failed out of ${attempted}`);
    const successRate = attempted > 0 ? succeeded / attempted : 1;
    const threshold = SUCCESS_RATE_THRESHOLDS['hltb'] ?? 0.2;
    const logStatus = successRate < threshold ? 'partial' : 'success';
    const note = providerDown
      ? `HLTB did not answer: stopped after ${consecutiveProviderFailures} consecutive failures`
      : undefined;
    completeSyncLog(syncLogId, logStatus, succeeded, note, attempted, failed, getAndResetHltbApiCalls());
    return { stats: { attempted, succeeded, failed, skipped }, syncLogId };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    completeSyncLog(syncLogId, 'error', 0, message, undefined, undefined, getAndResetHltbApiCalls());
    throw error;
  }
}
