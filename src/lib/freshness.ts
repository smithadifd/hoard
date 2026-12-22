/**
 * When Steam-derived data is due for another look.
 *
 * Steam data on a new game moves fast: the review count climbs from zero in the
 * first days after launch, and the reviewer-playtime median only becomes
 * meaningful once enough players have written reviews. Pre-release attempts
 * find nothing at all. These rules keep young games fresh and never let a
 * pre-launch miss turn into a permanent give-up.
 *
 * Pure and client-safe: callers pass `now`, and nothing here touches the DB.
 */

import { parseReleaseDate } from '@/lib/utils/releaseDate';
import { STEAM_PLAYTIME_GIVE_UP_MISSES } from '@/lib/playtimeSource';

const DAY_MS = 24 * 60 * 60 * 1000;

/** A game counts as "young" for this many days after launch. */
export const YOUNG_GAME_WINDOW_DAYS = 90;

/** Young games get their reviewer-playtime median re-sampled this often. */
export const STEAM_PLAYTIME_YOUNG_REFRESH_DAYS = 7;
/** Established games get their median re-sampled this often. */
export const STEAM_PLAYTIME_REFRESH_DAYS = 90;
/** Minimum spacing between attempts after a miss, while under the give-up cap. */
export const STEAM_PLAYTIME_MISS_RETRY_DAYS = 2;
/** Spacing between attempts once the give-up cap is reached. Never permanent. */
export const STEAM_PLAYTIME_GAVE_UP_RETRY_DAYS = 30;

/** Young games with no HLTB match are retried this often, whatever their miss count. */
export const HLTB_YOUNG_RETRY_DAYS = 7;

/** Young games jump the metadata-refresh queue once their data is this old. */
export const METADATA_YOUNG_REFRESH_DAYS = 1;

function daysSince(iso: string | null | undefined, now: Date): number | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return null;
  return (now.getTime() - t) / DAY_MS;
}

/**
 * Days since the game launched, or null when the release date is unknown or too
 * vague (quarter/year only) to anchor a window. Negative for future dates.
 */
export function daysSinceRelease(releaseDate: string | null | undefined, now: Date): number | null {
  const parsed = parseReleaseDate(releaseDate);
  if (!parsed.date || (parsed.precision !== 'day' && parsed.precision !== 'month')) return null;
  return (now.getTime() - parsed.date.getTime()) / DAY_MS;
}

/** Released (per Steam), and launched within {@link YOUNG_GAME_WINDOW_DAYS}. */
export function isYoungGame(
  game: { isReleased: boolean | null | undefined; releaseDate: string | null | undefined },
  now: Date,
): boolean {
  if (game.isReleased === false) return false;
  const days = daysSinceRelease(game.releaseDate, now);
  return days !== null && days >= 0 && days <= YOUNG_GAME_WINDOW_DAYS;
}

export interface SteamPlaytimeState {
  isReleased: boolean | null | undefined;
  releaseDate: string | null | undefined;
  steamPlaytimeMedian: number | null | undefined;
  steamPlaytimeUpdatedAt: string | null | undefined;
  steamPlaytimeMissCount: number | null | undefined;
}

/**
 * Whether the reviewer-playtime median should be (re)sampled now.
 *
 * - Unreleased games are never sampled: there are no reviews to sample, and a
 *   miss then must not count against the game after launch.
 * - No median yet: retry every {@link STEAM_PLAYTIME_MISS_RETRY_DAYS} days while
 *   under the give-up cap, then every {@link STEAM_PLAYTIME_GAVE_UP_RETRY_DAYS}
 *   days. A small game can cross the sample threshold months after launch.
 * - Median stored: re-sample weekly while the game is young, then every
 *   {@link STEAM_PLAYTIME_REFRESH_DAYS} days.
 */
export function isSteamPlaytimeDue(game: SteamPlaytimeState, now: Date): boolean {
  if (game.isReleased === false) return false;
  const age = daysSince(game.steamPlaytimeUpdatedAt, now);
  if (age === null) return true;

  const hasMedian = game.steamPlaytimeMedian !== null && game.steamPlaytimeMedian !== undefined;
  // A failed re-sample leaves the cached median intact, but must not postpone
  // the next useful sample for another quarter.
  if (hasMedian && (game.steamPlaytimeMissCount ?? 0) === 0) {
    const interval = isYoungGame(game, now) ? STEAM_PLAYTIME_YOUNG_REFRESH_DAYS : STEAM_PLAYTIME_REFRESH_DAYS;
    return age >= interval;
  }

  const gaveUp = (game.steamPlaytimeMissCount ?? 0) >= STEAM_PLAYTIME_GIVE_UP_MISSES;
  return age >= (gaveUp ? STEAM_PLAYTIME_GAVE_UP_RETRY_DAYS : STEAM_PLAYTIME_MISS_RETRY_DAYS);
}

/** Games sampled per scheduled run. */
export const STEAM_PLAYTIME_BATCH_SIZE = 50;
/** Batch slots held for owned games that are not on any wishlist. */
export const STEAM_PLAYTIME_OWNED_SLOTS = 10;
/** Most catch-up entries (see {@link steamPlaytimeDueReason}) in one batch. */
export const STEAM_PLAYTIME_CATCH_UP_PER_RUN = 10;

/**
 * Why a game is due a reviewer-playtime sample:
 * - `missing`: no median yet, and due per {@link isSteamPlaytimeDue}.
 * - `refresh`: a stored median has aged out, or a re-sample is retrying.
 * - `catch_up`: not due on its backoff, but its misses predate attempt
 *   tracking and no readable Steam response has been recorded since. Earlier
 *   code counted an unreadable response as a miss, so an outage could park a
 *   game on the long give-up backoff. One readable answer (a sample or a real
 *   small one) ends catch-up for that game, and the normal backoff applies.
 */
export type SteamPlaytimeDueReason = 'missing' | 'refresh' | 'catch_up';

export function steamPlaytimeDueReason(
  game: SteamPlaytimeState,
  hasRecordedRead: boolean,
  now: Date,
): SteamPlaytimeDueReason | null {
  if (game.isReleased === false) return null;
  const hasMedian = game.steamPlaytimeMedian !== null && game.steamPlaytimeMedian !== undefined;
  if (isSteamPlaytimeDue(game, now)) return hasMedian ? 'refresh' : 'missing';
  if (!hasRecordedRead && (game.steamPlaytimeMissCount ?? 0) > 0) return 'catch_up';
  return null;
}

export interface SteamPlaytimeCandidate extends SteamPlaytimeState {
  id: number;
  reviewCount: number | null | undefined;
  /** On at least one user's wishlist (not locally removed). */
  wishlisted: boolean;
  /** Owned by at least one user. */
  owned: boolean;
  /** Last sampling attempt of any outcome, or null if none is recorded. */
  lastAttemptAt: string | null;
  hasRecordedRead: boolean;
}

export interface SteamPlaytimeBatchOptions {
  batchSize?: number;
  ownedSlots?: number;
  catchUpLimit?: number;
}

function compareCandidates(a: SteamPlaytimeCandidate, b: SteamPlaytimeCandidate): number {
  const aHas = a.steamPlaytimeMedian !== null && a.steamPlaytimeMedian !== undefined ? 1 : 0;
  const bHas = b.steamPlaytimeMedian !== null && b.steamPlaytimeMedian !== undefined ? 1 : 0;
  if (aHas !== bHas) return aHas - bHas;
  // Never-attempted first, then the longest-waiting: a game that keeps failing
  // moves behind the rest of its tier instead of holding the head of the queue.
  if (a.lastAttemptAt !== b.lastAttemptAt) {
    if (a.lastAttemptAt === null) return -1;
    if (b.lastAttemptAt === null) return 1;
    return a.lastAttemptAt < b.lastAttemptAt ? -1 : 1;
  }
  const reviews = (b.reviewCount ?? 0) - (a.reviewCount ?? 0);
  return reviews !== 0 ? reviews : a.id - b.id;
}

/**
 * Spread `minor` evenly through `major`, so an early stop still reaches some of
 * both. The head of `major` always goes first.
 */
function interleave<T>(major: T[], minor: T[]): T[] {
  const total = major.length + minor.length;
  const slots = new Set(minor.map((_, k) => {
    const slot = Math.floor(((k + 0.5) * total) / minor.length);
    return major.length > 0 ? Math.max(1, slot) : slot;
  }));
  const out: T[] = [];
  let a = 0;
  let b = 0;
  for (let i = 0; i < total; i++) {
    if ((slots.has(i) && b < minor.length) || a >= major.length) out.push(minor[b++]);
    else out.push(major[a++]);
  }
  return out;
}

/**
 * The bounded sampling batch, shared by every automatic caller.
 *
 * Candidates arrive one row per game (deduplicated across users and
 * collections). Wishlist games come first: a game on any wishlist is sampled
 * as a wishlist game even if someone also owns it. Up to
 * {@link STEAM_PLAYTIME_OWNED_SLOTS} slots go to owned-only games whenever any
 * are due, so the library advances under constant wishlist pressure; unused
 * slots on either side go to the other. Catch-up entries are capped per batch.
 * Within each side, games with no median come first, then the least recently
 * attempted. Owned games are spread through the batch rather than appended, so
 * a run cut short by throttling or cancellation still reaches some of them.
 */
export function planSteamPlaytimeBatch<T extends SteamPlaytimeCandidate>(
  candidates: T[],
  now: Date,
  options: SteamPlaytimeBatchOptions = {},
): Array<T & { reason: SteamPlaytimeDueReason }> {
  const batchSize = options.batchSize ?? STEAM_PLAYTIME_BATCH_SIZE;
  const ownedSlots = Math.min(options.ownedSlots ?? STEAM_PLAYTIME_OWNED_SLOTS, batchSize);
  const catchUpLimit = options.catchUpLimit ?? STEAM_PLAYTIME_CATCH_UP_PER_RUN;

  const wishlist: Array<T & { reason: SteamPlaytimeDueReason }> = [];
  const owned: Array<T & { reason: SteamPlaytimeDueReason }> = [];
  const seen = new Set<number>();
  for (const candidate of candidates) {
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    const reason = steamPlaytimeDueReason(candidate, candidate.hasRecordedRead, now);
    if (reason === null) continue;
    if (candidate.wishlisted) wishlist.push({ ...candidate, reason });
    else if (candidate.owned) owned.push({ ...candidate, reason });
  }
  wishlist.sort(compareCandidates);
  owned.sort(compareCandidates);

  let catchUps = 0;
  const taken = new Set<number>();
  const take = (queue: Array<T & { reason: SteamPlaytimeDueReason }>, limit: number, catchUpBudget = catchUpLimit) => {
    const picked: Array<T & { reason: SteamPlaytimeDueReason }> = [];
    for (const item of queue) {
      if (picked.length >= limit) break;
      if (taken.has(item.id)) continue;
      if (item.reason === 'catch_up') {
        if (catchUps >= catchUpBudget) continue;
        catchUps++;
      }
      taken.add(item.id);
      picked.push(item);
    }
    return picked;
  };

  const ownedRegular = owned.filter((item) => item.reason !== 'catch_up').length;
  const ownedCatchUp = owned.length - ownedRegular;
  const reserve = Math.min(ownedSlots, ownedRegular + Math.min(ownedCatchUp, catchUpLimit));
  const ownedCatchUpReserve = Math.min(ownedCatchUp, catchUpLimit, Math.max(0, reserve - ownedRegular));
  const wishlistPicked = take(wishlist, batchSize - reserve, catchUpLimit - ownedCatchUpReserve);
  const ownedPicked = take(owned, batchSize - wishlistPicked.length);
  const wishlistRest = take(wishlist, batchSize - wishlistPicked.length - ownedPicked.length);
  return interleave([...wishlistPicked, ...wishlistRest], ownedPicked);
}

/**
 * Whether a young game with no HLTB match is due a retry outside the normal
 * miss-count backoff. HLTB entries for a new game often appear weeks after
 * launch, long after the backoff has stretched to 90 days.
 */
export function isHltbYoungRetryDue(
  game: {
    isReleased: boolean | null | undefined;
    releaseDate: string | null | undefined;
    hltbId: number | null | undefined;
    hltbLastUpdated: string | null | undefined;
  },
  now: Date,
): boolean {
  if (game.hltbId !== null && game.hltbId !== undefined) return false;
  if (!isYoungGame(game, now)) return false;
  const age = daysSince(game.hltbLastUpdated, now);
  return age === null || age >= HLTB_YOUNG_RETRY_DAYS;
}

/**
 * Order metadata-refresh candidates: young games whose data is over a day old
 * go first (their review counts move daily), then everything else in LRU order.
 * Input must already be in LRU order; the sort is stable within each group.
 */
export function prioritizeMetadataRefresh<
  T extends { isReleased: boolean | null; releaseDate: string | null; metadataLastUpdated: string | null },
>(rows: T[], now: Date, batchSize: number): T[] {
  const urgent: T[] = [];
  const rest: T[] = [];
  for (const row of rows) {
    const age = daysSince(row.metadataLastUpdated, now);
    const stale = age === null || age >= METADATA_YOUNG_REFRESH_DAYS;
    (stale && isYoungGame(row, now) ? urgent : rest).push(row);
  }
  return [...urgent, ...rest].slice(0, batchSize);
}
