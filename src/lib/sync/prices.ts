/**
 * ITAD Price Sync
 *
 * Fetches current prices and historical lows from IsThereAnyDeal
 * for all wishlisted and watchlisted games. Stores results as
 * price snapshots in the database for trend tracking.
 */

import { getEffectiveConfig } from '../config';
import { getITADClient, getAndResetItadApiCalls } from '../itad/client';
import { calculateDealScore, resolvePurchaseBasis } from '../scoring/engine';
import {
  getGamesForPriceSync,
  bulkUpdateGameItadIds,
  insertPriceSnapshot,
  createSyncLog,
  completeSyncLog,
  getFirstUserId,
  getScoringConfig,
} from '../db/queries';
import type { ITADOverviewPrice } from '../itad/types';
import type { SyncResult, ProgressCallback } from './types';
import { BASE_CURRENCY } from './types';
import { SUCCESS_RATE_THRESHOLDS } from './health';
import { relinkItadId } from './itad-relink';
import { MISS_REASONS, saveMissReasons } from './price-check-reasons';
import type { MissReason } from './price-check-reasons';

/** Why a followed game got no price from a run. */
const MISS_LABELS: Record<MissReason, string> = {
  noId: 'no id',
  failedLookup: 'failed lookup',
  sharedId: 'shared id',
  noAnswer: 'no answer',
  noPrice: 'no usable price',
  failedBatch: 'failed batch',
  notSaved: 'not saved',
};

type Misses = Record<MissReason, Array<{ id: number; title: string }>>;

const TITLES_PER_REASON = 20;

function missCounts(misses: Misses): string {
  return MISS_REASONS.map((reason) => `${MISS_LABELS[reason]} ${misses[reason].length}`).join(', ');
}

function missLine(misses: Misses): string {
  return MISS_REASONS.map((reason) => {
    const missed = misses[reason];
    const count = `${MISS_LABELS[reason]} ${missed.length}`;
    if (missed.length === 0) return count;
    const shown = missed.slice(0, TITLES_PER_REASON).map(({ title }) => JSON.stringify(title)).join(', ');
    const rest = missed.length - TITLES_PER_REASON;
    return `${count}: ${shown}${rest > 0 ? ` (+${rest} more)` : ''}`;
  }).join('; ');
}

/** Logs the run's one line about games left without a price, and returns the message. */
function reportMisses(misses: Misses, succeeded: number, linked: number): string {
  console.log(`[PriceSync] Without a price: ${missLine(misses)}`);
  return `Priced ${succeeded} of ${linked} linked games. Without a price: ${missCounts(misses)}.`;
}

function runStatus(succeeded: number, attempted: number): 'success' | 'partial' {
  const successRate = attempted > 0 ? succeeded / attempted : 1;
  return successRate < (SUCCESS_RATE_THRESHOLDS['itad_prices'] ?? 0.5) ? 'partial' : 'success';
}

/** The entry's current price, or null when it has none or it is not in USD. */
function usablePrice(overview: ITADOverviewPrice): { currentPrice: number; regularPrice: number } | null {
  // v2 uses "current" not "price"
  const currentPrice = overview.current?.price?.amount;
  const regularPrice = overview.current?.regular?.amount;
  if (currentPrice === undefined || regularPrice === undefined) return null;

  // Refuse foreign-currency deals — a regional storefront's native-currency amount
  // (e.g. GamesPlanet UK in GBP) charted on the USD axis fabricates sub-ATL dips.
  const currency = overview.current?.price?.currency ?? BASE_CURRENCY;
  if (currency !== BASE_CURRENCY) return null;

  return { currentPrice, regularPrice };
}

/**
 * Detects newly released games. A game held as unreleased is left out of the
 * price check, so this runs even when a run had nothing to price. Its errors
 * are logged and never fail the price check.
 */
async function runReleaseCheck(): Promise<void> {
  try {
    const { checkReleaseStatus } = await import('./releases');
    await checkReleaseStatus();
  } catch (releaseError) {
    console.error('[PriceSync] Release check failed:', releaseError);
  }
}

export async function syncPrices(onProgress?: ProgressCallback, signal?: AbortSignal, userId?: string): Promise<SyncResult> {
  const config = getEffectiveConfig();
  const effectiveUserId = userId ?? getFirstUserId();

  if (!config.itadApiKey) {
    throw new Error('ITAD API Key is required. Configure it in Settings.');
  }

  const syncLogId = createSyncLog('itad_prices');

  try {
    const client = getITADClient();
    const gamesToSync = getGamesForPriceSync(effectiveUserId);

    console.log(`[PriceSync] ${gamesToSync.length} games for price sync`);

    // Every game ends in exactly one place: priced, or one list in `misses`.
    const misses: Misses = {
      noId: [],
      failedLookup: [],
      sharedId: [],
      noAnswer: [],
      noPrice: [],
      failedBatch: [],
      notSaved: [],
    };
    const checkedAt = new Date();
    // Only a finished run replaces the reasons the game page reads.
    const storeReasons = () => {
      if (!signal?.aborted) saveMissReasons(misses, checkedAt);
    };

    if (gamesToSync.length === 0) {
      completeSyncLog(syncLogId, 'success', 0, undefined, 0, 0, getAndResetItadApiCalls());
      storeReasons();
      await runReleaseCheck();
      return { stats: { attempted: 0, succeeded: 0, failed: 0, skipped: 0 }, syncLogId };
    }

    // Step 1: Resolve missing ITAD game IDs
    const gamesNeedingLookup = gamesToSync.filter((g) => !g.itadGameId);
    const failedLookups = new Set<number>();
    if (gamesNeedingLookup.length > 0) console.log(`[PriceSync] Resolving ${gamesNeedingLookup.length} ITAD IDs`);
    if (gamesNeedingLookup.length > 0) {
      const appIds = gamesNeedingLookup.map((g) => g.steamAppId);
      const lookupResults = await client.lookupBySteamAppIds(appIds, (done, total) => {
        // Report lookup progress as "phase 1" of the sync
        onProgress?.(done, total + gamesToSync.length);
      }, undefined, undefined, (appId) => failedLookups.add(appId));

      // Persist resolved ITAD IDs
      const updates: Array<{ steamAppId: number; itadGameId: string }> = [];
      for (const [steamAppId, itadGameId] of lookupResults) {
        updates.push({ steamAppId, itadGameId });
        // Update our in-memory list
        const game = gamesToSync.find((g) => g.steamAppId === steamAppId);
        if (game) game.itadGameId = itadGameId;
      }
      console.log(`[PriceSync] Resolved ${updates.length}/${appIds.length} ITAD IDs`);
      if (updates.length > 0) {
        bulkUpdateGameItadIds(updates);
      }
    }

    // Step 2: Build mapping of ITAD ID → game record for games we can price-check
    const itadToGame = new Map<string, typeof gamesToSync[0]>();
    let linked = 0;
    for (const game of gamesToSync) {
      if (!game.itadGameId) {
        // Only an answer from ITAD may say that it does not know the game.
        (failedLookups.has(game.steamAppId) ? misses.failedLookup : misses.noId).push(game);
        continue;
      }
      linked++;
      const replaced = itadToGame.get(game.itadGameId);
      if (replaced) misses.sharedId.push(replaced);
      itadToGame.set(game.itadGameId, game);
    }

    console.log(`[PriceSync] Fetching prices for ${itadToGame.size} games`);

    // A failed lookup counts as an attempt, so an outage shows in the run's status and health.
    const attempted = linked + misses.failedLookup.length;

    if (itadToGame.size === 0) {
      completeSyncLog(syncLogId, runStatus(0, attempted), 0, undefined, attempted, attempted, getAndResetItadApiCalls());
      const message = reportMisses(misses, 0, linked);
      storeReasons();
      await runReleaseCheck();
      return { stats: { attempted, succeeded: 0, failed: attempted, skipped: 0 }, syncLogId, message };
    }

    let succeeded = 0;
    const handled = new Set<number>();
    // Stores the reply to one overview request, one outcome per requested id.
    const storePrices = (ids: string[], reply: ITADOverviewPrice[]) => {
      // ITAD may repeat an id: the first usable entry wins, wherever it stands.
      const entries = new Map<string, ITADOverviewPrice>();
      for (const overview of reply) {
        const kept = entries.get(overview.id);
        if (!kept || (!usablePrice(kept) && usablePrice(overview))) entries.set(overview.id, overview);
      }

      for (const id of ids) {
        if (signal?.aborted) break;

        const overview = entries.get(id);
        const game = itadToGame.get(id);
        if (!overview || !game) continue;
        handled.add(game.id);

        const usable = usablePrice(overview);
        if (!usable) {
          misses.noPrice.push(game);
          continue;
        }
        const { currentPrice, regularPrice } = usable;
        const { current, lowest } = overview;

        // Guard the historical-low with the same BASE_CURRENCY check applied to
        // current — ITAD's `lowest` shop can differ from `current` and may carry
        // a foreign-currency amount (e.g. GamesPlanet UK in GBP). Storing a raw
        // foreign-currency amount as the USD historical-low would cause a phantom
        // sub-ATL comparison identical to the one fixed for current prices.
        const historicalLowPrice =
          lowest?.price?.currency === BASE_CURRENCY ? lowest.price.amount : undefined;

        // isAtATL is false when historicalLowPrice is undefined (never coerce to 0).
        const isAtATL = historicalLowPrice !== undefined && currentPrice <= historicalLowPrice;

        // Compute deal score for SQL-level sorting using real game data
        let dealScoreValue: number | undefined;
        try {
          const { weights, thresholds } = getScoringConfig();
          const score = calculateDealScore({
            currentPrice,
            regularPrice,
            historicalLow: historicalLowPrice ?? currentPrice,
            reviewPercent: game.reviewScore,
            hltbMainHours: resolvePurchaseBasis({
              playtimePreference: game.playtimeSource,
              hltbMain: game.hltbMain,
              hltbManual: game.hltbManual,
              steamPlaytimeMedian: game.steamPlaytimeMedian,
              steamPlaytimeSampleSize: game.steamPlaytimeSampleSize,
              isReleased: game.isReleased,
            }).hours,
            personalInterest: game.personalInterest ?? 3,
          }, weights, thresholds);
          dealScoreValue = score.overall;
        } catch {
          // Score computation failed — store without score
        }

        // Isolate the DB write per item: a single failing snapshot insert should
        // skip that game and keep going, not abort the loop and lose every
        // remaining game's price data at the outer catch.
        try {
          const outcome = insertPriceSnapshot({
            gameId: game.id,
            store: current?.shop?.name ?? 'Best Price',
            priceCurrent: currentPrice,
            priceRegular: regularPrice,
            discountPercent: current?.cut ?? 0,
            currency: BASE_CURRENCY,
            url: current?.url ?? overview.urls?.game,
            isHistoricalLow: isAtATL,
            historicalLowPrice,
            dealScore: dealScoreValue,
            fetchedItadId: id,
          });
          if (outcome !== 'stored') {
            // The next check asks again, with the new link.
            console.log(`[PriceSync] Price of "${game.title}" (game ${game.id}) not stored: its link was replaced meanwhile`);
            misses.notSaved.push(game);
            continue;
          }

          succeeded++;
          onProgress?.(succeeded, attempted, { gameName: game.title });
        } catch (error) {
          console.error(`[PriceSync] Failed to store snapshot for "${game.title}" (game ${game.id}):`, error);
          misses.notSaved.push(game);
        }
      }
    };

    // Step 3: Fetch overviews (best price + historical low per game) and store them
    const itadIds = [...itadToGame.keys()];
    const failedIds = new Set<string>();
    const noteFailed = (ids: string[]) => {
      for (const id of ids) failedIds.add(id);
    };
    const overviews = await client.getOverview(itadIds, 'US', noteFailed);
    storePrices(itadIds, overviews);

    // Step 4: A stored id that a successful batch did not answer may be dead. Look
    // those games up once. No answer for any game is an outage, so look nothing up.
    // This is optional: the prices above are stored, and no error here fails the run.
    const answered = new Set(overviews.map((o) => o.id).filter((id) => itadToGame.has(id)));
    const unanswered = answered.size > 0
      ? [...itadToGame].filter(([id]) => !answered.has(id) && !failedIds.has(id))
      : [];
    if (unanswered.length > 0 && !signal?.aborted) {
      const newIds: string[] = [];
      try {
        const appIds = unanswered.map(([, game]) => game.steamAppId);
        const titles = new Map<number, string>();
        let failedCount = 0;
        const found = await client.lookupBySteamAppIds(appIds, undefined, signal, titles, () => failedCount++);
        if (failedCount > 0) {
          console.log(`[PriceSync] ${failedCount} of ${appIds.length} lookups of unanswered games failed`);
        }
        if (!signal?.aborted) {
          for (const [oldId, game] of unanswered) {
            const newId = relinkItadId(
              { ...game, itadGameId: oldId },
              found.get(game.steamAppId),
              titles.get(game.steamAppId),
            );
            if (!newId) continue;
            itadToGame.delete(oldId);
            itadToGame.set(newId, game);
            newIds.push(newId);
          }
          if (newIds.length > 0) {
            storePrices(newIds, await client.getOverview(newIds, 'US', noteFailed));
          }
        }
      } catch (error) {
        console.error('[PriceSync] Could not finish looking up unanswered games:', error);
        // Games linked again before the error were never answered for.
        noteFailed(newIds);
      }
    }

    // A cancelled run says nothing about the games it did not reach.
    if (signal?.aborted) {
      console.log(`[PriceSync] Cancelled after ${succeeded} games`);
    } else {
      for (const [id, game] of itadToGame) {
        if (handled.has(game.id)) continue;
        if (failedIds.has(id)) misses.failedBatch.push(game);
        else misses.noAnswer.push(game);
      }
    }
    const skipped = misses.sharedId.length + misses.noAnswer.length + misses.noPrice.length;
    const failed = misses.failedLookup.length + misses.failedBatch.length + misses.notSaved.length;

    completeSyncLog(syncLogId, runStatus(succeeded, attempted), succeeded, undefined, attempted, failed, getAndResetItadApiCalls());
    const message = reportMisses(misses, succeeded, linked);
    storeReasons();

    // Chain alert checking after successful price sync
    try {
      const { checkPriceAlerts } = await import('./alerts');
      await checkPriceAlerts(undefined, effectiveUserId);
    } catch (alertError) {
      console.error('[PriceSync] Alert check failed:', alertError);
    }

    await runReleaseCheck();

    return { stats: { attempted, succeeded, failed, skipped }, syncLogId, message };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    completeSyncLog(syncLogId, 'error', 0, message, undefined, undefined, getAndResetItadApiCalls());
    throw error;
  }
}
