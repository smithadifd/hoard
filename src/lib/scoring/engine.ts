/**
 * Value Scoring Engine
 *
 * Calculates a composite "deal score" for a game based on
 * configurable weights and thresholds. Higher score = better deal.
 *
 * Factors:
 * 1. Price Score: How close is the current price to the all-time low?
 * 2. Review Score: How well reviewed is the game?
 * 3. Value Score: Is the $/hour within acceptable range for the review tier?
 * 4. Interest Score: How much does the user want this game?
 */

import type {
  ScoringWeights,
  ScoringThresholds,
  DealScore,
} from './types';
import { DEFAULT_WEIGHTS, DEFAULT_THRESHOLDS } from './types';
import { maxDollarsPerHourFor } from './reviewTierLadder';
import {
  STEAM_PLAYTIME_MIN_SAMPLE,
  normalizePlaytimePreference,
  type PlaytimePreference,
  type PlaytimeSource,
} from '@/lib/playtimeSource';
import type { PriceRecurrence } from './priceRecurrence';
import { formatRecurrenceLine } from './recurrenceText';

export type { PlaytimeSource, PlaytimePreference };

/**
 * The stored deal score at which a wishlisted game at its low becomes an auto
 * alert candidate. Shared by the alert check and by the switch to Automatic,
 * which holds a price back when only the switch lifted a score to this level.
 */
export const AUTO_ALERT_MIN_DEAL_SCORE = 55;

interface ScoringInput {
  currentPrice: number;
  regularPrice: number;
  historicalLow: number;
  reviewPercent: number | null;    // 0-100
  reviewDescription?: string;
  hltbMainHours: number | null;
  personalInterest: number;        // 1-5
  /**
   * New low, repeat or not judgeable (priceRecurrence.ts). Supplies the
   * summary's wording at the low; absent, the summary says nothing about a low.
   */
  priceRecurrence?: PriceRecurrence | null;
}

export interface EffectivePlaytimeInput {
  playtimeSource: PlaytimeSource | string | null | undefined;
  hltbMain: number | null | undefined;
  steamPlaytimeMedian: number | null | undefined;
  /**
   * Release status. When explicitly `false` (a not-yet-released game), the
   * automatic HLTB→reviews fallback is suppressed — we don't borrow review-hour
   * data for a game that isn't out, since any "playtime" would be noise. An
   * *explicit* steam_reviews preference is still honoured regardless. `true`/
   * `null`/`undefined` (released, or unknown — including Early Access) allow the
   * fallback.
   */
  isReleased?: boolean | null;
}

/**
 * The Value Received baseline resolver (owned games: completion bands, the SQL
 * tier twin `effectiveHoursExpr`, Up Next/shelf display hours). Buy-side
 * figures use {@link resolvePurchaseBasis} instead.
 *
 * - An explicit `steam_reviews` choice always uses the median (falling back to
 *   HLTB only if no median exists yet).
 * - Anything else (`hltb`, `auto`, no row) prefers HLTB, then falls back to the
 *   review median when HLTB is missing — but only for released games (see
 *   `isReleased`). `auto` is a purchase-side policy; the realized-value
 *   baseline stays on this order so it matches its SQL twin exactly.
 *
 * Returns `{ source: null, hours: null }` when no usable playtime is available.
 */
export function resolveEffectivePlaytime(input: EffectivePlaytimeInput): {
  source: PlaytimeSource | null;
  hours: number | null;
} {
  const hltb = input.hltbMain ?? null;
  const steam = input.steamPlaytimeMedian ?? null;

  if (input.playtimeSource === 'steam_reviews') {
    if (steam != null) return { source: 'steam_reviews', hours: steam };
    return hltb != null ? { source: 'hltb', hours: hltb } : { source: null, hours: null };
  }

  // Default 'hltb' preference.
  if (hltb != null) return { source: 'hltb', hours: hltb };
  if (input.isReleased === false) return { source: null, hours: null };
  return steam != null ? { source: 'steam_reviews', hours: steam } : { source: null, hours: null };
}

/**
 * The playtime (hours) that should feed $/hour scoring for a game. Thin wrapper
 * over {@link resolveEffectivePlaytime}.
 */
export function getEffectivePlaytimeHours(input: EffectivePlaytimeInput): number | null {
  return resolveEffectivePlaytime(input).hours;
}

/**
 * Which source actually drives $/hour for a game ('hltb' | 'steam_reviews'), or
 * null when no usable playtime exists. Used by the UI to label the real basis
 * honestly even when it differs from the stored preference (e.g. an HLTB-less
 * game falling back to reviews). Thin wrapper over {@link resolveEffectivePlaytime}.
 */
export function getEffectivePlaytimeSource(input: EffectivePlaytimeInput): PlaytimeSource | null {
  return resolveEffectivePlaytime(input).source;
}

// ---------------------------------------------------------------------------
// Purchase basis: the ONE policy behind every buy-side figure (live deal score,
// stored price_snapshots.deal_score, $/hr on cards and the detail page, alert
// payloads, deal outcomes' predicted $/hr, the value-target comparison) and the
// label naming its source. Every consumer calls resolvePurchaseBasis on the
// same inputs, so a score and its displayed source cannot disagree.
// ---------------------------------------------------------------------------

export interface PurchaseBasisInput {
  /** Stored user_games.playtime_source; null = no membership row. */
  playtimePreference: PlaytimePreference | string | null;
  hltbMain: number | null;
  /** games.hltb_manual: labels cached vs entered story hours. */
  hltbManual: boolean | null;
  steamPlaytimeMedian: number | null;
  steamPlaytimeSampleSize: number | null;
  isReleased: boolean | null;
}

export interface PurchaseBasis {
  /** Normalized preference (null → auto, unknown → hltb). */
  preference: PlaytimePreference;
  /** What supplied the hours; null = unknown. */
  source: PlaytimeSource | null;
  hours: number | null;
  /** Set only when source is 'hltb'. */
  storyOrigin: 'cached' | 'manual' | null;
  /** The source is not the preference's first choice. */
  fellBack: boolean;
  /** Reviews behind the median, for the label. Null unless source is 'steam_reviews'. */
  sampleSize: number | null;
}

function isUsableMedian(median: number | null, sampleSize: number | null): boolean {
  return (
    median !== null &&
    Number.isFinite(median) &&
    median > 0 &&
    sampleSize !== null &&
    sampleSize >= STEAM_PLAYTIME_MIN_SAMPLE
  );
}

function isUsableStory(hltb: number | null): boolean {
  return hltb !== null && Number.isFinite(hltb) && hltb > 0;
}

/**
 * Resolve the purchase basis for a game.
 *
 * - `auto`, released or unknown release: a usable median (finite, > 0, sampled
 *   from at least STEAM_PLAYTIME_MIN_SAMPLE reviews), then usable story hours
 *   (cached or entered), then unknown.
 * - `auto`, unreleased (`isReleased === false`): usable story hours, then
 *   unknown. A pre-launch median is noise.
 * - `hltb` and `steam_reviews`: exactly {@link resolveEffectivePlaytime}'s
 *   result, quirks included (a stored 0 story hours stays a zero-hour,
 *   value-neutral result), so an old row keeps its old score.
 *
 * Missing or nonpositive hours are never an estimate under `auto`; with no
 * usable source the hours are null and the value component is neutral.
 */
export function resolvePurchaseBasis(input: PurchaseBasisInput): PurchaseBasis {
  const preference = normalizePlaytimePreference(input.playtimePreference);
  const hltb = input.hltbMain ?? null;
  const median = input.steamPlaytimeMedian ?? null;
  const sampleSize = input.steamPlaytimeSampleSize ?? null;
  const storyOrigin: 'cached' | 'manual' = input.hltbManual === true ? 'manual' : 'cached';

  const fromStory = (fellBack: boolean): PurchaseBasis => ({
    preference, source: 'hltb', hours: hltb, storyOrigin, fellBack, sampleSize: null,
  });
  const fromMedian = (fellBack: boolean): PurchaseBasis => ({
    preference, source: 'steam_reviews', hours: median, storyOrigin: null, fellBack, sampleSize,
  });
  const unknown: PurchaseBasis = {
    preference, source: null, hours: null, storyOrigin: null, fellBack: false, sampleSize: null,
  };

  if (preference === 'auto') {
    const released = input.isReleased !== false;
    if (released && isUsableMedian(median, sampleSize)) return fromMedian(false);
    if (isUsableStory(hltb)) return fromStory(released);
    return unknown;
  }

  // Legacy and explicit preferences: the pre-automatic resolution, verbatim.
  const legacy = resolveEffectivePlaytime({
    playtimeSource: preference,
    hltbMain: hltb,
    steamPlaytimeMedian: median,
    isReleased: input.isReleased,
  });
  if (legacy.source === 'hltb') return fromStory(preference !== 'hltb');
  if (legacy.source === 'steam_reviews') return fromMedian(preference !== 'steam_reviews');
  return unknown;
}

function formatBasisHours(hours: number): string {
  return Number.isInteger(hours) ? String(hours) : (Math.round(hours * 10) / 10).toString();
}

/**
 * The one label for a purchase basis, used by every display. Reviewer time is
 * never called "main story", "length" or "to beat". The prefix names the
 * origin: "Automatic" for the automatic default, "Your choice" for an explicit
 * selection (playtime_source_chosen_at set), nothing for a legacy row.
 */
export function purchaseBasisLabel(
  basis: PurchaseBasis,
  chosenAt: string | null | undefined = null,
): string {
  let body: string;
  if (basis.source === 'steam_reviews' && basis.hours !== null) {
    const reviews = basis.sampleSize !== null ? ` (from ${basis.sampleSize.toLocaleString('en-US')} reviews)` : '';
    body = `~${formatBasisHours(basis.hours)}h reviewers' median playtime${reviews}`;
  } else if (basis.source === 'hltb' && basis.hours !== null) {
    body = basis.storyOrigin === 'manual'
      ? `${formatBasisHours(basis.hours)}h main story (entered by you)`
      : `${formatBasisHours(basis.hours)}h main story (HowLongToBeat, cached)`;
  } else {
    body = 'No playtime estimate; value scored neutral';
  }
  const prefix = chosenAt
    ? (basis.preference === 'auto' ? 'Automatic, your choice' : 'Your choice')
    : (basis.preference === 'auto' ? 'Automatic' : null);
  return prefix ? `${prefix}: ${body}` : body;
}

export interface PreviewScoreInputs {
  currentPrice: number;
  regularPrice: number;
  historicalLow: number;
  reviewPercent: number | null;
  personalInterest: number;
}

export interface AutomaticBasisPreview {
  current: PurchaseBasis;
  automatic: PurchaseBasis;
  currentScore: DealScore;
  automaticScore: DealScore;
}

/**
 * What switching one row to Automatic would change, from the same pure
 * calculation every score uses. No write: the opt-in switch is a separate,
 * explicit selection.
 */
export function previewAutomaticBasis(
  input: PurchaseBasisInput,
  scoreInputs: PreviewScoreInputs,
  weights: ScoringWeights = DEFAULT_WEIGHTS as ScoringWeights,
  thresholds: ScoringThresholds = DEFAULT_THRESHOLDS as ScoringThresholds,
): AutomaticBasisPreview {
  const current = resolvePurchaseBasis(input);
  const automatic = resolvePurchaseBasis({ ...input, playtimePreference: 'auto' });
  const score = (hours: number | null) =>
    calculateDealScore({ ...scoreInputs, hltbMainHours: hours }, weights, thresholds);
  return {
    current,
    automatic,
    currentScore: score(current.hours),
    automaticScore: score(automatic.hours),
  };
}

export function calculateDealScore(
  input: ScoringInput,
  weights: ScoringWeights = DEFAULT_WEIGHTS as ScoringWeights,
  thresholds: ScoringThresholds = DEFAULT_THRESHOLDS as ScoringThresholds
): DealScore {
  const priceScore = calculatePriceScore(input.currentPrice, input.historicalLow, input.regularPrice);
  const reviewScore = calculateReviewScore(input.reviewPercent);
  const valueScore = calculateValueScore(
    input.currentPrice,
    input.hltbMainHours,
    input.reviewPercent,
    thresholds
  );
  const interestScore = calculateInterestScore(input.personalInterest);

  // Weighted composite
  const rawOverall = Math.round(
    priceScore * weights.priceWeight +
    reviewScore * weights.reviewWeight +
    valueScore * weights.valueWeight +
    interestScore * weights.interestWeight
  );
  const overall = Math.min(100, Math.max(0, rawOverall));

  const dollarsPerHour = input.hltbMainHours && input.hltbMainHours > 0
    ? input.currentPrice / input.hltbMainHours
    : null;

  const isAtHistoricalLow = input.currentPrice <= input.historicalLow;

  return {
    overall,
    priceScore,
    reviewScore,
    valueScore,
    interestScore,
    rating: getScoreRating(overall),
    summary: generateSummary(priceScore, reviewScore, valueScore, isAtHistoricalLow, dollarsPerHour, input.priceRecurrence),
    dollarsPerHour,
    currentPrice: input.currentPrice,
    historicalLow: input.historicalLow,
    isAtHistoricalLow,
  };
}

function calculatePriceScore(current: number, historicalLow: number, regular: number): number {
  if (current <= 0) return 100; // Free game = best possible price
  if (regular <= 0) return 50;
  if (current <= historicalLow) return 100;

  // Score based on how close to historical low vs regular price.
  // When current > regular (stale data), position is negative — clamp to [0, 100]
  // so the individual priceScore field is never negative.
  const range = regular - historicalLow;
  if (range <= 0) return 50;

  const position = (regular - current) / range;
  return Math.min(100, Math.max(0, Math.round(position * 100)));
}

function calculateReviewScore(reviewPercent: number | null): number {
  if (reviewPercent === null) return 50; // Unknown = neutral
  return reviewPercent;
}

function calculateValueScore(
  price: number,
  hltbHours: number | null,
  reviewPercent: number | null,
  thresholds: ScoringThresholds
): number {
  if (!hltbHours || hltbHours <= 0) return 50; // Unknown = neutral. Never substitute pre-purchase value-target hours.
  if (price <= 0) return 100; // Free game = perfect value

  const dollarsPerHour = price / hltbHours;
  const maxAcceptable = getMaxDollarsPerHour(reviewPercent, thresholds);

  if (dollarsPerHour <= maxAcceptable * 0.5) return 100; // Exceptional value
  if (dollarsPerHour <= maxAcceptable) return 75; // Good value
  if (dollarsPerHour <= maxAcceptable * 1.5) return 50; // Okay value
  if (dollarsPerHour <= maxAcceptable * 2) return 25; // Poor value
  return 10; // Bad value
}

function calculateInterestScore(interest: number): number {
  // Map 1-5 scale to 0-100
  return Math.round(((interest - 1) / 4) * 100);
}

export function getMaxDollarsPerHour(reviewPercent: number | null, thresholds: ScoringThresholds): number {
  // The review-tier → $/hr ladder lives in ONE place (reviewTierLadder.ts); the SQL
  // filter in db/queries.ts builds its CASE from the same ladder. See that module.
  return maxDollarsPerHourFor(reviewPercent, thresholds);
}

function getScoreRating(score: number): DealScore['rating'] {
  if (score >= 85) return 'excellent';
  if (score >= 70) return 'great';
  if (score >= 55) return 'good';
  if (score >= 40) return 'okay';
  return 'poor';
}

function generateSummary(
  priceScore: number,
  reviewScore: number,
  valueScore: number,
  isATL: boolean,
  dollarsPerHour: number | null,
  recurrence?: PriceRecurrence | null,
): string {
  const parts: string[] = [];

  if (isATL) {
    // At the low, the shared classification picks the words ("New low", "Back
    // at its low", ...). Without one, say nothing about a low.
    const low = formatRecurrenceLine(recurrence, true);
    if (low) parts.push(low.label);
  } else if (priceScore >= 80) parts.push('Near historical low');
  else if (priceScore >= 60) parts.push('Good discount');

  if (reviewScore >= 90) parts.push('stellar reviews');
  else if (reviewScore >= 75) parts.push('strong reviews');

  if (valueScore >= 80 && dollarsPerHour !== null) {
    parts.push(`great value ($${dollarsPerHour.toFixed(2)}/hr)`);
  }

  return parts.length > 0 ? parts.join(', ') : 'Average deal';
}
