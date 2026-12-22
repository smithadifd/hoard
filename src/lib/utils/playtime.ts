import { STEAM_PLAYTIME_MIN_SAMPLE, storyHours } from '../playtimeSource';

/**
 * Playtime statistics helpers.
 *
 * Used to turn a sample of per-review Steam playtimes (minutes) into a single
 * robust "expected playtime" figure. We use the median rather than the mean —
 * it shrugs off the handful of idle/AFK accounts with thousands of hours that
 * would otherwise drag the average up. This mirrors what SteamDB used to show.
 */

/**
 * Median of a list of numbers. Returns null for an empty list.
 * Does not mutate the input.
 */
export function median(nums: number[]): number | null {
  if (nums.length === 0) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

export interface PlaytimeStats {
  medianHours: number;
  sampleSize: number;
}

/**
 * Compute the median playtime in hours from a sample of per-review playtimes in
 * minutes. Drops non-positive entries. Returns null when no usable data remains
 * so callers can decide whether the sample is trustworthy.
 */
export function computePlaytimeStats(minutes: number[]): PlaytimeStats | null {
  const positive = minutes.filter((m) => m > 0);
  const med = median(positive);
  if (med === null) return null;
  return {
    medianHours: Math.round((med / 60) * 10) / 10, // one decimal place
    sampleSize: positive.length,
  };
}

export interface PlaytimeComparisonInput {
  hltbMain?: number | null;
  hltbManual?: boolean | null;
  steamPlaytimeMedian?: number | null;
  steamPlaytimeSampleSize?: number | null;
  isReleased?: boolean | null;
}

export type PlaytimeComparison =
  | {
      /** The reviewers' median relative to the main story. */
      kind: 'above' | 'below' | 'equal';
      reviewerHours: number;
      storyHours: number;
      /** Absolute gap between the two figures above; 0 when equal. */
      differenceHours: number;
      sampleSize: number;
      storyOrigin: 'cached' | 'manual';
    }
  | { kind: 'single-source'; source: 'hltb' | 'steam_reviews' }
  | { kind: 'insufficient-sample' }
  | { kind: 'neither' };

/** Hours in whole tenths, the precision shown. Null when absent, invalid or under 0.1h. */
function toTenths(hours: number | null | undefined): number | null {
  if (typeof hours !== 'number' || !Number.isFinite(hours)) return null;
  const tenths = Math.round(hours * 10);
  return tenths > 0 ? tenths : null;
}

/**
 * Compare the Steam reviewers' median with the main-story length.
 *
 * Takes the two stored measures, never a resolved purchase basis: a basis can
 * fall back from one source to the other, which would compare a figure with
 * itself. The result is descriptive only and feeds no score, sort or alert.
 *
 * There is a comparison only when both sides are usable: a positive main story,
 * and a positive median from at least STEAM_PLAYTIME_MIN_SAMPLE reviews of a
 * game that is not unreleased (a pre-launch median is noise). The gap is taken
 * between the rounded figures, so what is displayed always adds up.
 */
export function comparePlaytimes(game: PlaytimeComparisonInput): PlaytimeComparison {
  const story = toTenths(storyHours(game));
  const median = game.isReleased === false ? null : toTenths(game.steamPlaytimeMedian);
  const sampleSize = game.steamPlaytimeSampleSize ?? 0;

  if (median === null) {
    return story === null ? { kind: 'neither' } : { kind: 'single-source', source: 'hltb' };
  }
  if (!(sampleSize >= STEAM_PLAYTIME_MIN_SAMPLE)) return { kind: 'insufficient-sample' };
  if (story === null) return { kind: 'single-source', source: 'steam_reviews' };

  return {
    kind: median > story ? 'above' : median < story ? 'below' : 'equal',
    reviewerHours: median / 10,
    storyHours: story / 10,
    differenceHours: Math.abs(median - story) / 10,
    sampleSize,
    storyOrigin: game.hltbManual === true ? 'manual' : 'cached',
  };
}
