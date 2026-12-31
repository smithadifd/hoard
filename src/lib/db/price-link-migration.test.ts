import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureSchema } from './index';

const ROOT = process.cwd();
const TAG = '0025_price_link';
const scratch: string[] = [];
const connections: Database.Database[] = [];
const journal = JSON.parse(readFileSync(join(ROOT, 'drizzle/meta/_journal.json'), 'utf8')) as {
  entries: { tag: string }[];
};
const earlierEntries = journal.entries.slice(0, journal.entries.findIndex(({ tag }) => tag === TAG));

/** The statements the version before this column sends, copied from its own log. */
const PREVIOUS = {
  live: `insert into "price_snapshots" ("id", "game_id", "store", "price_current", "price_regular", "discount_percent", "currency", "url", "is_historical_low", "historical_low_price", "deal_score", "snapshot_date", "created_at", "observed_at") values (null, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (datetime('now')), ?) on conflict ("price_snapshots"."game_id", "price_snapshots"."store", "price_snapshots"."snapshot_date") do update set "price_current" = ?, "price_regular" = ?, "discount_percent" = ?, "currency" = ?, "url" = ?, "is_historical_low" = ?, "historical_low_price" = ?, "deal_score" = ?, "observed_at" = ?`,
  history: `insert into "price_snapshots" ("id", "game_id", "store", "price_current", "price_regular", "discount_percent", "currency", "url", "is_historical_low", "historical_low_price", "deal_score", "snapshot_date", "created_at", "observed_at") values (null, ?, ?, ?, ?, ?, ?, null, ?, null, null, ?, (datetime('now')), null) on conflict ("price_snapshots"."game_id", "price_snapshots"."store", "price_snapshots"."snapshot_date") do nothing`,
  relink: `update "games" set "itad_game_id" = ?, "price_history_backfilled_at" = CASE WHEN "games"."itad_game_id" <> ? THEN NULL ELSE "games"."price_history_backfilled_at" END, "price_history_miss_count" = CASE WHEN "games"."itad_game_id" <> ? THEN 0 ELSE "games"."price_history_miss_count" END, "updated_at" = ? where "games"."steam_app_id" = ?`,
};

function previousLive(db: Database.Database, gameId: number, day: string, price: number) {
  const seen = `${day}T10:00:00.000Z`;
  return db.prepare(PREVIOUS.live).run(
    gameId, 'Steam', price, 20, 0, 'USD', null, 0, null, null, day, seen,
    price, 20, 0, 'USD', null, 0, null, null, seen,
  );
}
const previousHistory = (db: Database.Database, gameId: number, day: string, price: number) =>
  db.prepare(PREVIOUS.history).run(gameId, 'Steam', price, 20, 0, 'USD', 0, day);
const previousRelink = (db: Database.Database, steamAppId: number, link: string) =>
  db.prepare(PREVIOUS.relink).run(link, link, link, '2026-01-02T00:00:00.000Z', steamAppId);

/**
 * Lists the games whose link changed while the previous version ran, compared with the copy
 * made just before it was started (`old`). Meant to be run by hand, read-only, after such a return.
 */
const CHANGED_LINKS = `
  SELECT g.id, g.title, o.itad_game_id AS link_before, g.itad_game_id AS link_now,
         (SELECT COUNT(*) FROM main.price_snapshots ps
          WHERE ps.game_id = g.id AND ps.fetched_itad_id IS NULL) AS unmarked_rows,
         (SELECT COUNT(*) FROM main.price_snapshots ps
          WHERE ps.game_id = g.id AND ps.fetched_itad_id IS NOT NULL
            AND ps.observed_at >= :from AND ps.observed_at < :to) AS marks_in_doubt
  FROM main.games g
  JOIN old.games o ON o.id = g.id
  WHERE o.itad_game_id <> g.itad_game_id
  ORDER BY unmarked_rows DESC`;

function scratchDir() {
  const directory = mkdtempSync(join(tmpdir(), 'hoard-price-link-'));
  scratch.push(directory);
  return directory;
}

function open(file: string) {
  const db = new Database(file);
  connections.push(db);
  return db;
}

/** A filled database as the previous version leaves it: three games, prices, and a trigger. */
function filledDatabase() {
  const file = join(scratchDir(), 'hoard.db');
  const db = open(file);
  db.exec('CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC)');
  for (const { tag } of earlierEntries) {
    db.exec(readFileSync(join(ROOT, 'drizzle', `${tag}.sql`), 'utf8'));
    db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, 1)').run(tag);
  }
  db.exec(`
    INSERT INTO games (id, steam_app_id, title, itad_game_id) VALUES
      (1, 1001, 'Made-up One', 'link-one'), (2, 1002, 'Made-up Two', 'link-two'), (3, 1003, 'Made-up Three', NULL);
    CREATE TRIGGER keep_store BEFORE UPDATE OF store ON price_snapshots BEGIN SELECT RAISE(ABORT, 'store is fixed'); END;
  `);
  const insert = db.prepare(`INSERT INTO price_snapshots
    (game_id, store, price_current, price_regular, discount_percent, currency, url, is_historical_low,
     historical_low_price, deal_score, snapshot_date, created_at, observed_at)
    VALUES (?, ?, ?, 20, ?, 'USD', ?, ?, ?, ?, ?, ?, ?)`);
  db.transaction(() => {
    for (let n = 0; n < 900; n++) {
      const day = new Date(Date.UTC(2023, 0, 1 + Math.floor(n / 6))).toISOString().slice(0, 10);
      insert.run(
        1 + (n % 3), n % 6 < 3 ? 'Steam' : 'Other Store', 1 + (n % 19), n % 90, n % 4 ? `https://example.test/${n}` : null,
        n % 2, n % 5 ? n % 19 : null, n % 7 ? n % 100 : null, day, `${day} 01:00:00`, n % 3 ? `${day}T01:00:00.000Z` : null,
      );
    }
  })();
  return { db, file };
}

async function boot(file: string, root = ROOT) {
  // Exercise the native Node startup boundary, not a Vite-transformed runner.
  const { runMigrations } = await import(/* @vite-ignore */ pathToFileURL(join(root, 'scripts/start.mjs')).href);
  await runMigrations({ dbPath: file });
}

/** The start script beside a migration set that ends before this column. */
function previousInstall() {
  const root = scratchDir();
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'drizzle/meta'), { recursive: true });
  for (const name of ['start.mjs', 'account-issuer-migration.mjs', 'test-mode-policy.mjs']) {
    copyFileSync(join(ROOT, 'scripts', name), join(root, 'scripts', name));
  }
  for (const { tag } of earlierEntries) {
    copyFileSync(join(ROOT, 'drizzle', `${tag}.sql`), join(root, 'drizzle', `${tag}.sql`));
  }
  writeFileSync(join(root, 'drizzle/meta/_journal.json'), JSON.stringify({ ...journal, entries: earlierEntries }));
  const sqlite = dirname(createRequire(join(ROOT, 'package.json')).resolve('better-sqlite3/package.json'));
  symlinkSync(dirname(sqlite), join(root, 'node_modules'), 'dir');
  return root;
}

const journalCount = (db: Database.Database) =>
  db.prepare('SELECT count(*) FROM __drizzle_migrations WHERE hash = ?').pluck().get(TAG);
const column = (db: Database.Database) =>
  db.prepare(`SELECT type, "notnull", dflt_value FROM pragma_table_xinfo('price_snapshots') WHERE name = 'fetched_itad_id'`).get();
const EXPECTED_COLUMN = { type: 'TEXT', notnull: 0, dflt_value: null };
const columnNames = (db: Database.Database) =>
  db.prepare(`SELECT name FROM pragma_table_xinfo('price_snapshots')`).pluck().all() as string[];
const rows = (db: Database.Database, columns: string[]) =>
  db.prepare(`SELECT rowid AS row_id, ${columns.join(', ')} FROM price_snapshots ORDER BY rowid`).all();
const priceOn = (db: Database.Database, gameId: number, day: string) =>
  db.prepare("SELECT price_current AS price, fetched_itad_id AS link FROM price_snapshots WHERE game_id = ? AND store = 'Steam' AND snapshot_date = ?")
    .get(gameId, day);

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of connections.splice(0)) db.close();
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true });
});

describe('0025 price link migration', () => {
  it.each([
    ['without the column', false],
    ['with a column a development start already added', true],
  ])('starts a filled database %s, and is journaled once', async (_case, present) => {
    const { db, file } = filledDatabase();
    if (present) db.exec('ALTER TABLE price_snapshots ADD COLUMN fetched_itad_id TEXT');

    await boot(file);
    await boot(file);

    expect(column(db)).toEqual(EXPECTED_COLUMN);
    expect(journalCount(db)).toBe(1);
  });

  it('refuses a journaled migration whose column is missing', async () => {
    const { db, file } = filledDatabase();
    db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, 1)').run(TAG);

    await expect(boot(file)).rejects.toThrow(`Applied ${TAG} migration is missing price_snapshots.fetched_itad_id`);
  });

  it('starts a new database with the column', async () => {
    const file = join(scratchDir(), 'hoard.db');
    await boot(file);

    const db = open(file);
    expect(column(db)).toEqual(EXPECTED_COLUMN);
    expect(journalCount(db)).toBe(1);
  });

  it('only adds one column: rows, table pages, indexes and triggers stay as they were', async () => {
    const { db, file } = filledDatabase();
    const names = columnNames(db);
    const before = rows(db, names);
    const pages = () => db.prepare('SELECT type, name, rootpage FROM sqlite_master WHERE name <> ? ORDER BY type, name')
      .all('__drizzle_migrations');
    const definitions = () =>
      db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('index', 'trigger') ORDER BY type, name").all();
    const pagesBefore = pages();
    const definitionsBefore = definitions();
    expect(before).toHaveLength(900);

    await boot(file);

    expect(columnNames(db)).toEqual([...names, 'fetched_itad_id']);
    expect(rows(db, names)).toEqual(before);
    expect(pages()).toEqual(pagesBefore);
    expect(definitions()).toEqual(definitionsBefore);
  });

  it('leaves the old rows without a link', async () => {
    const { db, file } = filledDatabase();

    await boot(file);

    expect(db.prepare('SELECT count(*) AS total, count(fetched_itad_id) AS linked FROM price_snapshots').get())
      .toEqual({ total: 900, linked: 0 });
  });

  it('is also made by a development start, on a new and on an older database', () => {
    const fresh = open(':memory:');
    ensureSchema(fresh);
    expect(column(fresh)).toEqual(EXPECTED_COLUMN);

    const { db: older } = filledDatabase();
    expect(column(older)).toBeUndefined();
    ensureSchema(older);
    expect(column(older)).toEqual(EXPECTED_COLUMN);
  });
});

describe('going back to the previous version', () => {
  it('its two insert statements work on the new table, with and without a stored price', async () => {
    const { db, file } = filledDatabase();
    await boot(file);

    expect(previousLive(db, 1, '2026-01-01', 7).changes).toBe(1);
    expect(previousLive(db, 1, '2026-01-01', 8).changes).toBe(1);
    expect(priceOn(db, 1, '2026-01-01')).toEqual({ price: 8, link: null });

    expect(previousHistory(db, 1, '2026-01-02', 9).changes).toBe(1);
    expect(previousHistory(db, 1, '2026-01-02', 10).changes).toBe(0);
    expect(priceOn(db, 1, '2026-01-02')).toEqual({ price: 9, link: null });
  });

  // Why the unique index stays on game, store and day: with the link in it, SQLite
  // takes two rows without a link for different ones.
  it('a unique index with the link in it would accept two prices without a link', () => {
    const db = open(':memory:');
    db.exec(`
      CREATE TABLE scratch (game_id INTEGER, store TEXT, snapshot_date TEXT, fetched_itad_id TEXT);
      CREATE UNIQUE INDEX scratch_idx ON scratch (game_id, store, snapshot_date, fetched_itad_id);
    `);
    const insert = db.prepare("INSERT INTO scratch VALUES (1, 'Steam', '2026-01-01', NULL)");

    insert.run();
    expect(() => insert.run()).not.toThrow();

    expect(db.prepare('SELECT count(*) FROM scratch').pluck().get()).toBe(2);
  });

  it('works and back again, and the list names exactly the game whose link changed', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { db, file } = filledDatabase();
    await boot(file);
    db.exec(`
      INSERT INTO price_snapshots (game_id, store, price_current, price_regular, snapshot_date, observed_at, fetched_itad_id)
      VALUES (1, 'Steam', 5, 20, '2026-01-01', '2026-01-01T01:00:00.000Z', 'link-one')
    `);
    const copy = join(scratchDir(), 'pre-rollback.db');
    db.prepare('VACUUM INTO ?').run(copy);

    await boot(file, previousInstall());
    previousRelink(db, 1001, 'link-one-b');
    previousRelink(db, 1002, 'link-two');
    previousRelink(db, 1003, 'link-three');
    previousLive(db, 1, '2026-01-01', 6); // overwrites the marked row and leaves its mark
    previousLive(db, 2, '2026-01-01', 7);
    previousHistory(db, 1, '2026-01-02', 8);

    await boot(file);

    expect(journalCount(db)).toBe(1);
    expect(db.prepare('SELECT count(*) FROM price_snapshots').pluck().get()).toBe(903);
    expect(priceOn(db, 1, '2026-01-01')).toEqual({ price: 6, link: 'link-one' });
    db.prepare('ATTACH ? AS old').run(copy);
    expect(db.prepare(CHANGED_LINKS).all({ from: '2026-01-01T09:00:00.000Z', to: '2026-01-02T00:00:00.000Z' })).toEqual([
      { id: 1, title: 'Made-up One', link_before: 'link-one', link_now: 'link-one-b', unmarked_rows: 301, marks_in_doubt: 1 },
    ]);
  });
});
