/**
 * Replacing a stored ITAD id that no longer returns anything.
 *
 * The price check and the history backfill each look the game up by Steam app id
 * in their own way, then ask this one rule whether the answer may be saved.
 * Any doubt keeps the stored id.
 */

import { and, eq, ne } from 'drizzle-orm';
import { getDb } from '../db/index';
import { games } from '../db/schema';
import { bulkUpdateGameItadIds } from '../db/queries';

export interface RelinkCandidate {
  id: number;
  steamAppId: number;
  title: string;
  itadGameId: string;
}

/**
 * Save `foundId`, which ITAD returned for this game's Steam app id, when it
 * differs from the stored id and no other game holds it. Returns the saved id,
 * or null when the stored id stays. `foundTitle` is ITAD's title for `foundId`;
 * it is only logged, and never stops a relink.
 */
export function relinkItadId(
  game: RelinkCandidate,
  foundId: string | undefined,
  foundTitle?: string,
): string | null {
  const newId = foundId || null;
  if (newId === null) return null;
  if (newId === game.itadGameId) return null;

  try {
    const holder = getDb()
      .select({ id: games.id })
      .from(games)
      .where(and(eq(games.itadGameId, newId), ne(games.id, game.id)))
      .get();
    if (holder) return null;

    bulkUpdateGameItadIds([{ steamAppId: game.steamAppId, itadGameId: newId }]);
  } catch (error) {
    console.error(`[ItadRelink] Could not save a new ITAD id for "${game.title}" (game ${game.id}):`, error);
    return null;
  }

  const titles = foundTitle && foundTitle !== game.title
    ? `; title in Hoard "${game.title}", at IsThereAnyDeal "${foundTitle}"`
    : '';
  console.log(
    `[ItadRelink] "${game.title}" (Steam app ${game.steamAppId}): ITAD id ${game.itadGameId} replaced by ${newId}${titles}`,
  );
  return newId;
}
