import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const TAG = '0024_playtime_source_chosen_at';
const START = pathToFileURL(join(ROOT, 'scripts/start.mjs')).href;
const directories: string[] = [];
const connections: Database.Database[] = [];

/** A database migrated and journaled through 0023, with legacy memberships. */
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'hoard-chosen-at-'));
  directories.push(directory);
  const file = join(directory, 'hoard.db');
  const db = new Database(file);
  connections.push(db);
  db.exec('CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC)');
  const journal = JSON.parse(readFileSync(join(ROOT, 'drizzle/meta/_journal.json'), 'utf8')) as {
    entries: { tag: string }[];
  };
  for (const { tag } of journal.entries) {
    if (tag === TAG) break;
    db.exec(readFileSync(join(ROOT, 'drizzle', `${tag}.sql`), 'utf8'));
    db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, 1)').run(tag);
  }
  db.exec(`
    INSERT INTO games (id, steam_app_id, title) VALUES (1, 1, 'Story'), (2, 2, 'Reviews');
    INSERT INTO user_games (user_id, game_id, playtime_source) VALUES ('default', 1, 'hltb'), ('default', 2, 'steam_reviews');
  `);
  return { db, file };
}

async function boot(file: string) {
  // Exercise the native Node startup boundary, not a Vite-transformed runner.
  const { runMigrations } = await import(/* @vite-ignore */ START);
  await runMigrations({ dbPath: file });
}

function journalCount(db: Database.Database) {
  return db.prepare('SELECT count(*) AS count FROM __drizzle_migrations WHERE hash = ?').get(TAG);
}

function column(db: Database.Database) {
  return db.prepare(`SELECT type, "notnull", dflt_value FROM pragma_table_xinfo('user_games') WHERE name = ?`)
    .get('playtime_source_chosen_at');
}

const TABLES = ['games', 'user_games', 'price_snapshots'] as const;
type TableName = (typeof TABLES)[number];
type Row = Record<string, string | number | null>;

const day = (n: number) =>
  `2025-${String(1 + (n % 12)).padStart(2, '0')}-${String(1 + (n % 28)).padStart(2, '0')} 08:00:00`;
/** NULL on every fifth row; the salt keeps the columns from all being NULL together. */
const sparse = (n: number, salt: number, value: string | number) => ((n + salt) % 5 === 0 ? null : value);

/**
 * 120 games, each held by two users and priced at two stores on two dates.
 * Rows depend only on their index. A migration never reads these values, so they
 * only need to be varied, not realistic.
 */
function populatedRows(): Record<TableName, Row[]> {
  const games = Array.from({ length: 120 }, (_, n): Row => ({
    id: n + 1,
    steam_app_id: 1000 + n,
    itad_game_id: sparse(n, 0, `itad-${n}`),
    title: `Game ${n}`,
    description: sparse(n, 1, `Description ${n}`),
    short_description: sparse(n, 2, `Summary ${n}`),
    header_image_url: sparse(n, 3, `https://example.test/header/${n}`),
    capsule_image_url: sparse(n, 4, `https://example.test/capsule/${n}`),
    release_date: sparse(n, 0, day(n + 2)),
    developer: sparse(n, 1, `Developer ${n}`),
    publisher: sparse(n, 2, `Publisher ${n}`),
    review_score: sparse(n, 1, n % 100),
    review_count: sparse(n, 3, n + 10),
    review_description: sparse(n, 4, `Review summary ${n}`),
    hltb_id: sparse(n, 0, n + 2000),
    hltb_main: sparse(n, 2, n + 0.5),
    hltb_main_extra: sparse(n, 1, n + 1.5),
    hltb_completionist: sparse(n, 2, n + 2.5),
    hltb_last_updated: sparse(n, 3, day(n + 3)),
    hltb_miss_count: sparse(n, 0, 1 + (n % 4)),
    is_coop: sparse(n, 3, n % 2),
    is_multiplayer: sparse(n, 1, n % 2),
    source: n % 2 === 0 ? 'sync' : 'lookup',
    last_viewed_at: sparse(n, 2, 1735689600 + n),
    created_at: day(n),
    updated_at: day(n + 1),
    steam_playtime_median: sparse(n, 4, n + 0.25),
    steam_playtime_sample_size: sparse(n, 3, n + 20),
    steam_playtime_updated_at: sparse(n, 4, day(n + 4)),
    steam_playtime_miss_count: sparse(n, 0, 1 + (n % 3)),
    review_last_updated: sparse(n, 1, day(n + 5)),
    price_history_backfilled_at: sparse(n, 2, 1735689600000 + n),
    price_history_miss_count: sparse(n, 3, 1 + (n % 5)),
    is_released: sparse(n, 0, n % 2),
    is_early_access: sparse(n, 4, n % 2),
    metadata_last_updated: sparse(n, 0, day(n + 6)),
  }));
  const userGames = Array.from({ length: 240 }, (_, n): Row => ({
    id: n + 1,
    user_id: n < 120 ? 'default' : 'second-user',
    game_id: 1 + (n % 120),
    is_owned: sparse(n, 0, n % 2),
    is_wishlisted: sparse(n, 1, n % 2),
    is_watchlisted: sparse(n, 2, n % 2),
    is_ignored: sparse(n, 3, n % 2),
    playtime_minutes: sparse(n, 4, n * 10),
    playtime_recent_minutes: sparse(n, 0, n),
    last_played: sparse(n, 1, day(n)),
    personal_interest: sparse(n, 2, 1 + (n % 5)),
    interest_rated_at: sparse(n, 3, day(n + 1)),
    price_threshold: sparse(n, 4, n + 0.99),
    notes: sparse(n, 0, `Note ${n}`),
    created_at: day(n + 2),
    updated_at: day(n + 3),
    wishlist_removed_at: sparse(n, 1, day(n + 4)),
    price_paid: sparse(n, 2, n + 0.49),
    price_paid_at: sparse(n, 3, day(n + 5)),
    price_paid_suggested: sparse(n, 4, n + 0.79),
    price_paid_suggestion_dismissed_at: sparse(n, 0, day(n + 6)),
    enjoyment_rating: sparse(n, 1, 1 + (n % 5)),
    enjoyment_rated_at: sparse(n, 2, day(n + 7)),
    wishlisted_locally: n % 2,
    playtime_source: n % 3 === 0 ? 'steam_reviews' : 'hltb',
    wishlisted_at: sparse(n, 3, day(n + 8)),
    completion_status: n % 2 === 0 ? 'unplayed' : 'completed',
    backlog_state: sparse(n, 4, `state-${n % 3}`),
    priority: sparse(n, 0, n % 4),
    started_at: sparse(n, 1, day(n + 9)),
    abandoned_at: sparse(n, 2, day(n + 10)),
    purchased_at: sparse(n, 3, day(n + 11)),
    purchased_at_suggested: sparse(n, 4, day(n + 12)),
    last_auto_alert_price: sparse(n, 0, n + 0.19),
  }));
  const snapshots = Array.from({ length: 480 }, (_, n): Row => ({
    id: n + 1,
    game_id: 1 + (n % 120),
    store: n % 240 < 120 ? 'steam' : 'gog',
    price_current: (n % 60) + 0.99,
    price_regular: (n % 60) + 10.99,
    discount_percent: sparse(n, 0, n % 90),
    currency: sparse(n, 1, n % 2 === 0 ? 'USD' : 'EUR'),
    url: sparse(n, 2, `https://example.test/${n}`),
    is_historical_low: sparse(n, 3, n % 2),
    historical_low_price: sparse(n, 4, (n % 60) + 0.49),
    deal_score: sparse(n, 0, n % 100),
    snapshot_date: n < 240 ? '2025-01-15' : '2025-02-15',
    created_at: day(n),
    observed_at: sparse(n, 1, day(n + 1)),
  }));
  return { games, user_games: userGames, price_snapshots: snapshots };
}

function insertRows(db: Database.Database, table: TableName, rows: Row[]) {
  const names = Object.keys(rows[0]);
  const insert = db.prepare(
    `INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map((name) => `@${name}`).join(', ')})`,
  );
  db.transaction(() => rows.forEach((row) => insert.run(row)))();
}

/** What the rows fail to exercise, judged by the migrated table rather than a second column list. */
function coverageGaps(db: Database.Database, table: TableName, rows: Row[]) {
  const columns = db.prepare(`PRAGMA table_xinfo(${table})`).all() as {
    name: string;
    notnull: number;
    dflt_value: string | null;
  }[];
  return columns.flatMap(({ name, notnull, dflt_value }) => {
    const fallback = db.prepare(`SELECT ${dflt_value ?? 'NULL'}`).pluck().get();
    const gaps: string[] = [];
    if (!rows.some((row) => row[name] != null && row[name] !== fallback)) {
      gaps.push(`${table}.${name} never holds a non-default value`);
    }
    if (!notnull && !rows.some((row) => row[name] === null)) gaps.push(`${table}.${name} is never NULL`);
    return gaps;
  });
}

function readRows(db: Database.Database, table: TableName, columns = '*') {
  return db.prepare(`SELECT ${columns} FROM ${table} ORDER BY id`).all() as Row[];
}

/** Every row of the three tables, their columns and indexes, and the whole migration journal. */
function readState(db: Database.Database) {
  return {
    rows: TABLES.map((table) => readRows(db, table)),
    schema: db.prepare(`
      SELECT type, name, tbl_name, sql FROM sqlite_master
      WHERE tbl_name IN ('games', 'user_games', 'price_snapshots') ORDER BY type, name
    `).all(),
    journal: db.prepare('SELECT * FROM __drizzle_migrations ORDER BY id').all(),
  };
}

afterEach(() => {
  for (const db of connections.splice(0)) db.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

describe('0024 playtime_source_chosen_at migration', () => {
  it('G1: adds a nullable TEXT column, journals once and leaves every preference unchanged', async () => {
    const { db, file } = fixture();
    await boot(file);
    await boot(file);
    expect(column(db)).toEqual({ type: 'TEXT', notnull: 0, dflt_value: null });
    expect(journalCount(db)).toEqual({ count: 1 });
    expect(db.prepare('SELECT game_id, playtime_source, playtime_source_chosen_at FROM user_games ORDER BY game_id').all()).toEqual([
      { game_id: 1, playtime_source: 'hltb', playtime_source_chosen_at: null },
      { game_id: 2, playtime_source: 'steam_reviews', playtime_source_chosen_at: null },
    ]);
  });

  it('leaves every old value of a populated database unchanged, and a second start changes nothing', async () => {
    const { db, file } = fixture();
    // Replace the fixture's two rows, whose timestamps come from the clock.
    db.exec('DELETE FROM user_games; DELETE FROM games');
    const seeded = populatedRows();
    for (const table of TABLES) insertRows(db, table, seeded[table]);
    expect([
      ...coverageGaps(db, 'games', seeded.games),
      ...coverageGaps(db, 'user_games', seeded.user_games),
      ...coverageGaps(db, 'price_snapshots', seeded.price_snapshots),
    ]).toEqual([]);
    expect(new Set(seeded.user_games.map((row) => row.user_id)).size).toBeGreaterThan(1);
    expect(new Set(seeded.user_games.map((row) => row.playtime_source))).toEqual(new Set(['hltb', 'steam_reviews']));

    expect(column(db)).toBeUndefined();
    const before = TABLES.map((table) => ({ table, rows: readRows(db, table) }));
    expect(before.map(({ rows }) => rows.length)).toEqual([120, 240, 480]);

    await boot(file);
    for (const { table, rows } of before) {
      const after = readRows(db, table, Object.keys(rows[0]).join(', '));
      expect(after.length, `${table} row count`).toBe(rows.length);
      expect(after, `${table} old columns`).toEqual(rows);
    }
    expect(
      db.prepare('SELECT count(*) FROM user_games WHERE playtime_source_chosen_at IS NOT NULL').pluck().get(),
      'user_games rows with a chosen-at time',
    ).toBe(0);

    const first = readState(db);
    await boot(file);
    const second = readState(db);
    expect(second.rows, 'rows after the second start').toEqual(first.rows);
    expect(second.schema, 'schema after the second start').toEqual(first.schema);
    expect(second.journal, 'journal after the second start').toEqual(first.journal);
  });

  it('G2: journals a column a dev boot already added, with no duplicate-column crash', async () => {
    const { db, file } = fixture();
    db.exec('ALTER TABLE user_games ADD COLUMN playtime_source_chosen_at TEXT');
    await boot(file);
    await boot(file);
    expect(column(db)).toEqual({ type: 'TEXT', notnull: 0, dflt_value: null });
    expect(journalCount(db)).toEqual({ count: 1 });
  });

  it('revalidates an already-journaled 0024 whose column is incompatible', async () => {
    const { db, file } = fixture();
    db.exec('ALTER TABLE user_games ADD COLUMN playtime_source_chosen_at INTEGER');
    db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, 1)').run(TAG);
    await expect(boot(file)).rejects.toThrow('Incompatible user_games.playtime_source_chosen_at schema');
    expect(journalCount(db)).toEqual({ count: 1 });
  });

  it('refuses an already-journaled 0024 whose column is missing', async () => {
    const { db, file } = fixture();
    db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, 1)').run(TAG);
    await expect(boot(file)).rejects.toThrow(`Applied ${TAG} migration is missing user_games.playtime_source_chosen_at`);
  });

  it('starts a fresh database with the column', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'hoard-chosen-at-fresh-'));
    directories.push(directory);
    const file = join(directory, 'hoard.db');
    await boot(file);
    await boot(file);
    const db = new Database(file);
    connections.push(db);
    expect(column(db)).toEqual({ type: 'TEXT', notnull: 0, dflt_value: null });
    expect(journalCount(db)).toEqual({ count: 1 });
  });
});
