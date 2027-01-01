import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as schema from './schema';
import type { Database as HoardDatabase, ensureSchema as EnsureSchema } from './index';
import type { SteamClient } from '../steam/client';

const ROOT = process.cwd();
const START = join(ROOT, 'scripts/start.mjs');
const TAG = '0020_release_status';
const journal = JSON.parse(readFileSync(join(ROOT, 'drizzle/meta/_journal.json'), 'utf8')) as {
  entries: { tag: string }[];
};
const directories: string[] = [];
const connections: Database.Database[] = [];
let testDb: HoardDatabase;

vi.mock('./index', () => ({ getDb: () => testDb }));
vi.mock('../steam/client', () => ({
  getSteamClient: vi.fn(),
  getAndResetSteamApiCalls: () => 0,
}));
vi.mock('../notifications/dispatch', () => ({ emitNotification: vi.fn() }));
vi.mock('../sync/net-new-prices', () => ({ fetchNetNewPrices: vi.fn() }));

import { getSteamClient } from '../steam/client';
import { syncLibrary } from '../sync/library';
import { syncWishlist } from '../sync/wishlist';
import { getEnrichedGameById, getGamesForReleaseCheck } from './queries';

function fixture(): string {
  const directory = mkdtempSync(join(tmpdir(), 'hoard-release-'));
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

function previousDatabase(file: string): Database.Database {
  const db = open(file);
  db.exec('CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC)');
  // Build the previous version from shipped SQL, never from the test schema or db:push.
  for (const entry of journal.entries) {
    if (entry.tag === TAG) break;
    const sql = readFileSync(join(ROOT, 'drizzle', `${entry.tag}.sql`), 'utf8');
    for (const statement of sql.split('--> statement-breakpoint')) db.exec(statement);
    db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, 1)').run(entry.tag);
  }
  return db;
}

function stampCount(db: Database.Database): number {
  const row = db.prepare<unknown[], { count: number }>('SELECT count(*) AS count FROM __drizzle_migrations WHERE hash = ?').get(TAG)!;
  return row.count;
}

function releaseColumn(db: Database.Database): unknown {
  return db.prepare("SELECT * FROM pragma_table_xinfo('games') WHERE name = 'is_released'").get();
}

async function runner() {
  return import(/* @vite-ignore */ pathToFileURL(START).href);
}

// A competing starter in its own process: it takes the write lock, applies the
// release-status repair and journals it, then commits only after a delay.
const COMPETING_STARTER = `
const Database = require('better-sqlite3');
const [file, tag, delay] = process.argv.slice(1);
const db = new Database(file);
db.exec('BEGIN IMMEDIATE');
db.exec('ALTER TABLE games ADD COLUMN is_released INTEGER');
db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, 1)').run(tag);
process.stdout.write('locked\\n');
setTimeout(() => { db.exec('COMMIT'); db.close(); }, Number(delay));
`;

/** Resolves once the competitor holds the write lock; `exited` settles with its exit code. */
function holdWriteLock(file: string, delayMs: number): Promise<{ exited: Promise<number | null> }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', COMPETING_STARTER, file, TAG, String(delayMs)], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const exited = new Promise<number | null>((settle) => child.on('close', settle));
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes('locked')) resolve({ exited });
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.on('error', reject);
    void exited.then((code) => reject(new Error(`competing starter exited ${code} before locking: ${output}`)));
  });
}

afterEach(() => {
  vi.useRealTimers();
  for (const db of connections.splice(0)) if (db.open) db.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

describe('journaled release status repair', () => {
  it.each(['fresh', 'previous', 'already-present'] as const)(
    '%s boot twice preserves games and supports real library and wishlist sync and release reads',
    async (shape) => {
      const file = fixture();
      let rowsBefore: Record<string, unknown>[] = [];
      if (shape !== 'fresh') {
        const before = previousDatabase(file);
        before.exec("INSERT INTO games (steam_app_id, title, description, hltb_main, review_score, release_date) VALUES (1, 'Existing unknown', 'Keep details', 12, 91, 'TBA')");
        if (shape === 'already-present') {
          before.exec('ALTER TABLE games ADD COLUMN is_released INTEGER');
          before.exec("INSERT INTO games (steam_app_id, title, is_released) VALUES (2, 'Existing upcoming', 0), (3, 'Existing released', 1)");
        }
        rowsBefore = before.prepare<unknown[], Record<string, unknown>>('SELECT * FROM games ORDER BY id').all();
        if (shape === 'previous') rowsBefore = rowsBefore.map((row) => ({ ...row, is_released: null }));
        before.close();
      }
      boot(file);
      const db = open(file);
      expect(releaseColumn(db)).toMatchObject({ type: 'INTEGER', notnull: 0, dflt_value: null, hidden: 0 });
      expect(stampCount(db)).toBe(1);
      const rows = db.prepare('SELECT * FROM games ORDER BY id').all();
      expect(rows).toEqual(rowsBefore);
      boot(file);
      expect(db.prepare('SELECT * FROM games ORDER BY id').all()).toEqual(rows);
      expect(stampCount(db)).toBe(1);

      // The real application bootstrap supplies auth tables and pre-existing runtime backfills.
      // Assert the release repair above first, so bootstrap cannot conceal migration drift.
      const { ensureSchema } = await vi.importActual<{ ensureSchema: typeof EnsureSchema }>('./index');
      ensureSchema(db);
      db.exec("INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES ('fixture-user', 'Fixture', 'fixture@example.com', 0, 1, 1)");
      testDb = drizzle(db, { schema });
      vi.mocked(getSteamClient).mockReturnValue({
        getOwnedGames: vi.fn().mockResolvedValue({ game_count: 1, games: [{ appid: 10, name: 'Owned unknown', playtime_forever: 60, rtime_last_played: 0 }] }),
        getWishlist: vi.fn().mockResolvedValue([{ appid: 20 }, { appid: 30 }]),
        getWishlistItemCount: vi.fn().mockResolvedValue(2),
        getAppDetails: vi.fn().mockImplementation(async (id: number) => ({ name: `Wishlisted ${id}`, release_date: { date: 'Dec 20, 2026', coming_soon: id === 20 } })),
        getReviewSummary: vi.fn().mockResolvedValue(null),
      } as unknown as SteamClient);
      expect((await syncLibrary(undefined, undefined, 'fixture-user')).stats).toMatchObject({ succeeded: 1, failed: 0 });
      vi.useFakeTimers();
      const wishlist = syncWishlist(undefined, undefined, 'fixture-user');
      await vi.runAllTimersAsync();
      expect((await wishlist).stats).toMatchObject({ succeeded: 2, failed: 0 });
      vi.useRealTimers();
      const imported = testDb.select().from(schema.games).all();
      const owned = imported.find((game) => game.steamAppId === 10)!;
      const upcoming = imported.find((game) => game.steamAppId === 20)!;
      const released = imported.find((game) => game.steamAppId === 30)!;
      expect(owned.isReleased).toBeNull();
      expect(getEnrichedGameById(owned.id, 'fixture-user')).toMatchObject({ isOwned: true, isReleased: undefined, playtimeMinutes: 60 });
      expect(getEnrichedGameById(upcoming.id, 'fixture-user')).toMatchObject({ isWishlisted: true, isReleased: false });
      expect(getEnrichedGameById(released.id, 'fixture-user')).toMatchObject({ isWishlisted: true, isReleased: true });
      expect(getGamesForReleaseCheck().map((game) => game.steamAppId)).toContain(20);
      expect(getGamesForReleaseCheck().map((game) => game.steamAppId)).not.toContain(10);
    },
  );

  it.each([
    ['type', 'TEXT'],
    ['nullability', 'INTEGER NOT NULL'],
    ['default', 'INTEGER DEFAULT 1'],
    ['generated', 'INTEGER GENERATED ALWAYS AS (1) VIRTUAL'],
  ])('refuses incompatible %s without stamping or changing games', async (name, definition) => {
    const file = fixture();
    const db = previousDatabase(file);
    db.exec(`ALTER TABLE games ADD COLUMN is_released ${definition}`);
    if (name === 'nullability') {
      db.exec("INSERT INTO games (steam_app_id, title, is_released) VALUES (1, 'Kept', 0)");
    } else {
      db.exec("INSERT INTO games (steam_app_id, title) VALUES (1, 'Kept')");
    }
    const rows = db.prepare('SELECT * FROM games').all();
    const columns = db.prepare('PRAGMA table_xinfo(games)').all();
    const { runMigrations } = await runner();
    await expect(runMigrations({ dbPath: file })).rejects.toThrow('Incompatible games.is_released schema');
    expect(stampCount(db)).toBe(0);
    expect(db.prepare('SELECT * FROM games').all()).toEqual(rows);
    expect(db.prepare('PRAGMA table_xinfo(games)').all()).toEqual(columns);
  });

  it('refuses a missing games table without stamping', async () => {
    const file = fixture();
    const db = previousDatabase(file);
    db.pragma('foreign_keys = OFF');
    db.exec('DROP TABLE games');
    const { runMigrations } = await runner();
    await expect(runMigrations({ dbPath: file })).rejects.toThrow('Missing games table');
    expect(stampCount(db)).toBe(0);
  });

  it('rolls back the column when journal insertion fails and safely retries twice', async () => {
    const file = fixture();
    const db = previousDatabase(file);
    db.exec("INSERT INTO games (steam_app_id, title) VALUES (1, 'Kept')");
    db.exec(`CREATE TRIGGER reject_release_stamp BEFORE INSERT ON __drizzle_migrations WHEN NEW.hash = '${TAG}' BEGIN SELECT RAISE(ABORT, 'fixture journal failure'); END`);
    const rows = db.prepare('SELECT * FROM games').all();
    const { runMigrations } = await runner();
    await expect(runMigrations({ dbPath: file })).rejects.toThrow('fixture journal failure');
    expect(releaseColumn(db)).toBeUndefined();
    expect(stampCount(db)).toBe(0);
    expect(db.prepare('SELECT * FROM games').all()).toEqual(rows);
    db.exec('DROP TRIGGER reject_release_stamp');
    boot(file);
    boot(file);
    expect(stampCount(db)).toBe(1);
    expect(db.prepare('SELECT title, is_released FROM games').all()).toEqual([{ title: 'Kept', is_released: null }]);
  });

  it('rereads the journal after a competing starter commits beyond the cached applied set', async () => {
    const file = fixture();
    const db = previousDatabase(file);
    const { runMigrations } = await runner();
    await runMigrations({ dbPath: file, afterAppliedTagsRead: () => boot(file) });
    expect(stampCount(db)).toBe(1);
    boot(file);
    expect(stampCount(db)).toBe(1);
  });

  it('refuses a stale applied marker whose column is absent', async () => {
    const file = fixture();
    const db = previousDatabase(file);
    db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, 1)').run(TAG);
    const { runMigrations } = await runner();
    await expect(runMigrations({ dbPath: file })).rejects.toThrow('Applied release-status migration is missing games.is_released');
    expect(releaseColumn(db)).toBeUndefined();
    expect(stampCount(db)).toBe(1);
  });

  it('waits for a competing starter that holds the write lock, then sees its commit instead of racing it', async () => {
    const file = fixture();
    const db = previousDatabase(file);
    db.exec("INSERT INTO games (steam_app_id, title) VALUES (1, 'Kept')");
    db.pragma('journal_mode = WAL');
    const { runMigrations } = await runner();
    let competitor: { exited: Promise<number | null> } | undefined;
    // BEGIN IMMEDIATE waits for the competitor's commit before the repair reads
    // anything, so it finds the column and the journal row and does nothing. A
    // deferred transaction would read the pre-commit snapshot, see no column,
    // and fail with SQLITE_BUSY when it tries to add one.
    await runMigrations({
      dbPath: file,
      afterAppliedTagsRead: async () => {
        competitor = await holdWriteLock(file, 1000);
      },
    });
    expect(await competitor!.exited).toBe(0);
    expect(stampCount(db)).toBe(1);
    expect(releaseColumn(db)).toMatchObject({ type: 'INTEGER', notnull: 0, dflt_value: null, hidden: 0 });
    expect(db.prepare('SELECT title, is_released FROM games').all()).toEqual([{ title: 'Kept', is_released: null }]);
  }, 20_000);
});
