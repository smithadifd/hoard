/**
 * Manual "Refresh from Steam" for one game.
 *
 * Re-pulls the review summary and store details and re-samples the reviewer
 * playtime median, ignoring the Steam freshness schedules and give-up cap.
 * Stored story times and their provenance are never changed by this action.
 *
 * It deliberately leaves `isReleased` and `isEarlyAccess` alone: the release
 * check and the metadata refresh notice those transitions by comparing old and
 * new values, and send the "out now" and "left Early Access" notifications. A
 * manual refresh that wrote them first would swallow those notifications.
 */

import { eq } from 'drizzle-orm';
import { getDb } from '../db/index';
import { games } from '../db/schema';
import { getSteamClient } from '../steam/client';
import {
  updateGameReviewData,
  updateGameSteamPlaytime,
  recordSteamPlaytimeFailure,
} from '../db/queries';
import { saveStoreDetails } from './store-details';
import { computePlaytimeStats } from '../utils/playtime';
import { STEAM_PLAYTIME_MIN_SAMPLE } from '../playtimeSource';

export interface GameRefreshResult {
  reviews: 'updated' | 'unavailable' | 'error';
  playtime: 'updated' | 'too_few_reviews' | 'error';
}

/** Returns null when the game doesn't exist. */
export async function refreshGameFromSources(gameId: number): Promise<GameRefreshResult | null> {
  const game = getDb()
    .select({
      id: games.id,
      steamAppId: games.steamAppId,
      title: games.title,
    })
    .from(games)
    .where(eq(games.id, gameId))
    .get();
  if (!game) return null;

  const steam = getSteamClient();
  const result: GameRefreshResult = { reviews: 'error', playtime: 'error' };

  // 1. Store details and review summary, saved independently. Only the review
  // write stamps `reviewLastUpdated` (shown as review freshness), so a failed
  // review request never reads as fresh reviews.
  try {
    const details = await steam.getAppDetails(game.steamAppId);
    if (details) saveStoreDetails(game.id, details);
    const reviews = await steam.getReviewSummary(game.steamAppId);
    if (reviews) {
      updateGameReviewData(game.id, {
        reviewScore: Math.round((reviews.total_positive / Math.max(reviews.total_reviews, 1)) * 100),
        reviewCount: reviews.total_reviews,
        reviewDescription: reviews.review_score_desc,
      });
      result.reviews = 'updated';
    } else {
      result.reviews = 'unavailable';
    }
  } catch (error) {
    console.error(`[RefreshGame] Steam details/reviews for "${game.title}":`, error);
  }

  // 2. Reviewer playtime median. Sampled whatever the schedule says.
  try {
    const playtimes = await steam.getReviewPlaytimes(game.steamAppId);
    // null means the Steam request failed: report it, and don't count a miss.
    const stats = playtimes === null ? undefined : computePlaytimeStats(playtimes);
    if (stats === undefined) {
      recordSteamPlaytimeFailure(game.id);
      result.playtime = 'error';
    } else if (stats && stats.sampleSize >= STEAM_PLAYTIME_MIN_SAMPLE) {
      updateGameSteamPlaytime(game.id, stats);
      result.playtime = 'updated';
    } else {
      updateGameSteamPlaytime(game.id, null);
      result.playtime = 'too_few_reviews';
    }
  } catch (error) {
    console.error(`[RefreshGame] Steam playtime for "${game.title}":`, error);
    recordSteamPlaytimeFailure(game.id);
  }

  return result;
}
