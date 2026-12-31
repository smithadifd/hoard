/**
 * Price recurrence — is a game's current price a new low, a repeat of an
 * earlier sale, or not judgeable from its own history?
 *
 * One pure rule so every surface (cards, the detail page, and later the
 * alerts) classifies the same price the same way. Callers pass what they read;
 * nothing here touches the DB.
 *
 * The rule, in order:
 *
 * 1. `unknown` when the history cannot be trusted: its reach falls short of
 *    launch, it has fewer snapshots than the alert floor, or its continuity is
 *    broken (no full backfill and a gap of more than 14 days with no row).
 * 2. `none` when the current price is free, or not on sale with an unchanged
 *    regular price.
 * 3. `regular-reduced` when not on sale and the regular price is below the
 *    store's earlier regular price.
 * 4. Otherwise build a day series of the best price, find the current episode
 *    (the trailing run of days within 2 percent of the current price on both
 *    sides, joined across fewer than 14 higher-price days; an earlier lower day
 *    breaks the episode). Anchor today on the selected current row and compare
 *    its price with the lowest day before the episode:
 *    `first-recorded` when there is no earlier day, `new` when strictly below
 *    it in exact cents and no day before today was cheaper (`none` if one was),
 *    `repeat` otherwise.
 *
 * Temporary free rows (price 0, regular above 0) never enter the record.
 */

import { isHistoryShort, type HistoryReach } from '../sync/history-reach';

/** The current episode takes in days within this percentage of the current price. */
export const RECURRENCE_BAND_PERCENT = 2;

/** Two runs at the low are one episode when fewer than this many days separate them. */
export const RECURRENCE_JOIN_DAYS = 14;

/** Without a full backfill, a gap of more than this many days with no row breaks continuity. */
export const CONTINUITY_MAX_GAP_DAYS = 14;

/** Default for the `min_snapshots_for_atl_alert` setting (the alert floor). */
export const DEFAULT_MIN_SNAPSHOTS = 3;

const DAY_MS = 86_400_000;

/** One USD price row for a game, from `price_snapshots`. */
export interface RecurrenceRow {
  store: string;
  /** snapshot_date, YYYY-MM-DD. */
  date: string;
  priceCurrent: number;
  priceRegular: number;
  discountPercent: number;
  /**
   * A live observation (observed_at set, or created on its own snapshot day).
   * A live row counts on its own day only and ends every other store's
   * carried price that day. Backfill rows are price changes: they carry
   * forward until the store's next row.
   */
  isLive: boolean;
}

export type PriceRecurrenceKind =
  | 'unknown'
  | 'none'
  | 'regular-reduced'
  | 'first-recorded'
  | 'new'
  | 'repeat';

export interface PriceRecurrence {
  kind: PriceRecurrenceKind;
  /** Earlier episodes at or under the current price plus the band; the Nth time is priorEpisodes + 1. Set on `repeat` only. */
  priorEpisodes: number;
  /** Last day (YYYY-MM-DD) of the latest earlier episode; set on `repeat` only. */
  lastSeen: string | null;
  /** Lowest best price (USD) on any day before the current episode; set on `new` and `repeat`, null otherwise. */
  previousLow: number | null;
  /** Earliest usable price day (YYYY-MM-DD), or null with no usable row. */
  trackingSince: string | null;
}

export interface PriceRecurrenceInput {
  /** The game's USD rows up to `asOf`, in any order. */
  rows: RecurrenceRow[];
  /** The current best row (the shared latest-price row), or null. */
  current: RecurrenceRow | null;
  /** YYYY-MM-DD the classification is made for. */
  asOf: string;
  reach: HistoryReach;
  /** Stored snapshots for the game, the count the alert floor reads. */
  snapshotCount: number;
  /** The `min_snapshots_for_atl_alert` floor. */
  minSnapshots: number;
  /** From historyHasContinuity. */
  continuityOk: boolean;
}

export interface DayPrice {
  date: string;
  /** Best price that day, in integer cents. */
  cents: number;
}

export function toCents(price: number): number {
  return Math.round(price * 100);
}

/** A temporary free row: price 0 with a regular price above 0 (a giveaway, not a sale). */
export function isTemporaryFree(row: Pick<RecurrenceRow, 'priceCurrent' | 'priceRegular'>): boolean {
  return toCents(row.priceCurrent) === 0 && toCents(row.priceRegular) > 0;
}

function dayNumber(isoDay: string): number {
  const [y, m, d] = isoDay.slice(0, 10).split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / DAY_MS);
}

function isoDay(dayNum: number): string {
  return new Date(dayNum * DAY_MS).toISOString().slice(0, 10);
}

/** Read the `min_snapshots_for_atl_alert` setting the way the alert checker does. */
export function parseMinSnapshots(raw: string | null | undefined): number {
  const parsed = Number(raw ?? String(DEFAULT_MIN_SNAPSHOTS));
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : DEFAULT_MIN_SNAPSHOTS;
}

/**
 * Whether the stored history is continuous enough to judge. A full backfill
 * always is. Without one, a gap of more than CONTINUITY_MAX_GAP_DAYS days with
 * no row (between two rows, or after the last row up to `asOf`) breaks it.
 */
export function historyHasContinuity(input: {
  rowDates: string[];
  backfilled: boolean;
  asOf: string;
}): boolean {
  if (input.backfilled) return true;
  if (input.rowDates.length === 0) return false;
  const days = [...new Set(input.rowDates.map(dayNumber))].sort((a, b) => a - b);
  for (let i = 1; i < days.length; i++) {
    if (days[i] - days[i - 1] - 1 > CONTINUITY_MAX_GAP_DAYS) return false;
  }
  return dayNumber(input.asOf) - days[days.length - 1] <= CONTINUITY_MAX_GAP_DAYS;
}

/**
 * The best price each day from the first usable row through `endDate`.
 *
 * Each store's backfill price carries forward until that store's next row. A
 * live row counts on its own day only, and ends every other store's carried
 * price from that day on. Days with no price are left out. Temporary free rows
 * are dropped before anything else.
 */
export function buildDaySeries(rows: RecurrenceRow[], endDate: string): DayPrice[] {
  const usable = rows.filter((r) => !isTemporaryFree(r));
  if (usable.length === 0) return [];

  const byDay = new Map<number, RecurrenceRow[]>();
  for (const row of usable) {
    const dn = dayNumber(row.date);
    const bucket = byDay.get(dn);
    if (bucket) bucket.push(row);
    else byDay.set(dn, [row]);
  }

  const start = [...byDay.keys()].reduce((low, dn) => Math.min(low, dn), Number.POSITIVE_INFINITY);
  const end = dayNumber(endDate);
  const carried = new Map<string, number>();
  const series: DayPrice[] = [];

  for (let dn = start; dn <= end; dn++) {
    const today = byDay.get(dn) ?? [];

    let best = Number.POSITIVE_INFINITY;
    for (const row of today) {
      const cents = toCents(row.priceCurrent);
      if (row.isLive) carried.delete(row.store);
      else carried.set(row.store, cents);
      best = Math.min(best, cents);
    }
    const liveStores = new Set(today.filter((r) => r.isLive).map((r) => r.store));
    if (liveStores.size > 0) {
      for (const store of [...carried.keys()]) {
        if ([...liveStores].some((liveStore) => liveStore !== store)) carried.delete(store);
      }
    }
    for (const cents of carried.values()) best = Math.min(best, cents);

    if (best !== Number.POSITIVE_INFINITY) series.push({ date: isoDay(dn), cents: best });
  }

  return series;
}

interface Episode {
  start: string;
  end: string;
}

/** Group low days, optionally bounding below and anchoring the selected current row. */
function findEpisodes(
  series: DayPrice[],
  currentCents: number,
  boundedBelow = false,
  anchorDate?: string,
): Episode[] {
  const episodes: Episode[] = [];
  let lastLowDay: number | null = null;
  for (const d of series) {
    const cents = d.date === anchorDate ? currentCents : d.cents;
    if (boundedBelow && cents * 100 < currentCents * (100 - RECURRENCE_BAND_PERCENT)) {
      lastLowDay = null;
      continue;
    }
    if (cents * 100 > currentCents * (100 + RECURRENCE_BAND_PERCENT)) continue;
    const dn = dayNumber(d.date);
    const last = episodes[episodes.length - 1];
    if (last && lastLowDay !== null && dn - lastLowDay - 1 < RECURRENCE_JOIN_DAYS) {
      last.end = d.date;
    } else {
      episodes.push({ start: d.date, end: d.date });
    }
    lastLowDay = dn;
  }
  return episodes;
}

export interface PriceRecurrenceAnalysis {
  recurrence: PriceRecurrence;
  /** First day of the current episode, when the series was judged. */
  episodeStart: string | null;
}

export function analyzePriceRecurrence(input: PriceRecurrenceInput): PriceRecurrenceAnalysis {
  const usable = input.rows.filter((r) => !isTemporaryFree(r));
  const trackingSince = usable.length > 0 ? usable.map((r) => r.date).sort()[0] : null;
  const verdict = (
    kind: PriceRecurrenceKind,
    extra: Partial<PriceRecurrence> = {},
    episodeStart: string | null = null,
  ): PriceRecurrenceAnalysis => ({
    recurrence: { kind, priorEpisodes: 0, lastSeen: null, previousLow: null, trackingSince, ...extra },
    episodeStart,
  });

  const current = input.current;
  if (!current) return verdict('unknown');
  if (isHistoryShort(input.reach)) return verdict('unknown');
  if (input.snapshotCount < input.minSnapshots) return verdict('unknown');
  if (!input.continuityOk) return verdict('unknown');

  const currentCents = toCents(current.priceCurrent);
  const regularCents = toCents(current.priceRegular);
  if (currentCents === 0) return verdict('none');

  const onSale = current.discountPercent > 0 || currentCents < regularCents;
  if (!onSale) {
    const earlier = input.rows
      .filter((r) => r.store === current.store && r.date < current.date)
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
      .pop();
    if (earlier && regularCents < toCents(earlier.priceRegular)) return verdict('regular-reduced');
    return verdict('none');
  }

  const series = buildDaySeries(input.rows, current.date);
  if (series.length === 0 || series[series.length - 1].date !== current.date) return verdict('unknown');

  const episodes = findEpisodes(series, currentCents, true, current.date);
  const currentEpisode = episodes[episodes.length - 1];
  if (!currentEpisode || currentEpisode.end !== current.date) return verdict('unknown');

  const history = series.filter((d) => d.date < currentEpisode.start);
  if (history.length === 0) return verdict('first-recorded', {}, currentEpisode.start);

  const previousLowCents = history.reduce((low, d) => Math.min(low, d.cents), Number.POSITIVE_INFINITY);
  const previousLow = previousLowCents / 100;
  if (currentCents < previousLowCents) {
    if (series.some((d) => d.date < current.date && d.cents < currentCents)) {
      return verdict('none', {}, currentEpisode.start);
    }
    return verdict('new', { previousLow }, currentEpisode.start);
  }

  const prior = findEpisodes(history, currentCents);
  return verdict(
    'repeat',
    { previousLow, priorEpisodes: prior.length, lastSeen: prior[prior.length - 1]?.end ?? null },
    currentEpisode.start,
  );
}

export function computePriceRecurrence(input: PriceRecurrenceInput): PriceRecurrence {
  return analyzePriceRecurrence(input).recurrence;
}
