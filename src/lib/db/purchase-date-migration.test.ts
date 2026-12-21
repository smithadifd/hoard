import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Runs the shipped migration file through the production boot runner
// (scripts/start.mjs --migrate-only) against fixture databases, so the
// predicate under test is the one in drizzle/0021_purchase_date.sql, not a copy.
const ROOT = process.cwd();
const START = join(ROOT, 'scripts/start.mjs');
const TAG = '0021_purchase_date';
const journal = JSON.parse(readFileSync(join(ROOT, 'drizzle/meta/_journal.json'), 'utf8')) as {
  entries: { tag: string }[];
};
const directories: string[] = [];
const connections: Database.Database[] = [];

afterEach(() => {
  for (const db of connections.splice(0)) db.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture(): string {
  const directory = mkdtempSync(join(tmpdir(), 'hoard-purchase-date-'));
  directories.push(directory);
  return join(directory, 'hoard.db');
}

function open(file: string): Database.Database {
  const db = new Database(file);
  connections.push(db);
  return db;
}

function boot(file: string): void {
  const result = spawnSync(process.execPath, [START, '--migrate-only'], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: file, DEMO_MODE: 'false' },
    encoding: 'utf8',
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
}

/** The database as the previous release left it, built from shipped SQL only. */
function previousDatabase(file: string): Database.Database {
  const db = open(file);
  db.exec('CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC)');
  for (const entry of journal.entries) {
    if (entry.tag === TAG) break;
    const sql = readFileSync(join(ROOT, 'drizzle', `${entry.tag}.sql`), 'utf8');
    for (const statement of sql.split('--> statement-breakpoint')) db.exec(statement);
    db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, 1)').run(entry.tag);
  }
  return db;
}

const CASES: { label: string; stored: string | null; expected: string | null }[] = [
  { label: 'bare date', stored: '2015-03-02', expected: '2015-03-02' },
  { label: 'another bare date', stored: '2026-05-29', expected: '2026-05-29' },
  { label: 'full timestamp', stored: '2026-11-04T12:00:00.000Z', expected: null },
  { label: 'null', stored: null, expected: null },
  { label: 'empty string', stored: '', expected: null },
  { label: '10 characters with slashes', stored: '2015/03/02', expected: null },
  { label: '10 letters', stored: 'abcdefghij', expected: null },
  { label: '10 characters in date shape but not digits', stored: 'abcd-ef-gh', expected: null },
  { label: 'date with a trailing letter in place of a digit', stored: '2015-03-0x', expected: null },
  { label: 'bare date with a leading space', stored: ' 2015-03-02', expected: null },
  { label: 'date and time without zone', stored: '2015-03-02 10:00:00', expected: null },
];

describe('migration 0021_purchase_date', () => {
  it('copies price_paid_at into purchased_at only for a bare YYYY-MM-DD date', () => {
    const file = fixture();
    const db = previousDatabase(file);
    const insertGame = db.prepare('INSERT INTO games (steam_app_id, title) VALUES (?, ?)');
    const insertUserGame = db.prepare(
      "INSERT INTO user_games (user_id, game_id, is_owned, price_paid, price_paid_at) VALUES ('default', ?, 1, 9.99, ?)",
    );
    const ids = CASES.map((c, i) => {
      const gameId = Number(insertGame.run(1000 + i, c.label).lastInsertRowid);
      insertUserGame.run(gameId, c.stored);
      return gameId;
    });
    db.close();
    connections.pop();

    boot(file);

    const after = open(file);
    const read = after.prepare<[number], { purchased_at: string | null; purchased_at_suggested: string | null; price_paid_at: string | null }>(
      'SELECT purchased_at, purchased_at_suggested, price_paid_at FROM user_games WHERE game_id = ?',
    );
    CASES.forEach((c, i) => {
      const r = read.get(ids[i])!;
      expect(r.purchased_at, c.label).toBe(c.expected);
      // The rule never touches the suggestion column or the price-recorded time.
      expect(r.purchased_at_suggested, c.label).toBeNull();
      expect(r.price_paid_at, c.label).toBe(c.stored);
    });
    const stamped = after
      .prepare<[string], { n: number }>('SELECT count(*) AS n FROM __drizzle_migrations WHERE hash = ?')
      .get(TAG)!;
    expect(stamped.n).toBe(1);
  });

  it('is applied once: a second boot changes nothing', () => {
    const file = fixture();
    const db = previousDatabase(file);
    const gameId = Number(db.prepare("INSERT INTO games (steam_app_id, title) VALUES (1, 'G')").run().lastInsertRowid);
    db.prepare("INSERT INTO user_games (user_id, game_id, price_paid_at) VALUES ('default', ?, '2015-03-02')").run(gameId);
    db.close();
    connections.pop();

    boot(file);
    const mid = open(file);
    // The user later clears the date; a reboot must not re-copy it.
    mid.prepare('UPDATE user_games SET purchased_at = NULL WHERE game_id = ?').run(gameId);
    mid.close();
    connections.pop();

    boot(file);
    const after = open(file);
    const r = after.prepare<[number], { purchased_at: string | null }>('SELECT purchased_at FROM user_games WHERE game_id = ?').get(gameId)!;
    expect(r.purchased_at).toBeNull();
  });

  it('applies once when a competing starter commits after the applied set was read', async () => {
    const file = fixture();
    const db = previousDatabase(file);
    const gameId = Number(db.prepare("INSERT INTO games (steam_app_id, title) VALUES (1, 'G')").run().lastInsertRowid);
    db.prepare("INSERT INTO user_games (user_id, game_id, price_paid_at) VALUES ('default', ?, '2015-03-02')").run(gameId);
    db.close();
    connections.pop();

    const { runMigrations } = await import(/* @vite-ignore */ pathToFileURL(START).href);
    await runMigrations({ dbPath: file, afterAppliedTagsRead: () => boot(file) });

    const after = open(file);
    const stamped = after
      .prepare<[string], { n: number }>('SELECT count(*) AS n FROM __drizzle_migrations WHERE hash = ?')
      .get(TAG)!;
    expect(stamped.n).toBe(1);
    const r = after.prepare<[number], { purchased_at: string | null }>('SELECT purchased_at FROM user_games WHERE game_id = ?').get(gameId)!;
    expect(r.purchased_at).toBe('2015-03-02');
  });

  it('applies to a fresh database', () => {
    const file = fixture();
    boot(file);
    const db = open(file);
    const columns = db
      .prepare<[], { name: string; type: string; notnull: number }>("SELECT name, type, \"notnull\" FROM pragma_table_info('user_games')")
      .all()
      .filter((c) => c.name === 'purchased_at' || c.name === 'purchased_at_suggested')
      .map((c) => ({ ...c, type: c.type.toUpperCase() }));
    expect(columns).toEqual([
      { name: 'purchased_at', type: 'TEXT', notnull: 0 },
      { name: 'purchased_at_suggested', type: 'TEXT', notnull: 0 },
    ]);
  });
});
