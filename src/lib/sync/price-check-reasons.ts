/**
 * Why the last finished price check left a followed game without a price.
 *
 * Kept as one internal row in the settings table: a JSON object of game id to
 * reason. Each finished price check replaces the whole object.
 */

import { getSetting, setSetting } from '../db/queries';

/** The order is the order of the price check's report. */
export const MISS_REASONS = ['noId', 'sharedId', 'noAnswer', 'noPrice', 'failedBatch', 'notSaved'] as const;

export type MissReason = (typeof MISS_REASONS)[number];

const MISS_REASONS_KEY = 'price_check_miss_reasons';

/** Replace the stored reasons. A failed write is logged and never thrown. */
export function saveMissReasons(misses: Record<MissReason, Array<{ id: number }>>): void {
  const stored: Record<string, MissReason> = {};
  for (const reason of MISS_REASONS) {
    for (const { id } of misses[reason]) stored[id] = reason;
  }

  try {
    setSetting(
      MISS_REASONS_KEY,
      JSON.stringify(stored),
      'Games the last finished price check left without a price, with the reason',
    );
  } catch (error) {
    console.error('[PriceSync] Could not store why games have no price:', error);
  }
}

/** The stored reason for one game. Anything missing, malformed or unknown is no reason. */
export function readMissReason(gameId: number): MissReason | null {
  try {
    const stored = JSON.parse(getSetting(MISS_REASONS_KEY) ?? '{}') as Record<string, unknown> | null;
    if (Array.isArray(stored)) return null;
    const value = stored?.[gameId];
    return MISS_REASONS.find((reason) => reason === value) ?? null;
  } catch {
    return null;
  }
}
