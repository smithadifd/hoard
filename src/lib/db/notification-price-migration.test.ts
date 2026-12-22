import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const TAG = '0021_observed_at';
const START = pathToFileURL(join(ROOT, 'scripts/start.mjs')).href;
const directories: string[] = [];
const connections: Database.Database[] = [];
const additions = [
  ['price_snapshots', 'observed_at', 'TEXT'],
  ['price_alerts', 'notified_price', 'REAL'],
  ['user_games', 'last_auto_alert_price', 'REAL'],
] as const;

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'hoard-notification-price-'));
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
  // This legacy stamp was added by ensureSchema rather than shipped SQL.
  db.exec('ALTER TABLE user_games ADD COLUMN last_auto_alert_at TEXT');
  db.exec(`
    INSERT INTO games (id, steam_app_id, title) VALUES (1, 999, 'Legacy rows');
    INSERT INTO user_games (game_id, last_auto_alert_at) VALUES (1, '2026-12-20T02:00:00.000Z');
    INSERT INTO price_alerts (game_id, last_notified_at) VALUES (1, '2026-12-20T02:00:00.000Z');
    INSERT INTO price_snapshots (game_id, store, price_current, price_regular, snapshot_date, created_at)
      VALUES (1, 'steam', 5, 20, '2026-12-20', '2026-12-20 01:00:00');
  `);
  return { db, file };
}

async function boot(file: string) {
  // Exercise the native Node startup boundary, not a Vite-transformed runner.
  const { runMigrations } = await import(/* @vite-ignore */ START);
  await runMigrations({ dbPath: file });
}

afterEach(() => {
  for (const db of connections.splice(0)) db.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

describe('notification-price migration', () => {
  it.each([0, 1, 2, 3, 4, 5, 6, 7])('adds only missing columns for pre-existing column mask %i', async (mask) => {
    const { db, file } = fixture();
    additions.forEach(([table, column, type], index) => {
      if (mask & (1 << index)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    });
    await boot(file);
    await boot(file);
    for (const [table, column] of additions) {
      expect(db.prepare(`SELECT ${column} AS value FROM ${table}`).get()).toEqual({ value: null });
    }
    expect(db.prepare('SELECT last_notified_at FROM price_alerts').get()).toEqual({ last_notified_at: '2026-12-20T02:00:00.000Z' });
    expect(db.prepare('SELECT last_auto_alert_at FROM user_games').get()).toEqual({ last_auto_alert_at: '2026-12-20T02:00:00.000Z' });
    expect(db.prepare('SELECT created_at FROM price_snapshots').get()).toEqual({ created_at: '2026-12-20 01:00:00' });
    expect(db.prepare('SELECT count(*) AS count FROM __drizzle_migrations WHERE hash = ?').get(TAG)).toEqual({ count: 1 });
  });

  it.each(additions.slice(1))('rejects incompatible %s.%s metadata atomically', async (table, column) => {
    const { db, file } = fixture();
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
    await expect(boot(file)).rejects.toThrow(`Incompatible ${table}.${column} schema`);
    expect(db.prepare('SELECT count(*) AS count FROM __drizzle_migrations WHERE hash = ?').get(TAG)).toEqual({ count: 0 });
    expect(db.prepare("SELECT name FROM pragma_table_xinfo('price_snapshots') WHERE name = 'observed_at'").all()).toEqual([]);
  });
});
