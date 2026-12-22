/**
 * Wording for the price-recurrence classification (priceRecurrence.ts).
 *
 * One formatter so the card, the detail page, the deal summary, the immediate
 * new-low alert and the daily digest all say the same thing about the same
 * price. Pure: no DB, no React.
 *
 * | Kind              | Line                                                        |
 * |-------------------|-------------------------------------------------------------|
 * | `new`             | New low · was $X.XX                                         |
 * | `repeat`          | Back at its low · Nth time near this price, last in Mon YYYY |
 * | `first-recorded`  | First recorded price                                        |
 * | `regular-reduced` | Regular price reduced                                       |
 * | `unknown`         | Lowest seen · tracking since Mon YYYY                       |
 * | `none`            | (no line)                                                   |
 */

import type { PriceRecurrence } from './priceRecurrence';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Nov 2025" for a YYYY-MM-DD day, read as a calendar date (no timezone shift). */
export function formatMonthYear(isoDay: string): string | null {
  const match = /^(\d{4})-(\d{2})/.exec(isoDay);
  if (!match) return null;
  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;
  return `${MONTHS[month - 1]} ${match[1]}`;
}

/** 1st, 2nd, 3rd, 4th, ... 11th, 12th, 13th, ... 21st. */
export function ordinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

export interface RecurrenceLine {
  /** The short form: "New low", "Back at its low", ... */
  label: string;
  /** The supporting detail, or null when the kind has none. */
  detail: string | null;
}

/** "Nth time near this price, last in Mon YYYY" for a repeat. */
function repeatDetail(rec: PriceRecurrence): string {
  const nth = `${ordinal(rec.priorEpisodes + 1)} time near this price`;
  const last = rec.lastSeen ? formatMonthYear(rec.lastSeen) : null;
  return last ? `${nth}, last in ${last}` : nth;
}

/** "tracking since Mon YYYY", or null with no usable day. */
function trackingDetail(since: string | null | undefined): string | null {
  const month = since ? formatMonthYear(since) : null;
  return month ? `tracking since ${month}` : null;
}

/**
 * The sale line for a classified price, or null when nothing should be said.
 *
 * `atLow` is the surface's existing claim that the price is at its low (the
 * snapshot's historical-low flag). The `repeat` and `unknown` wordings ("Back
 * at its low", "Lowest seen") assert that claim, so they show only when it
 * holds. `new`, `first-recorded` and `regular-reduced` describe the current
 * price on their own and always show. An absent classification says nothing.
 */
export function formatRecurrenceLine(
  rec: PriceRecurrence | null | undefined,
  atLow: boolean,
): RecurrenceLine | null {
  if (!rec) return null;
  switch (rec.kind) {
    case 'new':
      return {
        label: 'New low',
        detail: rec.previousLow != null ? `was $${rec.previousLow.toFixed(2)}` : null,
      };
    case 'repeat':
      if (!atLow) return null;
      return { label: 'Back at its low', detail: repeatDetail(rec) };
    case 'first-recorded':
      return { label: 'First recorded price', detail: null };
    case 'regular-reduced':
      return { label: 'Regular price reduced', detail: null };
    case 'unknown':
      if (!atLow) return null;
      return { label: 'Lowest seen', detail: trackingDetail(rec.trackingSince) };
    case 'none':
      return null;
  }
}

/** The line as one string: "Back at its low · 2nd time near this price, last in Nov 2025". */
export function recurrenceLineText(line: RecurrenceLine | null): string | null {
  if (!line) return null;
  return line.detail ? `${line.label} · ${line.detail}` : line.label;
}

// ---------------------------------------------------------------------------
// The daily digest: "Today's low prices (N games)", in three groups.
// ---------------------------------------------------------------------------

export type LowDigestGroup = 'new' | 'repeat' | 'too-short';

/** Group order in the daily digest: new lows, then repeats, then too-short history. */
export const LOW_DIGEST_GROUPS: readonly LowDigestGroup[] = ['new', 'repeat', 'too-short'];

export const LOW_DIGEST_GROUP_HEADINGS: Record<LowDigestGroup, string> = {
  new: 'New lows',
  repeat: 'Back at their low',
  'too-short': 'History too short to judge',
};

/** "Today's low prices (3 games)". */
export function lowDigestHeading(count: number): string {
  return `Today's low prices (${count} game${count === 1 ? '' : 's'})`;
}

/**
 * The digest group for a classified price at its low. `unknown`,
 * `first-recorded` and a missing classification cannot be judged, so they go
 * last. `none` and `regular-reduced` are not a sale low and get no group.
 */
export function lowDigestGroup(rec: PriceRecurrence | null | undefined): LowDigestGroup | null {
  if (!rec) return 'too-short';
  switch (rec.kind) {
    case 'new':
      return 'new';
    case 'repeat':
      return 'repeat';
    case 'unknown':
    case 'first-recorded':
      return 'too-short';
    case 'none':
    case 'regular-reduced':
      return null;
  }
}

/**
 * The per-game digest line after the price. `fallbackSince` is the earliest
 * stored day, used when the classification has no tracking start.
 */
export function lowDigestDetail(
  group: LowDigestGroup,
  rec: PriceRecurrence | null | undefined,
  fallbackSince?: string | null,
): string {
  if (group === 'new') {
    return rec?.previousLow != null ? `New low · was $${rec.previousLow.toFixed(2)}` : 'New low';
  }
  if (group === 'repeat' && rec) return repeatDetail(rec);
  const tracking = trackingDetail(rec?.trackingSince ?? fallbackSince) ?? 'history too short to judge';
  return rec?.kind === 'first-recorded' ? `First recorded price · ${tracking}` : tracking;
}

/** Stable order by digest group: new lows, repeats, then too-short history. */
export function orderLowDigest<T extends { group?: LowDigestGroup }>(items: readonly T[]): T[] {
  return LOW_DIGEST_GROUPS.flatMap((group) => items.filter((item) => (item.group ?? 'too-short') === group));
}
