/**
 * How old a latest price is, and when it is too old to call current.
 *
 * The latest price is the row latestSnapshotIdSql (queries.ts) picks. Its age is
 * measured from observed_at when that is set, else from the end of its
 * snapshot_date in UTC (a date-only row could have been seen any time that day,
 * so the end of the day is the most generous reading). A price older than
 * STALE_PRICE_HOURS is stale: it is labelled with its age and left out of every
 * alert and digest. A price whose age cannot be computed is treated as stale.
 *
 * freshPriceSql in queries.ts is this same rule in SQL, for the alert readers;
 * queries.stale-price.test.ts checks the two agree.
 *
 * Pure and client-safe: no imports, callers pass `now`.
 */

/** A latest price older than this many hours is stale. */
export const STALE_PRICE_HOURS = 36;

const HOUR_MS = 60 * 60 * 1000;

export interface PriceAgeInput {
  /** YYYY-MM-DD (UTC) of the picked snapshot. */
  snapshotDate: string | null | undefined;
  /** Live observation time (ISO); NULL on backfilled and pre-column rows. */
  observedAt?: string | null;
}

/** ms of a timestamp, reading one with no zone as UTC (as SQLite does). NaN if unparseable. */
function timestampMs(ts: string): number {
  if (/^\d{4}-\d{2}-\d{2}$/.test(ts)) return Date.parse(`${ts}T00:00:00Z`);
  const iso = ts.includes('T') ? ts : ts.replace(' ', 'T');
  const zoned = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : `${iso}Z`;
  return Date.parse(zoned);
}

/** The instant the price was last known good, or null when it cannot be computed. */
function priceSeenMs(input: PriceAgeInput): number | null {
  if (input.observedAt != null && input.observedAt !== '') {
    const t = timestampMs(input.observedAt);
    return Number.isNaN(t) ? null : t;
  }
  const day = input.snapshotDate ?? '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const start = Date.parse(`${day}T00:00:00Z`);
  return Number.isNaN(start) ? null : start + 24 * HOUR_MS;
}

/** Hours since the price was last known good (never negative), or null when unknown. */
export function priceAgeHours(input: PriceAgeInput, now: Date): number | null {
  const seen = priceSeenMs(input);
  if (seen === null) return null;
  return Math.max(0, (now.getTime() - seen) / HOUR_MS);
}

/** True when the price is older than STALE_PRICE_HOURS, or its age is unknown. */
export function isStalePrice(input: PriceAgeInput, now: Date): boolean {
  const age = priceAgeHours(input, now);
  return age === null || age > STALE_PRICE_HOURS;
}

/** Short, plain label for a stale price: "price from 5 days ago". */
export function stalePriceLabel(ageHours: number | null | undefined): string {
  if (ageHours == null || !Number.isFinite(ageHours)) return 'price date unknown';
  const days = Math.floor(ageHours / 24);
  if (days >= 1) return `price from ${days} day${days === 1 ? '' : 's'} ago`;
  const hours = Math.floor(ageHours);
  return `price from ${hours} hour${hours === 1 ? '' : 's'} ago`;
}
