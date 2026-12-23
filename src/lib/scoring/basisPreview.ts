/**
 * What switching an older game to the Automatic purchase basis would change.
 *
 * Pure: the queries layer passes in what it read, and this module builds the
 * row the screen shows, the token that detects a stale row at confirm time, and
 * the wishlist position. Every score comes from previewAutomaticBasis
 * (engine.ts), so the preview, the check at confirm and the stored score cannot
 * use different formulas.
 *
 * Server-only (it uses node:crypto). A client component may only `import type`
 * from here.
 */

import { createHash } from 'node:crypto';
import { isStalePrice, priceAgeHours } from '@/lib/db/price-age';
import { previewAutomaticBasis, type PurchaseBasis } from './engine';
import type { DealScore, ScoringThresholds, ScoringWeights } from './types';

/** Why Automatic does or does not use the reviewers' median today. */
export type MedianStatus = 'usable' | 'none' | 'too_few' | 'unreleased';

/** One basis as the screen shows it. */
export interface BasisFigures {
  source: PurchaseBasis['source'];
  hours: number | null;
  storyOrigin: PurchaseBasis['storyOrigin'];
  sampleSize: number | null;
  /** Null without a price above 0 or without positive hours. */
  dollarsPerHour: number | null;
  /** Null without a price above 0. */
  score: number | null;
}

export interface BasisPreviewRow {
  gameId: number;
  title: string;
  isOwned: boolean;
  /** On the active wishlist (not removed). */
  isWishlisted: boolean;
  isWatchlisted: boolean;
  current: BasisFigures;
  automatic: BasisFigures;
  medianStatus: MedianStatus;
  /** Source, hours or score differs today. */
  changesNow: boolean;
  priceCurrent: number | null;
  priceIsStale: boolean;
  priceAgeHours: number | null;
  /** Wishlist position by deal score; null when the game is not ranked. */
  rankBefore: number | null;
  /** The position if only this game switches. */
  rankAfter: number | null;
  /** Digest of what this row shows; see basisToken. */
  token: string;
}

export interface BasisPreview {
  rows: BasisPreviewRow[];
  /** Active wishlist games with a price above 0: the "of N" behind a rank. */
  rankedCount: number;
}

/** One membership with the game fields its score reads. */
export interface BasisMembership {
  gameId: number;
  title: string;
  isOwned: boolean;
  /** On the active wishlist (not removed). */
  isWishlisted: boolean;
  isWatchlisted: boolean;
  isIgnored: boolean;
  /** The raw stored value, not normalized: an unrecognized one is never offered. */
  playtimeSource: string;
  playtimeSourceChosenAt: string | null;
  personalInterest: number | null;
  reviewScore: number | null;
  hltbMain: number | null;
  hltbManual: boolean | null;
  steamPlaytimeMedian: number | null;
  steamPlaytimeSampleSize: number | null;
  isReleased: boolean | null;
}

/** The latest-price fields a row needs. */
export interface BasisPrice {
  priceCurrent: number;
  priceRegular: number;
  historicalLowPrice: number | null;
  snapshotDate: string;
  observedAt?: string | null;
}

export interface BasisScoringConfig {
  weights: ScoringWeights;
  thresholds: ScoringThresholds;
}

/**
 * Story-first and never explicitly chosen: the old default, or a story choice
 * made before Hoard recorded choices. The two cannot be told apart.
 */
export function isUndecidedStory(row: BasisMembership): boolean {
  return row.playtimeSource === 'hltb' && row.playtimeSourceChosenAt === null;
}

/** Shown somewhere: owned, on the active wishlist or watched, and not ignored. */
export function isVisibleMembership(row: BasisMembership): boolean {
  return !row.isIgnored && (row.isOwned || row.isWishlisted || row.isWatchlisted);
}

/** The rows the preview offers, and the only ones a confirm may switch. */
export function isBasisCandidate(row: BasisMembership): boolean {
  return isUndecidedStory(row) && isVisibleMembership(row);
}

function figures(basis: PurchaseBasis, score: DealScore | null): BasisFigures {
  return {
    source: basis.source,
    hours: basis.hours,
    storyOrigin: basis.storyOrigin,
    sampleSize: basis.sampleSize,
    dollarsPerHour: score?.dollarsPerHour ?? null,
    score: score?.overall ?? null,
  };
}

/**
 * Both bases for one membership, scored on the same inputs as the live badge.
 * `preference` is the stored one, except when re-checking an already applied
 * row, which is compared as the `hltb` row it was when previewed.
 */
function bothBases(
  row: BasisMembership,
  price: BasisPrice | null,
  config: BasisScoringConfig,
  preference: string,
): { current: BasisFigures; automatic: BasisFigures } {
  const priceCurrent = price?.priceCurrent ?? null;
  const priced = priceCurrent !== null && priceCurrent > 0;
  const preview = previewAutomaticBasis(
    {
      playtimePreference: preference,
      hltbMain: row.hltbMain,
      hltbManual: row.hltbManual,
      steamPlaytimeMedian: row.steamPlaytimeMedian,
      steamPlaytimeSampleSize: row.steamPlaytimeSampleSize,
      isReleased: row.isReleased,
    },
    {
      currentPrice: priceCurrent ?? 0,
      regularPrice: price?.priceRegular ?? 0,
      historicalLow: price?.historicalLowPrice ?? priceCurrent ?? 0,
      reviewPercent: row.reviewScore,
      personalInterest: row.personalInterest ?? 3,
    },
    config.weights,
    config.thresholds,
  );
  return {
    current: figures(preview.current, priced ? preview.currentScore : null),
    automatic: figures(preview.automatic, priced ? preview.automaticScore : null),
  };
}

function medianStatus(row: BasisMembership, automatic: BasisFigures): MedianStatus {
  if (row.isReleased === false) return 'unreleased';
  if (automatic.source === 'steam_reviews') return 'usable';
  if (row.steamPlaytimeMedian === null || row.steamPlaytimeMedian <= 0) return 'none';
  return 'too_few';
}

/**
 * SHA-256 of what a row shows, in a fixed order. A confirm recomputes it from
 * live data, so any change to a shown source, hours, score or price makes the
 * row stale. $/hr is price over hours, so it is covered. The price row's id and
 * date are left out: a new day with the same values is not a change. Rank is
 * left out: it also depends on every other game.
 *
 * A consistency check, not a permission: ownership comes from the session.
 */
function basisToken(
  row: Pick<BasisPreviewRow, 'gameId' | 'priceCurrent' | 'medianStatus' | 'current' | 'automatic'>,
): string {
  const { current, automatic } = row;
  return createHash('sha256')
    .update(JSON.stringify([
      row.gameId,
      row.priceCurrent,
      row.medianStatus,
      current.source,
      current.hours,
      current.storyOrigin,
      current.sampleSize,
      current.score,
      automatic.source,
      automatic.hours,
      automatic.storyOrigin,
      automatic.sampleSize,
      automatic.score,
    ]))
    .digest('hex');
}

/** One preview row, without its rank (see rankBasisRow). */
export function buildBasisRow(
  row: BasisMembership,
  price: BasisPrice | null,
  config: BasisScoringConfig,
  now: Date,
  preference: string = row.playtimeSource,
): BasisPreviewRow {
  const { current, automatic } = bothBases(row, price, config, preference);
  const shown = {
    gameId: row.gameId,
    priceCurrent: price?.priceCurrent ?? null,
    medianStatus: medianStatus(row, automatic),
    current,
    automatic,
  };
  return {
    ...shown,
    title: row.title,
    isOwned: row.isOwned,
    isWishlisted: row.isWishlisted,
    isWatchlisted: row.isWatchlisted,
    changesNow:
      current.source !== automatic.source ||
      current.hours !== automatic.hours ||
      current.score !== automatic.score,
    priceIsStale: price !== null && isStalePrice(price, now),
    priceAgeHours: price !== null ? priceAgeHours(price, now) : null,
    rankBefore: null,
    rankAfter: null,
    token: basisToken(shown),
  };
}

/** A membership's live deal score on its own stored basis; null without a price above 0. */
export function liveBasisScore(
  row: BasisMembership,
  price: BasisPrice | null,
  config: BasisScoringConfig,
): number | null {
  return bothBases(row, price, config, row.playtimeSource).current.score;
}

/** How many of `sorted` (highest first) are strictly above `score`. */
function countAbove(sorted: number[], score: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (sorted[mid] > score) low = mid + 1;
    else high = mid;
  }
  return low;
}

/**
 * Add a row's wishlist position before and after switching only that game.
 * `sorted` holds every ranked game's live score, highest first, this row's
 * current score included. Ties share a position.
 */
export function rankBasisRow(row: BasisPreviewRow, sorted: number[]): BasisPreviewRow {
  const before = row.current.score;
  const after = row.automatic.score;
  if (!row.isWishlisted || before === null || after === null) return row;
  // The list still holds this game's old score; it is not another game.
  const ownOldScoreAbove = before > after ? 1 : 0;
  return {
    ...row,
    rankBefore: countAbove(sorted, before) + 1,
    rankAfter: countAbove(sorted, after) - ownOldScoreAbove + 1,
  };
}

/** Largest score change first, then title. No score counts as no change. */
export function compareBasisRows(a: BasisPreviewRow, b: BasisPreviewRow): number {
  const change = (row: BasisPreviewRow) => Math.abs((row.automatic.score ?? 0) - (row.current.score ?? 0));
  return change(b) - change(a) || a.title.localeCompare(b.title) || a.gameId - b.gameId;
}
