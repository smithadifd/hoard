import { eq } from 'drizzle-orm';
import { getDb } from '@/lib/db/index';
import { games } from '@/lib/db/schema';
import { getSetting } from '@/lib/db/queries';
import { steamPlaytimeDueReason } from '@/lib/freshness';
import { sampleSteamPlaytime } from '@/lib/sync/steam-playtime';
import {
  PLAYTIME_OBSERVATION_PREFIX,
  hasRecordedSteamRead,
  readPlaytimeObservation,
} from '@/lib/sync/steam-playtime-state';
import { apiSuccess, apiError, apiNotFound, apiValidationError, withAuth } from '@/lib/utils/api';
import { gameIdSchema } from '@/lib/validations';

/**
 * POST /api/games/:id/steam-playtime-fetch
 * On-demand Steam-review playtime sample for a single game. Samples only when
 * {@link steamPlaytimeDueReason} says so (the same rule as the nightly batch),
 * and not while the batch is sampling the same game; otherwise returns what's
 * stored. `refreshed` tells the page whether a new median landed and a
 * re-render is worth it.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async () => {
    const { id } = await params;
    const idResult = gameIdSchema.safeParse({ id });
    if (!idResult.success) {
      return apiValidationError('Invalid game ID');
    }

    const gameId = idResult.data.id;

    try {
      const db = getDb();
      const game = db
        .select({
          id: games.id,
          steamAppId: games.steamAppId,
          steamPlaytimeMedian: games.steamPlaytimeMedian,
          steamPlaytimeSampleSize: games.steamPlaytimeSampleSize,
          steamPlaytimeMissCount: games.steamPlaytimeMissCount,
          steamPlaytimeUpdatedAt: games.steamPlaytimeUpdatedAt,
          isReleased: games.isReleased,
          releaseDate: games.releaseDate,
        })
        .from(games)
        .where(eq(games.id, gameId))
        .get();

      if (!game) {
        return apiNotFound('Game');
      }

      const stored = {
        steamPlaytimeMedian: game.steamPlaytimeMedian ?? null,
        steamPlaytimeSampleSize: game.steamPlaytimeSampleSize ?? null,
        refreshed: false,
      };

      // Not due (fresh median, unreleased, or inside a retry backoff): no Steam call.
      const observation = readPlaytimeObservation(getSetting(`${PLAYTIME_OBSERVATION_PREFIX}${game.id}`));
      if (steamPlaytimeDueReason(game, hasRecordedSteamRead(observation), new Date()) === null) {
        return apiSuccess(stored);
      }

      // An unreadable or throttled response records a failure, never a miss,
      // so an outage does not push the next sample out. A too-small sample
      // records a miss and keeps any median already stored.
      const result = await sampleSteamPlaytime(game);
      if (result !== 'busy' && result.outcome === 'sample' && result.stats) {
        return apiSuccess({
          steamPlaytimeMedian: result.stats.medianHours,
          steamPlaytimeSampleSize: result.stats.sampleSize,
          refreshed: true,
        });
      }
      return apiSuccess(stored);
    } catch (error) {
      console.error('[POST /api/games/:id/steam-playtime-fetch]', error);
      return apiError('Failed to fetch Steam playtime');
    }
  });
}
