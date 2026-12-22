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
