/**
 * Client-safe constants/types for the playtime-source feature. Kept out of
 * db/queries.ts so 'use client' components (triage cards, toggles) can import
 * them without pulling server-only DB code into the browser bundle.
 */

/** Which playtime source actually supplied the hours behind a $/hour figure. */
export type PlaytimeSource = 'hltb' | 'steam_reviews';

/**
 * The stored per-game preference (`user_games.playtime_source`).
 *
 * - `auto`: the automatic purchase basis. A usable Steam reviewer median first,
 *   then story hours (cached or entered), then unknown. Written for every new
 *   membership, or by an explicit "Automatic" selection.
 * - `hltb`: story hours first. Either the legacy default every row had before
 *   `auto` existed, or a deliberate story choice; the two cannot be told apart
 *   for old rows, so both keep exactly their old result until the user moves
 *   them, per game or through the Settings preview (switchToAutomaticBasis).
 * - `steam_reviews`: the reviewer median first, as an explicit choice.
 */
export type PlaytimePreference = 'auto' | 'hltb' | 'steam_reviews';

export const PLAYTIME_PREFERENCES = ['auto', 'hltb', 'steam_reviews'] as const;

/**
 * The preference every new `user_games` row is created with. Set in each
 * insert's VALUES only, never in an ON CONFLICT update, so a re-import or
 * repeat sync of an existing row keeps that row's own preference.
 */
export const NEW_MEMBERSHIP_PLAYTIME_PREFERENCE: PlaytimePreference = 'auto';

/**
 * Normalize a stored preference. No row at all (`null` / `undefined`: a lookup,
 * a LEFT JOIN miss) reads as `auto`, because that is what joining would create.
 * An unrecognized value fails closed to the legacy `hltb` behaviour, never to
 * `auto`.
 */
export function normalizePlaytimePreference(value: string | null | undefined): PlaytimePreference {
  if (value === null || value === undefined) return 'auto';
  if (value === 'auto' || value === 'hltb' || value === 'steam_reviews') return value;
  return 'hltb';
}

/**
 * Story hours only: the main-story duration when it is a finite positive number,
 * else null. Story-progress meanings (completion ratio, "finish soon", remaining
 * hours, the short-game count) read this and never the reviewer median.
 */
export function storyHours(game: { hltbMain?: number | null }): number | null {
  const hours = game.hltbMain;
  return typeof hours === 'number' && Number.isFinite(hours) && hours > 0 ? hours : null;
}

/**
 * After this many consecutive failed/too-small review samples, stop retrying so
 * we don't pound the Steam reviews endpoint for games that never yield a usable
 * sample. Mirrors the HLTB give-up policy.
 */
export const STEAM_PLAYTIME_GIVE_UP_MISSES = 3;

/**
 * Require at least this many usable review playtimes before trusting the median.
 * Below this the sample is too noisy to be honest, so callers mark a miss instead.
 * Shared by the on-demand fetch route and the background backfill so they agree.
 */
export const STEAM_PLAYTIME_MIN_SAMPLE = 20;
