/**
 * Hours of play that would meet the buyer's $/hr target at the current offer.
 *
 * This is a pre-purchase condition, not a length estimate and not realized
 * value. Realized value (`calculateValueReceived`) divides the price paid on
 * a game you own. The deal score's value component stays neutral when no
 * duration estimate exists — this figure is never passed in as that estimate.
 *
 * Grammar: required hours = current positive price / the review-tier hourly
 * target (`maxDollarsPerHourFor`, including the unknown-review policy).
 * Missing price, free (price 0), and a non-positive target are separate
 * states. A non-finite or negative price is refused rather than folded into
 * those states. Never divide by zero. Never invent hours from an unknown price.
 */

import type { ScoringThresholds } from './types';
import { maxDollarsPerHourFor } from './reviewTierLadder';
import type { ValueTargetState } from './valueTargetCopy';

export interface ValueTargetHoursInput {
  /** Current offer. `null` / `undefined` is missing. `0` is free. */
  currentPrice: number | null | undefined;
  /** Steam review percent. `null` / `undefined` / non-finite uses the unknown-review policy. */
  reviewPercent: number | null | undefined;
  thresholds: ScoringThresholds;
}

export interface ValueTargetHours {
  state: ValueTargetState;
  /** Exact price / hourly target. Set only when `state` is `hours`. */
  hours: number | null;
  /** The positive finite $/hr the hours were divided by. Set only for `hours`. */
  hourlyTarget: number | null;
}

const NONE: Pick<ValueTargetHours, 'hours' | 'hourlyTarget'> = {
  hours: null,
  hourlyTarget: null,
};

export function hoursToMeetValueTarget(input: ValueTargetHoursInput): ValueTargetHours {
  const price = input.currentPrice;
  if (price == null) return { state: 'missing-price', ...NONE };
  if (typeof price !== 'number' || !Number.isFinite(price) || price < 0) {
    return { state: 'invalid-price', ...NONE };
  }
  if (price === 0) return { state: 'free', ...NONE };

  const table = input.thresholds?.maxDollarsPerHour;
  if (!table) return { state: 'invalid-target', ...NONE };

  const review =
    input.reviewPercent == null || !Number.isFinite(input.reviewPercent)
      ? null
      : input.reviewPercent;
  const target = maxDollarsPerHourFor(review, input.thresholds);
  if (typeof target !== 'number' || !(target > 0)) {
    return { state: 'invalid-target', ...NONE };
  }

  return { state: 'hours', hours: price / target, hourlyTarget: target };
}
