/**
 * Extra invented Wishlist games for checking the purchase layouts by eye.
 *
 * Run it once against a fresh offline run, after the launcher has seeded and
 * started and before anyone opens the app:
 *
 *   HOARD_TEST_MODE=true HOARD_TEST_DB=/absolute/path/to/new-run/fixture.db \
 *     node --import tsx scripts/tests/purchase-fixtures.ts [--anchor 2026-01-31T12:00:00Z]
 *
 * Every date is relative to the anchor, which defaults to now. Pass the same
 * recent anchor to two runs to compare them. On success the one line on stdout is
 * `FIXTURES {"<title>": <game id>, ...}`.
 *
 * It imports only modules that older trees also have, so the same file works on
 * the tree before a layout change and on the tree after it.
 */
import Database from 'better-sqlite3';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { assertCheckout, assertDatabasePath, isTestMode, requireTestContext } from '../test-mode-policy.mjs';
import { isStalePrice } from '../../src/lib/db/price-age';
import { calculateDealScore, resolvePurchaseBasis } from '../../src/lib/scoring/engine';
import {
  DEFAULT_MIN_SNAPSHOTS,
  computePriceRecurrence,
  historyHasContinuity,
  type PriceRecurrenceKind,
  type RecurrenceRow,
} from '../../src/lib/scoring/priceRecurrence';
import { assessHistoryReach } from '../../src/lib/sync/history-reach';

const root = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '../..'));
const USER_ID = 'fixture-player';
const DAY_MS = 86_400_000;
/** Seeded games use 900000001 to 900000060. */
const FIRST_APP_ID = 900000101;
/** Well inside the 36 hours after which a price counts as old. */
const MAX_ANCHOR_AGE_MS = 12 * 3_600_000;

/** A price held for a number of days in a row. */
type Stretch = readonly [price: number, days: number];

interface Offer {
  store: string;
  regular: number;
  /** Null when no historical low is known. */
  low: number | null;
  /** One observation a day, oldest first. */
  history: readonly Stretch[];
  /** Days between the last observation and the anchor. */
  endedDaysAgo?: number;
}

interface Fixture {
  title: string;
  genre: string;
  /** 1 to 5, or null when the player never rated it. */
  interest: number | null;
  reviews: { score: number; count: number; description: string } | null;
  story: number | null;
  median: { hours: number; sample: number } | null;
  /** An active price alert on a watched game. */
  alertAt?: number;
  offer: Offer | null;
  expected: { kind: PriceRecurrenceKind; atLow: boolean; stale: boolean; storedScore?: number } | null;
  hiddenByDefault?: true;
}

const fixtures: readonly Fixture[] = [
  {
    title: 'Beaconfall II', genre: 'Adventure', interest: 5,
    reviews: { score: 90, count: 2100, description: 'Very Positive' },
    story: 20, median: { hours: 32, sample: 200 }, alertAt: 20,
    offer: { store: 'Steam', regular: 24, low: 20, history: [[24, 30], [20, 1], [24, 29]] },
    expected: { kind: 'none', atLow: false, stale: false, storedScore: 68 },
  },
  {
    title: 'Iron Veil', genre: 'Action', interest: 1,
    reviews: { score: 81, count: 640, description: 'Very Positive' },
    story: 14, median: { hours: 18, sample: 240 },
    offer: { store: 'Steam', regular: 60, low: 24, history: [[60, 25], [26, 3], [60, 31], [24, 1]] },
    expected: { kind: 'new', atLow: true, stale: false },
  },
  {
    title: 'Northwake', genre: 'Strategy', interest: 4,
    reviews: { score: 93, count: 8700, description: 'Very Positive' },
    story: 11, median: { hours: 16, sample: 310 },
    offer: { store: 'Steam', regular: 30, low: 12, history: [[30, 3], [12, 3], [30, 30], [12, 3], [30, 40], [12, 2]] },
    expected: { kind: 'repeat', atLow: true, stale: false },
  },
  {
    title: 'Lilac Orbit', genre: 'Puzzle', interest: null,
    reviews: { score: 76, count: 42, description: 'Mostly Positive' },
    story: 7, median: { hours: 9, sample: 30 },
    offer: { store: 'Steam', regular: 30, low: 18, history: [[18, 3]] },
    expected: { kind: 'first-recorded', atLow: true, stale: false },
  },
  {
    title: 'Pale Tide', genre: 'Simulation', interest: 2,
    reviews: { score: 72, count: 130, description: 'Mostly Positive' },
    story: null, median: null,
    offer: { store: 'Steam', regular: 15, low: 9, history: [[9, 1]] },
    expected: { kind: 'unknown', atLow: true, stale: false },
  },
  {
    title: 'Old Ferry', genre: 'Adventure', interest: 3,
    reviews: { score: 87, count: 410, description: 'Very Positive' },
    story: 10, median: { hours: 12, sample: 90 },
    offer: { store: 'Steam', regular: 25, low: 10, history: [[25, 20], [10, 3], [25, 30], [15, 2]], endedDaysAgo: 3 },
    expected: { kind: 'repeat', atLow: false, stale: true },
  },
  {
    title: 'Ink Relay', genre: 'Puzzle', interest: 2,
    reviews: { score: 84, count: 950, description: 'Very Positive' },
    story: 4, median: { hours: 3, sample: 150 },
    offer: { store: 'Steam', regular: 20, low: 12, history: [[20, 20], [12, 3], [20, 30], [16, 3]] },
    expected: { kind: 'repeat', atLow: false, stale: false },
  },
  {
    title: 'The Cartographer of the Last Harbour', genre: 'RPG', interest: 4,
    reviews: { score: 88, count: 12400, description: 'Very Positive' },
    story: 25, median: { hours: 30, sample: 500 },
    offer: {
      store: 'Lanternkeepers’ Cooperative Game Exchange', regular: 49.98, low: 20,
      history: [[34.99, 3]],
    },
    expected: { kind: 'first-recorded', atLow: false, stale: false },
  },
  {
    title: 'Moss Signal', genre: 'Puzzle', interest: 5,
    reviews: { score: 91, count: 75, description: 'Positive' },
    story: 9, median: { hours: 11, sample: 50 },
    offer: {
      store: 'Lanternkeepers’ Cooperative Game Exchange', regular: 40, low: 10,
      history: [[40, 20], [10, 3], [40, 30], [25, 2]],
    },
    expected: { kind: 'repeat', atLow: false, stale: false },
  },
  {
    title: 'Amber Static', genre: 'Action', interest: null,
    reviews: { score: 82, count: 1500, description: 'Very Positive' },
    story: 6, median: { hours: 8, sample: 120 },
    offer: { store: 'Steam', regular: 18, low: null, history: [[18, 30]] },
    expected: { kind: 'none', atLow: false, stale: false },
  },
  {
    title: 'Flat Harbor', genre: 'Simulation', interest: 3,
    reviews: { score: 78, count: 330, description: 'Mostly Positive' },
    story: 12, median: { hours: 15, sample: 80 },
    offer: { store: 'Steam', regular: 20, low: 20, history: [[20, 30]] },
    expected: { kind: 'none', atLow: true, stale: false },
  },
  {
    title: 'The Night Keeper of the Observatory at Salt Hollow', genre: 'Adventure', interest: 2,
    reviews: { score: 85, count: 5200, description: 'Very Positive' },
    story: 13, median: { hours: 17, sample: 210 },
    offer: { store: 'Steam', regular: 16, low: null, history: [[16, 30]], endedDaysAgo: 4 },
    expected: { kind: 'none', atLow: false, stale: true },
  },
  {
    title: 'Quiet Meridian', genre: 'Simulation', interest: 3, hiddenByDefault: true,
    reviews: { score: 79, count: 220, description: 'Mostly Positive' },
    story: 8, median: { hours: 10, sample: 60 },
    offer: null,
    expected: null,
  },
  {
    title: 'Glass Parade', genre: 'Strategy', interest: 3, hiddenByDefault: true,
    reviews: null, story: 6, median: { hours: 7, sample: 40 },
    offer: { store: 'Steam', regular: 22, low: 11, history: [[22, 10], [11, 2]] },
    expected: { kind: 'new', atLow: true, stale: false },
  },
  {
    title: 'Tin Comet', genre: 'Action', interest: 3, hiddenByDefault: true,
    reviews: null, story: 5, median: { hours: 6, sample: 40 },
    offer: { store: 'Steam', regular: 0, low: 0, history: [[0, 3]] },
    expected: { kind: 'none', atLow: true, stale: false },
  },
];

/** What the shipped seed leaves behind. Opening the app or editing anything changes at least one. */
const SEED_FACTS: ReadonlyArray<readonly [label: string, sql: string, expected: number]> = [
  ['accounts', 'SELECT count(*) FROM user', 1],
  ['sign-ins', 'SELECT count(*) FROM session', 0],
  ['games', 'SELECT count(*) FROM games', 60],
  ['seeded game ids', "SELECT count(*) FROM games WHERE steam_app_id = 900000000 + id AND developer = 'Fixture Workshop' AND source = 'sync'", 60],
  ['first and last title', "SELECT count(*) FROM games WHERE (id = 1 AND title = 'Lantern Circuit') OR (id = 60 AND title = 'Silver Expedition')", 2],
  ['games touched by a page', 'SELECT count(*) FROM games WHERE itad_game_id IS NOT NULL OR price_history_backfilled_at IS NOT NULL OR last_viewed_at IS NOT NULL', 0],
  ['edit times', 'SELECT count(*) FROM (SELECT updated_at FROM games UNION SELECT updated_at FROM user_games)', 1],
  ['memberships', `SELECT count(*) FROM user_games WHERE user_id = '${USER_ID}' AND playtime_source = 'auto' AND playtime_source_chosen_at IS NULL`, 60],
  ['owned games', 'SELECT count(*) FROM user_games WHERE is_owned = 1', 36],
  ['Wishlist games', 'SELECT count(*) FROM user_games WHERE is_wishlisted = 1 AND is_owned = 0', 18],
  ['watched games', 'SELECT count(*) FROM user_games WHERE is_watchlisted = 1', 6],
  ['prices', 'SELECT count(*) FROM price_snapshots WHERE fetched_itad_id IS NULL AND deal_score IS NOT NULL', 480],
  ['play records', 'SELECT count(*) FROM playtime_snapshots', 108],
  ['price alerts', 'SELECT count(*) FROM price_alerts WHERE last_notified_at IS NULL', 6],
  ['genres', "SELECT count(*) FROM tags WHERE type = 'genre'", 6],
  ['sync runs', 'SELECT count(*) FROM sync_log', 0],
  ['saved scoring or alert settings', "SELECT count(*) FROM settings WHERE key LIKE 'scoring%' OR key = 'min_snapshots_for_atl_alert'", 0],
];

function parseAnchor(raw: string | undefined, now: Date): Date {
  if (raw === undefined) return now;
  const anchor = new Date(raw);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(raw) || Number.isNaN(anchor.getTime())) {
    throw new Error('--anchor must be a UTC time such as 2026-01-31T12:00:00Z');
  }
  const age = now.getTime() - anchor.getTime();
  if (age < 0 || age > MAX_ANCHOR_AGE_MS) throw new Error('--anchor must lie in the last 12 hours');
  return anchor;
}

/** Admit only the database the launcher made for this checkout. */
function admitRun(): { database: string; email: string; assertSameFile: () => void } {
  if (!isTestMode()) throw new Error('Purchase fixtures require HOARD_TEST_MODE=true');
  if (realpathSync(process.cwd()) !== root) throw new Error('Run purchase fixtures from their own checkout');
  assertCheckout(root);
  const database: string = assertDatabasePath(process.env.HOARD_TEST_DB, root, false);
  const contextPath = join(dirname(database), 'launcher.json');
  const given = process.env.HOARD_TEST_CONTEXT;
  if (given !== undefined && given !== contextPath) throw new Error('The launcher context belongs to another run');
  if (!lstatSync(contextPath, { throwIfNoEntry: false })?.isFile()) throw new Error('No launcher context beside the test database');
  const { secret } = JSON.parse(readFileSync(contextPath, 'utf8')) as { secret?: string };
  // The launcher hands these two to its own children; this process starts outside it.
  const env = { ...process.env, HOARD_TEST_CONTEXT: contextPath, BETTER_AUTH_SECRET: secret };
  const { email } = requireTestContext(env);
  return { database, email, assertSameFile: () => { requireTestContext(env); } };
}

function assertUntouchedSeed(db: Database.Database, email: string): void {
  const known = db.prepare('SELECT count(*) FROM games WHERE steam_app_id = ? OR title = ?').pluck();
  if (fixtures.some((fixture, i) => known.get(FIRST_APP_ID + i, fixture.title) !== 0)) {
    throw new Error('Purchase fixtures were already added to this database');
  }
  if (db.prepare('SELECT email FROM user WHERE id = ?').pluck().get(USER_ID) !== email) {
    throw new Error('The database does not hold the synthetic fixture account');
  }
  for (const [label, sql, expected] of SEED_FACTS) {
    const found = db.prepare(sql).pluck().get();
    if (found !== expected) throw new Error(`Not an untouched synthetic seed: ${label} is ${String(found)}, expected ${expected}`);
  }
}

function insertFixture(db: Database.Database, fixture: Fixture, appId: number, anchor: Date): number {
  const ago = (days: number): string => new Date(anchor.getTime() - days * DAY_MS).toISOString();
  const { title, offer, reviews, story, median } = fixture;
  const prices = offer ? offer.history.flatMap(([price, days]) => Array<number>(days).fill(price)) : [];
  const firstDay = prices.length > 0 ? (offer?.endedDaysAgo ?? 0) + prices.length - 1 : 30;
  const at = anchor.toISOString();

  const id = Number(db.prepare(`INSERT INTO games (steam_app_id, title, description, short_description,
    release_date, developer, publisher, review_score, review_count, review_description,
    hltb_main, hltb_last_updated, hltb_manual, steam_playtime_median, steam_playtime_sample_size, steam_playtime_updated_at,
    review_last_updated, metadata_last_updated, is_released, source, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 1, 'sync', ?, ?)`)
    .run(appId, title,
      `${title} is an invented game for checking how a purchase reads. All characters, places and prices are synthetic.`,
      'An invented game for checking how a purchase reads.',
      ago(firstDay).slice(0, 10), 'Fixture Workshop', 'Fixture Workshop',
      reviews?.score ?? null, reviews?.count ?? null, reviews?.description ?? null,
      story, story === null ? null : at, median?.hours ?? null, median?.sample ?? null, median ? at : null,
      at, at, ago(firstDay), at).lastInsertRowid);

  const tagged = db.prepare("INSERT INTO game_tags (game_id, tag_id) SELECT ?, id FROM tags WHERE name = ? AND type = 'genre'")
    .run(id, fixture.genre);
  if (tagged.changes !== 1) throw new Error(`The seed has no genre ${fixture.genre}`);

  // An unrated game stores the neutral 3 without a rating time, as the app does.
  const interest = fixture.interest ?? 3;
  db.prepare(`INSERT INTO user_games (user_id, game_id, is_owned, is_wishlisted, is_watchlisted, wishlisted_locally,
    wishlisted_at, playtime_source, personal_interest, interest_rated_at, created_at, updated_at)
    VALUES (?, ?, 0, 1, ?, 0, ?, 'auto', ?, ?, ?, ?)`)
    .run(USER_ID, id, Number(fixture.alertAt !== undefined), ago(firstDay), interest,
      fixture.interest === null ? null : at, ago(firstDay), at);
  if (fixture.alertAt !== undefined) {
    db.prepare(`INSERT INTO price_alerts (user_id, game_id, target_price, notify_on_all_time_low, notify_on_threshold, is_active)
      VALUES (?, ?, ?, 1, 1, 1)`).run(USER_ID, id, fixture.alertAt);
  }

  if (offer) {
    const basis = resolvePurchaseBasis({ playtimePreference: 'auto', hltbMain: story, hltbManual: false,
      steamPlaytimeMedian: median?.hours ?? null, steamPlaytimeSampleSize: median?.sample ?? null, isReleased: true });
    const insertPrice = db.prepare(`INSERT INTO price_snapshots (game_id, store, price_current, price_regular, discount_percent,
      currency, historical_low_price, is_historical_low, deal_score, snapshot_date, observed_at, url)
      VALUES (?, ?, ?, ?, ?, 'USD', ?, ?, ?, ?, ?, ?)`);
    prices.forEach((price, i) => {
      const observed = ago(firstDay - i);
      const score = calculateDealScore({ currentPrice: price, regularPrice: offer.regular, historicalLow: offer.low ?? price,
        reviewPercent: reviews?.score ?? null, hltbMainHours: basis.hours, personalInterest: interest }).overall;
      insertPrice.run(id, offer.store, price, offer.regular,
        offer.regular > 0 ? Math.round((1 - price / offer.regular) * 100) : 0,
        offer.low, Number(offer.low !== null && price <= offer.low), score, observed.slice(0, 10), observed,
        `https://store.fixture.invalid/games/${id}`);
    });
  }
  return id;
}

interface StoredPrice {
  store: string;
  date: string;
  priceCurrent: number;
  priceRegular: number;
  discountPercent: number;
  atLow: number;
  score: number;
  observedAt: string;
}

/** Judge the stored rows with the app's own rules, so a fixture never shows another state than its name says. */
function assertState(db: Database.Database, fixture: Fixture, id: number, anchor: Date): void {
  const stored = db.prepare(`SELECT store, snapshot_date AS date, price_current AS priceCurrent, price_regular AS priceRegular,
    discount_percent AS discountPercent, is_historical_low AS atLow, deal_score AS score, observed_at AS observedAt
    FROM price_snapshots WHERE game_id = ? ORDER BY snapshot_date`).all(id) as StoredPrice[];
  const last = stored.at(-1);
  const { expected } = fixture;
  if (!last || !expected) {
    if (last || expected) throw new Error(`${fixture.title}: prices and expected state disagree`);
    return;
  }
  const rows: RecurrenceRow[] = stored.map((row) => ({ store: row.store, date: row.date, priceCurrent: row.priceCurrent,
    priceRegular: row.priceRegular, discountPercent: row.discountPercent, isLive: true }));
  const asOf = anchor.toISOString().slice(0, 10);
  const releaseDate = db.prepare('SELECT release_date FROM games WHERE id = ?').pluck().get(id) as string;
  const { kind } = computePriceRecurrence({
    rows, current: rows[rows.length - 1], asOf,
    reach: assessHistoryReach({ releaseDate, earliestSnapshotDate: rows[0].date }),
    snapshotCount: rows.length, minSnapshots: DEFAULT_MIN_SNAPSHOTS,
    continuityOk: historyHasContinuity({ rowDates: rows.map((row) => row.date), backfilled: false, asOf }),
  });
  const found = {
    kind, atLow: last.atLow === 1,
    stale: isStalePrice({ snapshotDate: last.date, observedAt: last.observedAt }, anchor),
    storedScore: expected.storedScore === undefined ? undefined : last.score,
  };
  if (found.kind !== expected.kind || found.atLow !== expected.atLow || found.stale !== expected.stale
    || found.storedScore !== expected.storedScore) {
    throw new Error(`${fixture.title}: expected ${JSON.stringify(expected)}, stored ${JSON.stringify(found)}`);
  }
}

/** The Wishlist page hides games without a price or without reviews until asked. */
function assertWishlistCounts(db: Database.Database): void {
  const counts = db.prepare(`SELECT count(*) AS total, sum(g.is_released = 1 AND g.review_score IS NOT NULL
      AND EXISTS (SELECT 1 FROM price_snapshots ps WHERE ps.game_id = g.id)) AS visible
    FROM user_games ug JOIN games g ON g.id = ug.game_id
    WHERE ug.user_id = ? AND ug.is_wishlisted = 1 AND ug.wishlist_removed_at IS NULL`).get(USER_ID) as { total: number; visible: number };
  const hidden = fixtures.filter((fixture) => fixture.hiddenByDefault).length;
  const visible = 18 + fixtures.length - hidden;
  if (counts.visible !== visible || counts.total !== visible + hidden) {
    throw new Error(`Wishlist shows ${counts.visible} of ${counts.total}, expected ${visible} of ${visible + hidden}`);
  }
}

export function addPurchaseFixtures(rawAnchor?: string): Record<string, number> {
  const { database, email, assertSameFile } = admitRun();
  const anchor = parseAnchor(rawAnchor, new Date());
  const db = new Database(database, { fileMustExist: true, timeout: 10_000 });
  try {
    db.pragma('foreign_keys = ON');
    assertSameFile();
    // Take the write lock before looking, so nothing can change between the checks and the inserts.
    const ids = db.transaction(() => {
      assertUntouchedSeed(db, email);
      const added = fixtures.map((fixture, i): [string, number] => {
        const id = insertFixture(db, fixture, FIRST_APP_ID + i, anchor);
        assertState(db, fixture, id, anchor);
        return [fixture.title, id];
      });
      assertWishlistCounts(db);
      return Object.fromEntries(added);
    }).immediate();
    console.error(`Purchase fixtures added, anchor ${anchor.toISOString()}`);
    return ids;
  } finally {
    db.close();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { anchor: { type: 'string' } } });
    console.log(`FIXTURES ${JSON.stringify(addPurchaseFixtures(values.anchor))}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Adding purchase fixtures failed');
    process.exitCode = 1;
  }
}
