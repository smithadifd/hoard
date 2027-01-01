/**
 * Steam Wishlist Sync
 *
 * Fetches wishlisted games from Steam via IWishlistService/GetWishlist/v1.
 * The new API only returns appid, priority, and date_added — no metadata.
 * For games not already in the DB, we fetch names from Steam appdetails.
 */

import { eq, and, inArray, sql } from 'drizzle-orm';
import { getSteamClient, getAndResetSteamApiCalls } from '../steam/client';
import {
  upsertGameFromSteam,
  upsertUserGame,
  getExistingGamesByAppIds,
  createSyncLog,
  completeSyncLog,
  getFirstUserId,
  updateUserGame,
  getRecentSyncStats,
} from '../db/queries';
import { getDb } from '../db/index';
import { games, userGames } from '../db/schema';
import type { SyncResult, ProgressCallback } from './types';

export async function syncWishlist(onProgress?: ProgressCallback, signal?: AbortSignal, userId?: string): Promise<SyncResult> {
  const effectiveUserId = userId ?? getFirstUserId();
  const syncLogId = createSyncLog('steam_wishlist');

  try {
    const client = getSteamClient();
    // Taken before the request: a row written after this may be newer than the answer.
    const askedAt = new Date().toISOString();
    const wishlistEntries = await client.getWishlist();

    if (wishlistEntries.length === 0) {
      // Steam answers a private wishlist, a shape change and a genuinely empty
      // wishlist the same way. Nothing is changed either way, but when the last
      // finished run saw items, an empty answer is not a clean success.
      const previous = getRecentSyncStats('steam_wishlist', 5).find(
        (r) => r.id !== syncLogId && (r.status === 'success' || r.status === 'partial'),
      );
      if ((previous?.itemsProcessed ?? 0) > 0) {
        completeSyncLog(
          syncLogId,
          'partial',
          0,
          `Steam returned an empty wishlist, but the previous run synced ${previous?.itemsProcessed} items. Nothing was changed. Check the wishlist is public.`,
          0,
          0,
          getAndResetSteamApiCalls(),
        );
        return { stats: { attempted: 0, succeeded: 0, failed: 0, skipped: 0 }, syncLogId };
      }
      completeSyncLog(syncLogId, 'success', 0, undefined, 0, 0, getAndResetSteamApiCalls());
      return { stats: { attempted: 0, succeeded: 0, failed: 0, skipped: 0 }, syncLogId };
    }

    const appIds = wishlistEntries.map((e) => e.appid);
    const total = wishlistEntries.length;

    // Steam's date_added is the only honest source of wishlist age (Hoard's created_at
    // reflects when the row entered Hoard, not when it was wishlisted). Capture it here;
    // upsertUserGame stores it set-if-null so it stays stable across syncs.
    const wishlistedAtByAppId = new Map<number, string>();
    for (const e of wishlistEntries) {
      if (e.date_added) wishlistedAtByAppId.set(e.appid, new Date(e.date_added * 1000).toISOString());
    }

    // Fetch locally-removed app IDs so sync does not re-add them
    const db = getDb();
    const removedRows = db
      .select({ steamAppId: games.steamAppId })
      .from(games)
      .innerJoin(userGames, eq(games.id, userGames.gameId))
      .where(
        and(
          eq(userGames.userId, effectiveUserId),
          sql`${userGames.wishlistRemovedAt} IS NOT NULL`
        )
      )
      .all();
    const removedAppIds = new Set(removedRows.map((r) => r.steamAppId));

    // Removal candidates: rows absent from Steam's answer.
    const steamAppIdSet = new Set(appIds);
    const readAbsentWishlisted = () => db
      .select({ gameId: userGames.gameId, steamAppId: games.steamAppId, updatedAt: userGames.updatedAt })
      .from(userGames)
      .innerJoin(games, eq(games.id, userGames.gameId))
      .where(
        and(
          eq(userGames.userId, effectiveUserId),
          eq(userGames.isWishlisted, true),
          sql`${userGames.wishlistRemovedAt} IS NULL`,
          // Hoard-only wishlist entries were never on Steam — don't auto-remove them.
          sql`COALESCE(${userGames.wishlistedLocally}, 0) = 0`
        )
      )
      .all()
      .filter((row) => !steamAppIdSet.has(row.steamAppId));

    const removalEligibility = and(
      eq(userGames.userId, effectiveUserId),
      sql`${userGames.wishlistRemovedAt} IS NOT NULL`,
      eq(userGames.isWishlisted, false),
      sql`COALESCE(${userGames.isOwned}, 0) = 0`
    );
    const readAbsentRemoved = () => db
      .select({ gameId: userGames.gameId, steamAppId: games.steamAppId, updatedAt: userGames.updatedAt })
      .from(games)
      .innerJoin(userGames, eq(games.id, userGames.gameId))
      .where(removalEligibility)
      .all()
      .filter((row) => !steamAppIdSet.has(row.steamAppId));

    // Judge them as they stand when the answer arrives. A row another sync or the
    // game page writes later is left for the next run.
    const firstAbsentWishlisted = new Set(readAbsentWishlisted().map((row) => row.gameId));
    const firstAbsentRemoved = new Set(readAbsentRemoved().map((row) => row.gameId));
    // Every write of the wishlist flag sets updatedAt to an ISO time, so the strings
    // compare in time order. An equal time counts as newer, so that row is kept too.
    // A row still holding SQLite's default format predates the run.
    const unwrittenSinceAsked = (row: { updatedAt: string }) => row.updatedAt < askedAt;

    // Check which games already exist in the DB
    const existing = getExistingGamesByAppIds(appIds);

    // Games already in DB: just mark as wishlisted (fast path)
    let processed = 0;
    let skipped = 0;
    const needDetails: number[] = [];

    for (const entry of wishlistEntries) {
      if (signal?.aborted) {
        console.log(`[WishlistSync] Cancelled after ${processed} games`);
        break;
      }
      // Keep a removal until a confirmed whole Steam answer has omitted the game.
      if (removedAppIds.has(entry.appid)) {
        skipped++;
        onProgress?.(processed + skipped, total, { gameName: '[skipped — locally removed]' });
        continue;
      }
      const found = existing.get(entry.appid);
      if (found) {
        // Game exists — flag as wishlisted. Clear wishlistedLocally: it's now on
        // Steam's wishlist, so reconcile a previously Hoard-only entry into a
        // normal synced one.
        upsertUserGame(found.id, { isWishlisted: true, wishlistedLocally: false, wishlistedAt: wishlistedAtByAppId.get(entry.appid) }, effectiveUserId);
        processed++;
        onProgress?.(processed, total, { gameName: found.title });
      } else {
        needDetails.push(entry.appid);
      }
    }

    // New games: fetch name from Steam Store API (rate-limited)
    let failed = 0;
    for (const appId of needDetails) {
      if (signal?.aborted) {
        console.log(`[WishlistSync] Cancelled after ${processed} games`);
        break;
      }
      // Skip locally-removed games (guard for needDetails path)
      if (removedAppIds.has(appId)) {
        processed++;
        onProgress?.(processed, total, { gameName: '[skipped — locally removed]' });
        continue;
      }

      try {
        const details = await client.getAppDetails(appId);
        const title = details?.name ?? `App ${appId}`;

        const gameId = upsertGameFromSteam({
          steamAppId: appId,
          title,
          headerImageUrl: details?.header_image,
          description: details?.short_description,
          releaseDate: details?.release_date?.date,
          developer: details?.developers?.[0],
          publisher: details?.publishers?.[0],
          isReleased: details?.release_date?.coming_soon === true ? false : details?.release_date ? true : undefined,
        });

        upsertUserGame(gameId, { isWishlisted: true, wishlistedLocally: false, wishlistedAt: wishlistedAtByAppId.get(appId) }, effectiveUserId);

        // Enrich with review data
        const reviews = await client.getReviewSummary(appId);
        if (reviews) {
          upsertGameFromSteam({
            steamAppId: appId,
            title,
            reviewScore: Math.round(
              (reviews.total_positive / Math.max(reviews.total_reviews, 1)) * 100
            ),
            reviewCount: reviews.total_reviews,
            reviewDescription: reviews.review_score_desc,
          });
        }

        processed++;
        onProgress?.(processed, total, { gameName: title });
      } catch (error) {
        console.error(`[WishlistSync] Failed to process app ${appId}:`, error);
        failed++;
      }

      // Rate limit: Steam Store API allows ~200 requests / 5 min.
      // We make 2 calls per game (appdetails + reviews), so 3s per game.
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }

    // Auto-remove only after Steam's independent count confirms a whole answer.
    const candidates = firstAbsentWishlisted.size + firstAbsentRemoved.size;
    // Ask once per run. A run with candidates depends on the answer, so a failed
    // request fails the sync as it always has. Any other run asks only so the
    // count can be logged: a failed or missing answer there changes nothing.
    let count: number | null = null;
    if (!signal?.aborted) {
      if (candidates > 0) {
        count = await client.getWishlistItemCount();
      } else {
        try {
          count = await client.getWishlistItemCount();
        } catch {
          count = null;
        }
      }
    }
    // Numbers only, so that a person can compare Steam's count with the answer.
    console.log(
      `[WishlistSync] Item count: count=${count ?? null} returned=${steamAppIdSet.size} imported=${processed} skipped=${skipped} failed=${failed}`
    );
    if (candidates > 0) {
      if (count === steamAppIdSet.size && !signal?.aborted) {
        // Re-read after the await: a library sync may have bought a candidate.
        // Act only on rows that were candidates at the first read as well and that
        // nobody has written since the run asked Steam for the list.
        const absentWishlisted = readAbsentWishlisted()
          .filter((row) => firstAbsentWishlisted.has(row.gameId) && unwrittenSinceAsked(row));
        for (const row of absentWishlisted) {
          updateUserGame(row.gameId, { isWishlisted: false }, effectiveUserId);
        }
        if (absentWishlisted.length > 0) {
          console.log(`[WishlistSync] Removed ${absentWishlisted.length} game(s) no longer on Steam wishlist`);
        }

        // Include stamps created by the removals above, as well as older ones.
        const removedNow = new Set(absentWishlisted.map((row) => row.gameId));
        const absentRemoved = readAbsentRemoved()
          .filter((row) => (firstAbsentRemoved.has(row.gameId) && unwrittenSinceAsked(row)) || removedNow.has(row.gameId));
        if (absentRemoved.length > 0) {
          db.update(userGames)
            .set({ wishlistRemovedAt: null })
            .where(and(
              removalEligibility,
              inArray(userGames.gameId, absentRemoved.map((row) => row.gameId))
            ))
            .run();
        }
      } else {
        console.warn(
          `[WishlistSync] Reconciliation held back: count=${count} returned=${steamAppIdSet.size} candidates=${candidates}`
        );
      }
    }

    completeSyncLog(syncLogId, 'success', processed, undefined, total, failed, getAndResetSteamApiCalls());
    return { stats: { attempted: total, succeeded: processed, failed, skipped }, syncLogId };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    completeSyncLog(syncLogId, 'error', 0, message, undefined, undefined, getAndResetSteamApiCalls());
    throw error;
  }
}
