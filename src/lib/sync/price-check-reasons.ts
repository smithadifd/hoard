/**
 * Why the last finished price check left a followed game without a price.
 *
 * Kept as one internal row in the settings table: a JSON object with the time of
 * the check and the reasons by game id. Each finished price check replaces the
 * whole object.
 */

import { getSetting, setSetting } from '../db/queries';

/** The order is the order of the price check's report. */
export const MISS_REASONS = ['noId', 'failedLookup', 'sharedId', 'noAnswer', 'noPrice', 'failedBatch', 'notSaved'] as const;

export type MissReason = (typeof MISS_REASONS)[number];

const MISS_REASONS_KEY = 'price_check_miss_reasons';

/** Replace the stored reasons. A failed write is logged and never thrown. */
export function saveMissReasons(misses: Record<MissReason, Array<{ id: number }>>, checkedAt: Date): void {
  const reasons: Record<string, MissReason> = {};
  for (const reason of MISS_REASONS) {
    for (const { id } of misses[reason]) reasons[id] = reason;
  }

  try {
    setSetting(
      MISS_REASONS_KEY,
      JSON.stringify({ checkedAt: checkedAt.toISOString(), reasons }),
      'Games the last finished price check left without a price, with the reason',
    );
  } catch (error) {
    console.error('[PriceSync] Could not store why games have no price:', error);
  }
}

/**
 * The stored reason for one game, whose last price is of `lastPriceDay`
 * (YYYY-MM-DD, UTC), if it has one. A check of that day or earlier does not
 * explain why nothing came after it, so it gives no reason. Neither does
 * anything missing, malformed or unknown.
 */
export function readMissReason(gameId: number, lastPriceDay: string | undefined): MissReason | null {
  try {
    const stored = JSON.parse(getSetting(MISS_REASONS_KEY) ?? 'null') as
      { checkedAt?: unknown; reasons?: Record<string, unknown> } | null;
    const checkedAt = stored?.checkedAt;
    // An impossible date throws here, which also reads as no reason.
    if (typeof checkedAt !== 'string' || new Date(checkedAt).toISOString() !== checkedAt) return null;
    if (lastPriceDay && checkedAt.slice(0, 10) <= lastPriceDay) return null;

    const reasons = stored?.reasons;
    if (Array.isArray(reasons)) return null;
    const value = reasons?.[gameId];
    return MISS_REASONS.find((reason) => reason === value) ?? null;
  } catch {
    return null;
  }
}
