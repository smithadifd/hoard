import { backfillPriceHistory } from '@/lib/sync/prices-history';
import { assessHistoryReach, selfHealDisposition } from '@/lib/sync/history-reach';
import { getITADClient, isITADOutage } from '@/lib/itad/client';
import {
  getGameBackfillState,
  bulkUpdateGameItadIds,
  markPriceHistoryBackfilled,
  incrementPriceHistoryMissCount,
  PRICE_HISTORY_GIVE_UP_MISSES,
} from '@/lib/db/queries';
import { gameIdSchema } from '@/lib/validations';
import {
  apiSuccess,
  apiError,
  apiValidationError,
  apiNotFound,
  withAuth,
} from '@/lib/utils/api';

// ITAD's effective history epoch — matches the manual "All available" depth and the cron backfill.
const FULL_HISTORY_SINCE = new Date('2012-01-01T00:00:00Z');

// Per-game in-flight guard: stops a double page-mount / rapid re-open from firing two
// concurrent ITAD lookups + backfills for the same game before backfilledAt is stamped.
const inFlight = new Set<number>();

/**
 * POST /api/games/:id/prices/ensure-history
 *
 * Idempotent backfill driver for the game detail page. Unlike the manual
 * `.../prices/history` route, this resolves a missing ITAD link, decides via
 * `selfHealDisposition` whether a pull is due (never stamped; or stamped but the
 * stored history is implausibly short of the game's launch and the stamp is older
 * than the retry cooldown), and stamps the backfill marker on success. Safe to fire
 * on every page open — a game whose history reaches launch (or whose stamp is still
 * cooling down / gave up) returns a cheap no-op with no provider call.
 *
 * Every success reply carries `itadLinked` and `missCount` as they stand after this
 * call, so the page can say why a game has no history.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async () => {
    let gameId: number;
    try {
      const { id } = await params;
      const parsed = gameIdSchema.safeParse({ id });
      if (!parsed.success) return apiValidationError('Invalid game ID');
      gameId = parsed.data.id;
    } catch {
      return apiValidationError('Invalid game ID');
    }

    const game = getGameBackfillState(gameId);
    if (!game) return apiNotFound('Game');

    // Reach-aware guard: a stamp only settles the matter when the stored history
    // plausibly reaches launch. A stamped-but-short game (a give-up after transient
    // provider errors, or an empty pull) is retried once per cooldown.
    const reach = assessHistoryReach(game);
    const disposition = selfHealDisposition(
      { priceHistoryBackfilledAt: game.priceHistoryBackfilledAt ?? null, priceHistoryMissCount: game.priceHistoryMissCount, reach },
      new Date(),
      PRICE_HISTORY_GIVE_UP_MISSES,
    );
    if (disposition !== 'due') {
      return apiSuccess({
        status: disposition,
        itadLinked: Boolean(game.itadGameId),
        missCount: game.priceHistoryMissCount,
      });
    }

    if (inFlight.has(gameId)) {
      return apiSuccess({
        status: 'in-progress',
        itadLinked: Boolean(game.itadGameId),
        missCount: game.priceHistoryMissCount,
      });
    }
    inFlight.add(gameId);
    // The link a stamp or miss belongs to; the price check may replace it meanwhile.
    let fetchedLink = game.itadGameId;

    try {
      // Resolve the ITAD link on demand if missing (lookup games never have one).
      let itadGameId = game.itadGameId;
      if (!itadGameId) {
        let lookup;
        try {
          lookup = await getITADClient().lookupBySteamAppId(game.steamAppId);
        } catch (error) {
          // No answer is not "no match": count nothing, so the next open asks again.
          console.error('[POST /api/games/:id/prices/ensure-history] ITAD lookup failed:', error);
          return apiSuccess({
            status: 'lookup-failed',
            itadLinked: false,
            missCount: game.priceHistoryMissCount,
          });
        }
        if (lookup?.found && lookup.game?.id) {
          itadGameId = lookup.game.id;
          bulkUpdateGameItadIds([{ steamAppId: game.steamAppId, itadGameId }]);
        } else {
          // No ITAD match — count the miss and let it retry on a later open (ITAD may
          // link the game in future). Do NOT stamp backfilledAt: that's success-only.
          incrementPriceHistoryMissCount(gameId, null);
          return apiSuccess({
            status: 'no-itad-link',
            itadLinked: false,
            missCount: game.priceHistoryMissCount + 1,
          });
        }
      }

      fetchedLink = itadGameId;
      const result = await backfillPriceHistory(gameId, {
        since: FULL_HISTORY_SINCE,
        onFetch: (link) => {
          fetchedLink = link;
        },
      });
      markPriceHistoryBackfilled(gameId, fetchedLink);
      return apiSuccess({
        status: 'backfilled',
        inserted: result.inserted,
        events: result.events,
        itadLinked: true,
        missCount: 0, // the stamp above resets it
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      console.error('[POST /api/games/:id/prices/ensure-history]', message);
      // An ITAD outage says nothing about this game, so it is not a miss.
      if (!isITADOutage(error)) incrementPriceHistoryMissCount(gameId, fetchedLink);
      return apiError('Failed to backfill price history');
    } finally {
      inFlight.delete(gameId);
    }
  });
}
