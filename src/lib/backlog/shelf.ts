/**
 * The Backlog shelf: a short row of owned games to play next.
 *
 * Pure selection logic — no DB access. The caller (getShelf in
 * src/lib/db/queries.ts) gathers owned-game facts, per-game genre affinity,
 * consecutive playtime-snapshot pairs and the shelf's own recommendation
 * events, and this module turns them into at most three "wanted" cards plus
 * one "pick up again" card.
 *
 * For one user, one UTC day and one co-op value the result is a pure function
 * of those inputs, so a refresh on the same day shows the same cards. Doubtful
 * facts never promote a game: unknown hours rank last, an explicit low interest
 * keeps a game out of the fallback tiers, a game with no measured gain is never
 * a pick-up card, and an empty slot stays empty.
 */

import { resolveEffectivePlaytime } from '@/lib/scoring/engine';
import { storyHours } from '@/lib/playtimeSource';

/** Cards in the wanted row. */
export const SHELF_WANTED_SLOTS = 3;
/** A game is unstarted when its Steam playtime is under this many minutes. */
export const SHELF_UNSTARTED_MINUTES = 15;
/** How long a game shown on an earlier day, or rotated away, stays off the wanted row. */
export const SHELF_SKIP_DAYS = 7;
/** A pick-up gain counts when its later snapshot is at most this many days old. */
export const SHELF_RESUME_WINDOW_DAYS = 60;
/** Review score (percent) a default-interest game needs for the highly-reviewed tier. */
export const SHELF_HIGHLY_REVIEWED_MIN = 85;
/** A wanted game is "short" (footer count) at this many story hours or fewer. */
export const SHELF_SHORT_HOURS = 10;

export const SHELF_BUCKETS = ['shelf-wanted', 'shelf-resume'] as const;
export type ShelfBucket = (typeof SHELF_BUCKETS)[number];

export const SHELF_REASONS = ['wanted', 'highly-reviewed', 'genre-you-play', 'pick-up-again'] as const;
export type ShelfReason = (typeof SHELF_REASONS)[number];

export type ShelfSlot = 'wanted' | 'pick-up-again';
export type ShelfHoursSource = 'hltb' | 'steam_reviews';

/** One owned game's facts, as stored. */
export interface ShelfCandidate {
  gameId: number;
  steamAppId: number;
  title: string;
  headerImageUrl: string | null;
  isOwned: boolean | null;
  isIgnored: boolean | null;
  completionStatus: string | null;
  backlogState: string | null;
  /** Steam total playtime in minutes. */
  playtimeMinutes: number | null;
  personalInterest: number | null;
  /** NULL means the interest was never explicitly rated. */
  interestRatedAt: string | null;
  enjoymentRating: number | null;
  reviewScore: number | null;
  isCoop: boolean | null;
  hltbMain: number | null;
  steamPlaytimeMedian: number | null;
  isReleased: boolean | null;
  playtimeSource: string | null;
}

/** One playtime_snapshots row. */
export interface ShelfSnapshotRow {
  gameId: number;
  snapshotDate: string;
  playtimeMinutes: number;
}

/** Two consecutive playtime_snapshots rows of one game. */
export interface ShelfSnapshotPair {
  gameId: number;
  earlierDate: string;
  earlierMinutes: number;
  laterDate: string;
  laterMinutes: number;
}

/** One recommendation_events row (the caller passes shelf buckets only; others are ignored). */
export interface ShelfEvent {
  gameId: number;
  bucket: string;
  shownAt: string;
  acceptedAt: string | null;
  dismissedAt: string | null;
}

export interface ShelfInputs {
  candidates: ShelfCandidate[];
  /** Per-game genre affinity, 0..1. A missing game counts as 0. */
  genreAffinity: Map<number, number>;
  snapshotPairs: ShelfSnapshotPair[];
  events: ShelfEvent[];
}

export interface ShelfCard {
  gameId: number;
  steamAppId: number;
  title: string;
  headerImageUrl: string | null;
  slot: ShelfSlot;
  reason: ShelfReason;
  /** NULL unless the interest was explicitly rated. */
  personalInterest: number | null;
  estimatedHours: number | null;
  hoursSource: ShelfHoursSource | null;
  reviewScore: number | null;
  isCoop: boolean;
  steamMinutes: number;
  /** Pick-up card only: the date of the later snapshot of its latest gain. */
  lastGainDate?: string;
  /** Pick-up card only: minutes gained between that pair of snapshots. */
  gainedMinutes?: number;
}

export interface Shelf {
  cards: ShelfCard[];
  /** Size of the Wanted tier (explicit interest 4 or 5) among eligible games. */
  wantedCount: number;
  /** Of the Wanted tier, games with known story hours of SHELF_SHORT_HOURS or fewer (never reviewer time). */
  wantedShortCount: number;
}

export interface SelectShelfOptions extends ShelfInputs {
  /** The UTC day, YYYY-MM-DD. */
  today: string;
  /** Co-op toggle: when on, every card must be a co-op game. */
  coop: boolean;
}

const DONE_STATUSES = new Set(['beaten', 'completed', 'abandoned']);
const HIDDEN_STATES = new Set(['dropped', 'snoozed']);
const DAY_MS = 86_400_000;

function isShelfBucket(bucket: string): bucket is ShelfBucket {
  return (SHELF_BUCKETS as readonly string[]).includes(bucket);
}

/** Whole UTC days since the epoch for a date or ISO timestamp, or null when unparseable. */
function dayNumber(value: string): number | null {
  const ms = Date.parse(`${value.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.round(ms / DAY_MS) : null;
}

/** Days from `value` to `today` (0 = today, 1 = yesterday), or null when unparseable. */
function daysAgo(value: string, todayNumber: number | null): number | null {
  const day = dayNumber(value);
  return day === null || todayNumber === null ? null : todayNumber - day;
}

/**
 * Consecutive pairs of each game's playtime snapshots, in date order. A game's
 * first snapshot has nothing before it, so it never forms a pair and so is
 * never counted as a gain.
 */
export function toSnapshotPairs(rows: ShelfSnapshotRow[]): ShelfSnapshotPair[] {
  const byGame = new Map<number, ShelfSnapshotRow[]>();
  for (const row of rows) {
    const list = byGame.get(row.gameId) ?? [];
    list.push(row);
    byGame.set(row.gameId, list);
  }
  const pairs: ShelfSnapshotPair[] = [];
  for (const [gameId, series] of byGame) {
    const sorted = [...series].sort((a, b) => a.snapshotDate.localeCompare(b.snapshotDate));
    let previous: ShelfSnapshotRow | null = null;
    for (const row of sorted) {
      if (previous !== null) {
        pairs.push({
          gameId,
          earlierDate: previous.snapshotDate,
          earlierMinutes: previous.playtimeMinutes,
          laterDate: row.snapshotDate,
          laterMinutes: row.playtimeMinutes,
        });
      }
      previous = row;
    }
  }
  return pairs;
}

function isDone(c: ShelfCandidate): boolean {
  return c.isIgnored === true || (c.completionStatus !== null && DONE_STATUSES.has(c.completionStatus));
}

function isHidden(c: ShelfCandidate): boolean {
  return c.backlogState !== null && HIDDEN_STATES.has(c.backlogState);
}

/** Every eligibility rule except the playtime one (the pick-up card's pool). */
function isEligibleExceptPlaytime(c: ShelfCandidate, coop: boolean): boolean {
  if (c.isOwned !== true) return false;
  if (isDone(c) || isHidden(c)) return false;
  if (c.enjoymentRating !== null) return false;
  if (coop && c.isCoop !== true) return false;
  return true;
}

/** Eligible for the wanted row: unstarted on Steam plus every other rule. */
function isEligible(c: ShelfCandidate, coop: boolean): boolean {
  return isEligibleExceptPlaytime(c, coop) && (c.playtimeMinutes ?? 0) < SHELF_UNSTARTED_MINUTES;
}

function isWanted(c: ShelfCandidate): boolean {
  return c.interestRatedAt !== null && (c.personalInterest === 4 || c.personalInterest === 5);
}

/**
 * Interest 1 or 2 keeps a game out of both fallback tiers. The default column
 * value is 3, so a 1 or 2 only comes from the user; it is honoured whether or
 * not interest_rated_at was stamped.
 */
function hasLowInterest(c: ShelfCandidate): boolean {
  return c.personalInterest === 1 || c.personalInterest === 2;
}

interface Ranked {
  candidate: ShelfCandidate;
  reason: ShelfReason;
  hours: number | null;
  hoursSource: ShelfHoursSource | null;
}

/** Ascending hours with unknown hours last. */
function compareHours(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

/** Descending review score with unknown scores last. */
function compareReview(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

function toCard(r: Ranked, slot: ShelfSlot): ShelfCard {
  const c = r.candidate;
  return {
    gameId: c.gameId,
    steamAppId: c.steamAppId,
    title: c.title,
    headerImageUrl: c.headerImageUrl,
    slot,
    reason: r.reason,
    personalInterest: c.interestRatedAt !== null ? c.personalInterest : null,
    estimatedHours: r.hours,
    hoursSource: r.hoursSource,
    reviewScore: c.reviewScore,
    isCoop: c.isCoop === true,
    steamMinutes: c.playtimeMinutes ?? 0,
  };
}

/**
 * Build the shelf for one day.
 *
 * Wanted row: the Wanted tier (explicit interest 4 or 5) ordered by interest,
 * then shorter estimated hours (unknown last), then review score, then gameId.
 * Only when that tier has fewer than three games do the fallback tiers follow:
 * highly-reviewed (interest 3, review 85+), then genre-you-play (affinity above
 * 0, strongest first). Games shown today and still open keep their slots; free
 * slots fill in rank order, skipping games shown on an earlier day or rotated
 * away within SHELF_SKIP_DAYS, and readmit skipped games in rank order only
 * when too few remain.
 *
 * Pick-up card: the eligible-except-playtime game, not already on the wanted
 * row, whose latest measured gain (later snapshot above the one before it) is
 * newest, with that later snapshot at most SHELF_RESUME_WINDOW_DAYS old.
 */
export function selectShelf(opts: SelectShelfOptions): Shelf {
  const { candidates, genreAffinity, snapshotPairs, events, today, coop } = opts;
  const todayNumber = dayNumber(today);

  const withHours = (c: ShelfCandidate, reason: ShelfReason): Ranked => {
    const { source, hours } = resolveEffectivePlaytime({
      playtimeSource: c.playtimeSource,
      hltbMain: c.hltbMain,
      steamPlaytimeMedian: c.steamPlaytimeMedian,
      isReleased: c.isReleased,
    });
    return { candidate: c, reason, hours, hoursSource: source };
  };

  const eligible = candidates.filter((c) => isEligible(c, coop));

  // Wanted tier.
  const wantedTier = eligible
    .filter(isWanted)
    .map((c) => withHours(c, 'wanted'))
    .sort(
      (a, b) =>
        (b.candidate.personalInterest ?? 0) - (a.candidate.personalInterest ?? 0) ||
        compareHours(a.hours, b.hours) ||
        compareReview(a.candidate.reviewScore, b.candidate.reviewScore) ||
        a.candidate.gameId - b.candidate.gameId,
    );

  // Shelf history.
  const openTodayWanted = new Set<number>();
  const openTodayResume = new Set<number>();
  const skipped = new Set<number>();
  const rotatedAway = new Set<number>();
  for (const e of events) {
    if (!isShelfBucket(e.bucket)) continue;
    const shownAgo = daysAgo(e.shownAt, todayNumber);
    const open = e.acceptedAt === null && e.dismissedAt === null;
    if (shownAgo === 0 && open) {
      (e.bucket === 'shelf-wanted' ? openTodayWanted : openTodayResume).add(e.gameId);
    }
    if (shownAgo !== null && shownAgo >= 1 && shownAgo < SHELF_SKIP_DAYS) {
      skipped.add(e.gameId);
    }
    if (e.dismissedAt !== null) {
      const rotatedAgo = daysAgo(e.dismissedAt, todayNumber);
      if (rotatedAgo !== null && rotatedAgo >= 0 && rotatedAgo < SHELF_SKIP_DAYS) {
        skipped.add(e.gameId);
        rotatedAway.add(e.gameId);
      }
    }
  }

  const ranked: Ranked[] = [...wantedTier];
  if (wantedTier.length < SHELF_WANTED_SLOTS || openTodayWanted.size > 0) {
    const fallbackPool = eligible.filter((c) =>
      !isWanted(c) && !hasLowInterest(c) &&
      (wantedTier.length < SHELF_WANTED_SLOTS || openTodayWanted.has(c.gameId)),
    );

    const highlyReviewed = fallbackPool
      .filter((c) => (c.personalInterest ?? 3) === 3 && (c.reviewScore ?? 0) >= SHELF_HIGHLY_REVIEWED_MIN)
      .map((c) => withHours(c, 'highly-reviewed'))
      .sort(
        (a, b) =>
          compareReview(a.candidate.reviewScore, b.candidate.reviewScore) ||
          compareHours(a.hours, b.hours) ||
          a.candidate.gameId - b.candidate.gameId,
      );
    const inHighlyReviewed = new Set(highlyReviewed.map((r) => r.candidate.gameId));

    const affinityOf = (c: ShelfCandidate): number => genreAffinity.get(c.gameId) ?? 0;
    const genreYouPlay = fallbackPool
      .filter((c) => !inHighlyReviewed.has(c.gameId) && affinityOf(c) > 0)
      .map((c) => withHours(c, 'genre-you-play'))
      .sort(
        (a, b) =>
          affinityOf(b.candidate) - affinityOf(a.candidate) ||
          compareReview(a.candidate.reviewScore, b.candidate.reviewScore) ||
          a.candidate.gameId - b.candidate.gameId,
      );

    ranked.push(...highlyReviewed, ...genreYouPlay);
  }

  // Wanted row: keep today's open cards, then fill in rank order.
  const chosen = new Set<number>();
  for (const r of ranked) {
    if (chosen.size >= SHELF_WANTED_SLOTS) break;
    if (openTodayWanted.has(r.candidate.gameId)) chosen.add(r.candidate.gameId);
  }
  for (const r of ranked) {
    if (chosen.size >= SHELF_WANTED_SLOTS) break;
    if (!skipped.has(r.candidate.gameId)) chosen.add(r.candidate.gameId);
  }
  for (const r of ranked) {
    if (chosen.size >= SHELF_WANTED_SLOTS) break;
    chosen.add(r.candidate.gameId);
  }
  const cards = ranked.filter((r) => chosen.has(r.candidate.gameId)).map((r) => toCard(r, 'wanted'));

  // Pick-up card.
  const latestGain = new Map<number, ShelfSnapshotPair>();
  for (const p of snapshotPairs) {
    if (p.laterMinutes <= p.earlierMinutes) continue;
    const ago = daysAgo(p.laterDate, todayNumber);
    if (ago === null || ago < 0 || ago > SHELF_RESUME_WINDOW_DAYS) continue;
    const current = latestGain.get(p.gameId);
    if (!current || p.laterDate > current.laterDate) latestGain.set(p.gameId, p);
  }
  const gainOf = (p: ShelfSnapshotPair): number => p.laterMinutes - p.earlierMinutes;
  const resumePool = candidates
    .filter((c) => isEligibleExceptPlaytime(c, coop) && !chosen.has(c.gameId) &&
      !rotatedAway.has(c.gameId) && latestGain.has(c.gameId))
    .sort((a, b) => {
      const ga = latestGain.get(a.gameId) as ShelfSnapshotPair;
      const gb = latestGain.get(b.gameId) as ShelfSnapshotPair;
      return gb.laterDate.localeCompare(ga.laterDate) || gainOf(gb) - gainOf(ga) || a.gameId - b.gameId;
    });
  const resume = resumePool.find((c) => openTodayResume.has(c.gameId)) ?? resumePool[0];
  if (resume) {
    const gain = latestGain.get(resume.gameId) as ShelfSnapshotPair;
    cards.push({
      ...toCard(withHours(resume, 'pick-up-again'), 'pick-up-again'),
      lastGainDate: gain.laterDate,
      gainedMinutes: gainOf(gain),
    });
  }

  return {
    cards,
    wantedCount: wantedTier.length,
    wantedShortCount: wantedTier.filter((r) => {
      const story = storyHours(r.candidate);
      return story !== null && story <= SHELF_SHORT_HOURS;
    }).length,
  };
}
