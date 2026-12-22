import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const OBSERVED_TAG = '0022_observed_at';
const TAG = '0023_notification_prices';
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
    if (tag === OBSERVED_TAG) break;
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
    for (const tag of [OBSERVED_TAG, TAG]) {
      expect(db.prepare('SELECT count(*) AS count FROM __drizzle_migrations WHERE hash = ?').get(tag)).toEqual({ count: 1 });
    }
  });

  it.each(['0021_observed_at', OBSERVED_TAG])('upgrades an observed-only database journaled as %s', async (observedTag) => {
    const { db, file } = fixture();
    db.exec(readFileSync(join(ROOT, 'drizzle', `${OBSERVED_TAG}.sql`), 'utf8'));
    db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, 1)').run(observedTag);
    db.exec("UPDATE price_snapshots SET observed_at = '2026-12-20T01:00:00.000Z'");

    await boot(file);
    await boot(file);

    expect(db.prepare('SELECT notified_price, last_notified_at FROM price_alerts').get())
      .toEqual({ notified_price: null, last_notified_at: '2026-12-20T02:00:00.000Z' });
    expect(db.prepare('SELECT last_auto_alert_price, last_auto_alert_at FROM user_games').get())
      .toEqual({ last_auto_alert_price: null, last_auto_alert_at: '2026-12-20T02:00:00.000Z' });
    expect(db.prepare('SELECT observed_at, created_at FROM price_snapshots').get())
      .toEqual({ observed_at: '2026-12-20T01:00:00.000Z', created_at: '2026-12-20 01:00:00' });
    for (const tag of [observedTag, OBSERVED_TAG, TAG]) {
      expect(db.prepare('SELECT count(*) AS count FROM __drizzle_migrations WHERE hash = ?').get(tag)).toEqual({ count: 1 });
    }
  });

  it('starts a fresh database with purchase, observation and notification columns', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'hoard-fresh-prices-'));
    directories.push(directory);
    const file = join(directory, 'hoard.db');
    await boot(file);
    await boot(file);
    const db = new Database(file);
    connections.push(db);
    for (const [table, column, type] of [
      ...additions,
      ['user_games', 'purchased_at', 'TEXT'],
      ['user_games', 'purchased_at_suggested', 'TEXT'],
    ]) {
      expect(db.prepare(`SELECT type, "notnull", dflt_value FROM pragma_table_xinfo('${table}') WHERE name = ?`).get(column))
        .toEqual({ type, notnull: 0, dflt_value: null });
    }
    for (const tag of ['0021_purchase_date', OBSERVED_TAG, TAG]) {
      expect(db.prepare('SELECT count(*) AS count FROM __drizzle_migrations WHERE hash = ?').get(tag)).toEqual({ count: 1 });
    }
  });

  it.each(additions.slice(1))('rejects incompatible %s.%s metadata atomically', async (table, column) => {
    const { db, file } = fixture();
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
    await expect(boot(file)).rejects.toThrow(`Incompatible ${table}.${column} schema`);
    expect(db.prepare('SELECT count(*) AS count FROM __drizzle_migrations WHERE hash = ?').get(TAG)).toEqual({ count: 0 });
    // 0022 committed independently; 0023 must roll back both price additions and its marker.
    expect(db.prepare('SELECT count(*) AS count FROM __drizzle_migrations WHERE hash = ?').get(OBSERVED_TAG)).toEqual({ count: 1 });
    const otherTable = table === 'price_alerts' ? 'user_games' : 'price_alerts';
    const otherColumn = table === 'price_alerts' ? 'last_auto_alert_price' : 'notified_price';
    expect(db.prepare(`SELECT name FROM pragma_table_xinfo('${otherTable}') WHERE name = ?`).all(otherColumn)).toEqual([]);
  });
});
