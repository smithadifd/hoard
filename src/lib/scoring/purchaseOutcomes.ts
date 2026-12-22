/**
 * Purchase outcomes — plain counts of what was bought and what got played.
 *
 * Replaces the Deal Outcomes hit/miss verdicts (dealOutcomes.ts), which compared
 * hours played with estimated hours, with three neutral tables over owned games
 * that have a recorded price:
 *
 * - "Bought on the same day": how many priced, dated games share a game's
 *   purchase date (1, 2 or 3, 4 or more). Counts games, not orders.
 * - "What you paid": the price paid, by exact USD edges.
 * - "By year bought": the calendar year of the purchase date, with the amount
 *   spent; the current year is marked year-to-date.
 *
 * Each row splits its games into three play columns from lifetime Steam minutes
 * (1h+, 1 to 59 min, 0 min). There is no completion or duration adjustment and no
 * estimate of expected hours anywhere: a column is a fact about the playtime
 * counter, not a verdict on the purchase.
 *
 * Every count travels with the total it is out of, and the percent is derived
 * from those two, so a row of 2 games never reads as an authoritative "100%".
 *
 * Pure module: no DB, no I/O, no clock reads (the current time is injected).
 * Inputs come from `getPurchaseOutcomeInputs` in db/queries.ts.
 */

/** One owned game with a recorded price, as read from the DB. */
export interface PurchaseOutcomeInput {
  gameId: number;
  title: string;
  /** USD, > 0. Games with no price or a zero price stay out of every table. */
  pricePaid: number;
  /** Calendar date the game was bought (YYYY-MM-DD), or null when unknown. */
  purchasedAt: string | null;
  /** Lifetime Steam playtime in minutes (0 when the DB holds none). */
  playtimeMinutes: number;
  /** The user's post-play enjoyment rating (1-5), or null when unrated. */
  enjoymentRating: number | null;
}

/** What `getPurchaseOutcomeInputs` returns: the priced games plus the coverage count. */
export interface PurchaseOutcomeInputs {
  games: PurchaseOutcomeInput[];
  /** Owned games with no recorded price (null or not above zero). */
  unpricedOwnedCount: number;
}

/** The three play columns, in display order. */
export const PLAY_COLUMNS = ['hour_plus', 'under_hour', 'none'] as const;
export type PlayColumn = (typeof PLAY_COLUMNS)[number];

/** Minutes at or above which a game counts as played for an hour or more. */
export const HOUR_MINUTES = 60;

/**
 * A count out of a total, with the percent derived from the two (rounded to a
 * whole number). `percent` is null when the total is 0, so an empty row never
 * shows a made-up 0%.
 */
export interface Share {
  count: number;
  total: number;
  percent: number | null;
}

/** One row of a table. `key` is stable across renders and data changes. */
export interface OutcomeRow {
  key: string;
  label: string;
  /** The games this row covers, ascending by gameId, for filtering the game list. */
  gameIds: number[];
  /** Games in this row, out of the games the table covers. */
  games: Share;
  /** Games in this row per play column, each out of the row's games. */
  play: Record<PlayColumn, Share>;
}

export interface YearRow extends OutcomeRow {
  year: number;
  /** Sum of the price paid for the row's games, USD, rounded to cents. */
  spent: number;
  /** True for the current calendar year (from the injected clock). */
  yearToDate: boolean;
}

export interface OutcomeTable<R extends OutcomeRow = OutcomeRow> {
  key: string;
  title: string;
  /** How many games this table covers (the sum of its rows' games). */
  covered: number;
  rows: R[];
}

export interface PurchaseOutcomeCoverage {
  /** Owned games with a recorded price above zero. */
  pricedGames: number;
  /** Owned games with no recorded price (null or not above zero). */
  unpricedOwnedGames: number;
  /** Priced games with no (valid) purchase date. */
  undatedPricedGames: number;
  /** Games each table covers. */
  sameDay: number;
  price: number;
  byYear: number;
}

/** One row of the game list under the tables. */
export interface GameListRow {
  gameId: number;
  title: string;
  pricePaid: number;
  /** YYYY-MM-DD, or null when the purchase date is unknown. */
  purchasedAt: string | null;
  /** Lifetime Steam minutes (the sort key for Steam hours). */
  steamMinutes: number;
  /** Lifetime Steam hours, rounded to one decimal. */
  steamHours: number;
  rating: number | null;
}

export interface PurchaseOutcomes {
  sameDay: OutcomeTable;
  price: OutcomeTable;
  byYear: OutcomeTable<YearRow>;
  coverage: PurchaseOutcomeCoverage;
  /** Every priced game, newest purchase first, undated games last. */
  games: GameListRow[];
}

// ---------------------------------------------------------------------------
// Buckets
// ---------------------------------------------------------------------------

/**
 * The play column for a lifetime Steam minute count: 60 or more is 1h+, 1 to 59
 * is under an hour, anything else (0, negative, not a number) is 0 min.
 */
export function playColumn(minutes: number): PlayColumn {
  if (!Number.isFinite(minutes) || minutes < 1) return 'none';
  if (minutes >= HOUR_MINUTES) return 'hour_plus';
  return 'under_hour';
}

export interface BucketDef {
  key: string;
  label: string;
}

export const SAME_DAY_ROWS: readonly BucketDef[] = [
  { key: 'same-day:1', label: '1 game' },
  { key: 'same-day:2-3', label: '2 or 3 games' },
  { key: 'same-day:4+', label: '4 or more' },
];

/** The same-day row key for a group of `size` games bought on one date. */
export function sameDayKey(size: number): string {
  if (size >= 4) return 'same-day:4+';
  if (size >= 2) return 'same-day:2-3';
  return 'same-day:1';
}

export const PRICE_ROWS: readonly BucketDef[] = [
  { key: 'price:under-5', label: 'Under $5' },
  { key: 'price:5-15', label: '$5 to $14.99' },
  { key: 'price:15-30', label: '$15 to $29.99' },
  { key: 'price:30+', label: '$30 and up' },
];

/** The price row key for a USD price: exact edges at 5, 15 and 30. */
export function priceKey(pricePaid: number): string {
  if (pricePaid >= 30) return 'price:30+';
  if (pricePaid >= 15) return 'price:15-30';
  if (pricePaid >= 5) return 'price:5-15';
  return 'price:under-5';
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})/;

/**
 * The calendar date (YYYY-MM-DD) of a stored purchase date, or null when it is
 * missing or not a date. Only the leading date part is read, so a stored value
 * with a time suffix still lands on its calendar date.
 */
export function purchaseDate(purchasedAt: string | null | undefined): string | null {
  if (!purchasedAt) return null;
  const m = DATE_RE.exec(purchasedAt);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

// ---------------------------------------------------------------------------
// Cells and rows
// ---------------------------------------------------------------------------

/** A count out of a total, with the derived whole-number percent. */
export function share(count: number, total: number): Share {
  return { count, total, percent: total > 0 ? Math.round((count / total) * 100) : null };
}

interface Priced {
  gameId: number;
  pricePaid: number;
  date: string | null;
  column: PlayColumn;
}

function buildRow(def: BucketDef, members: Priced[], covered: number): OutcomeRow {
  const counts: Record<PlayColumn, number> = { hour_plus: 0, under_hour: 0, none: 0 };
  for (const m of members) counts[m.column]++;
  const n = members.length;
  return {
    key: def.key,
    label: def.label,
    gameIds: members.map((m) => m.gameId).sort((a, b) => a - b),
    games: share(n, covered),
    play: {
      hour_plus: share(counts.hour_plus, n),
      under_hour: share(counts.under_hour, n),
      none: share(counts.none, n),
    },
  };
}

function groupBy(items: Priced[], keyOf: (p: Priced) => string): Map<string, Priced[]> {
  const out = new Map<string, Priced[]>();
  for (const p of items) {
    const k = keyOf(p);
    const list = out.get(k);
    if (list) list.push(p);
    else out.set(k, [p]);
  }
  return out;
}

function fixedTable(
  key: string,
  title: string,
  defs: readonly BucketDef[],
  members: Priced[],
  keyOf: (p: Priced) => string,
): OutcomeTable {
  const groups = groupBy(members, keyOf);
  const covered = members.length;
  return {
    key,
    title,
    covered,
    rows: defs.map((def) => buildRow(def, groups.get(def.key) ?? [], covered)),
  };
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

/**
 * Compute the three tables, their coverage and the game list.
 *
 * @param input the priced games and the unpriced count from `getPurchaseOutcomeInputs`
 * @param now the current time; its UTC calendar year is the year-to-date year
 */
export function computePurchaseOutcomes(input: PurchaseOutcomeInputs, now: Date): PurchaseOutcomes {
  // A price that is not above zero is not a price: it joins the unpriced count
  // rather than any table (the query already excludes these; this is the module's
  // own guard so a caller cannot slip one in).
  const priced: Priced[] = [];
  const listRows: GameListRow[] = [];
  let rejected = 0;
  for (const g of input.games) {
    if (!Number.isFinite(g.pricePaid) || g.pricePaid <= 0) {
      rejected++;
      continue;
    }
    const minutes = Number.isFinite(g.playtimeMinutes) ? Math.max(0, g.playtimeMinutes) : 0;
    const date = purchaseDate(g.purchasedAt);
    priced.push({ gameId: g.gameId, pricePaid: g.pricePaid, date, column: playColumn(minutes) });
    listRows.push({
      gameId: g.gameId,
      title: g.title,
      pricePaid: g.pricePaid,
      purchasedAt: date,
      steamMinutes: minutes,
      steamHours: Math.round(minutes / 6) / 10,
      rating: g.enjoymentRating ?? null,
    });
  }

  const dated = priced.filter((p) => p.date !== null);

  // Same day: a game's row is the size of the group of priced, dated games that
  // share its calendar purchase date.
  const groupSize = new Map<string, number>();
  for (const p of dated) groupSize.set(p.date as string, (groupSize.get(p.date as string) ?? 0) + 1);
  const sameDay = fixedTable('same-day', 'Bought on the same day', SAME_DAY_ROWS, dated, (p) =>
    sameDayKey(groupSize.get(p.date as string) ?? 1),
  );

  const price = fixedTable('price', 'What you paid', PRICE_ROWS, priced, (p) => priceKey(p.pricePaid));

  const currentYear = now.getUTCFullYear();
  const byYearGroups = groupBy(dated, (p) => (p.date as string).slice(0, 4));
  const yearRows: YearRow[] = [...byYearGroups.entries()]
    .map(([y, members]) => {
      const year = Number(y);
      const yearToDate = year === currentYear;
      const row = buildRow(
        { key: `year:${y}`, label: yearToDate ? `${y} (year to date)` : y },
        members,
        dated.length,
      );
      const cents = members.reduce((sum, m) => sum + Math.round(m.pricePaid * 100), 0);
      return { ...row, year, spent: cents / 100, yearToDate };
    })
    .sort((a, b) => a.year - b.year);
  const byYear: OutcomeTable<YearRow> = {
    key: 'by-year',
    title: 'By year bought',
    covered: dated.length,
    rows: yearRows,
  };

  return {
    sameDay,
    price,
    byYear,
    coverage: {
      pricedGames: priced.length,
      unpricedOwnedGames: input.unpricedOwnedCount + rejected,
      undatedPricedGames: priced.length - dated.length,
      sameDay: sameDay.covered,
      price: price.covered,
      byYear: byYear.covered,
    },
    games: sortGameList(listRows, 'purchasedAt', 'desc'),
  };
}

// ---------------------------------------------------------------------------
// Game list
// ---------------------------------------------------------------------------

export type GameListSortKey = 'title' | 'pricePaid' | 'purchasedAt' | 'steamHours' | 'rating';
export type SortDirection = 'asc' | 'desc';

function sortValue(row: GameListRow, key: GameListSortKey): string | number | null {
  switch (key) {
    case 'title':
      return row.title;
    case 'pricePaid':
      return row.pricePaid;
    case 'purchasedAt':
      return row.purchasedAt;
    case 'steamHours':
      return row.steamMinutes;
    case 'rating':
      return row.rating;
  }
}

function compareValues(a: string | number, b: string | number): number {
  if (typeof a === 'string' && typeof b === 'string') {
    return a.localeCompare(b, 'en', { sensitivity: 'base' });
  }
  return (a as number) - (b as number);
}

/**
 * Sort the game list by one column. Returns a new array. Rows with no value for
 * the column (no purchase date, no rating) go last in both directions; ties
 * fall back to gameId ascending so the order is stable.
 */
export function sortGameList(
  rows: readonly GameListRow[],
  key: GameListSortKey,
  direction: SortDirection,
): GameListRow[] {
  const sign = direction === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = sortValue(a, key);
    const vb = sortValue(b, key);
    if (va === null && vb === null) return a.gameId - b.gameId;
    if (va === null) return 1;
    if (vb === null) return -1;
    const c = compareValues(va, vb);
    return c !== 0 ? sign * c : a.gameId - b.gameId;
  });
}

/** The game list rows a table row covers, in the list's current order. */
export function filterGameList(rows: readonly GameListRow[], row: Pick<OutcomeRow, 'gameIds'>): GameListRow[] {
  const ids = new Set(row.gameIds);
  return rows.filter((r) => ids.has(r.gameId));
}
