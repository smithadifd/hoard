/**
 * A confirmed switch to the Automatic basis takes the write lock before it
 * reads what the user confirmed, so no other connection can change those rows
 * between the check and the write.
 *
 * This needs two connections on one file; the in-memory database of the other
 * tests cannot be shared.
 */

import { afterEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { USER_A, membership, seedOlderGame } from './basis-switch-fixtures';
import type { ensureSchema as EnsureSchema } from './index';
import * as schema from './schema';
import type { TestDb } from './test-helpers';

let db: TestDb;
vi.mock('./index', () => ({ getDb: () => db }));

import { getAutomaticBasisPreview, switchToAutomaticBasis } from './queries';

const START = pathToFileURL(join(process.cwd(), 'scripts/start.mjs')).href;
const directories: string[] = [];
const connections: Database.Database[] = [];

afterEach(() => {
  for (const connection of connections.splice(0)) connection.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

/**
 * A new database file, prepared as at startup: the shipped migrations, then the
 * app's own schema step. That step adds the columns that no migration creates,
 * such as games.hltb_manual.
 */
async function migratedFile(): Promise<string> {
  const directory = mkdtempSync(join(tmpdir(), 'hoard-basis-lock-'));
  directories.push(directory);
  const file = join(directory, 'hoard.db');
  // Exercise the native Node startup boundary, not a Vite-transformed runner.
  const { runMigrations } = await import(/* @vite-ignore */ START);
  await runMigrations({ dbPath: file });
  // Called on a connection of our own: getDb() would open and cache one.
  const { ensureSchema } = await vi.importActual<{ ensureSchema: typeof EnsureSchema }>('./index');
  const setup = open(file);
  ensureSchema(setup);
  setup.close();
  return file;
}

function open(file: string): Database.Database {
  const connection = new Database(file);
  connections.push(connection);
  // Without WAL a plain read also blocks another connection's commit, and the
  // test would pass without the write lock.
  expect(connection.pragma('journal_mode = WAL', { simple: true })).toBe('wal');
  connection.pragma('busy_timeout = 0');
  connection.pragma('foreign_keys = true');
  return connection;
}

/**
 * Returns a function that arms a callback for the next query that returns rows,
 * whatever its SQL. The callback runs once, after the rows are read and before
 * the caller gets them.
 */
function hookNextRead(connection: Database.Database): (callback: () => void) => void {
  let armed: (() => void) | null = null;
  const fire = () => {
    const callback = armed;
    armed = null;
    callback?.();
  };
  const prepare = connection.prepare.bind(connection) as (source: string) => Database.Statement;
  connection.prepare = ((source: string) => {
    const statement = prepare(source);
    if (!statement.reader) return statement;
    const all = statement.all.bind(statement);
    const get = statement.get.bind(statement);
    statement.all = (...params: unknown[]) => {
      const rows = all(...params);
      fire();
      return rows;
    };
    statement.get = (...params: unknown[]) => {
      const row = get(...params);
      fire();
      return row;
    };
    return statement;
  }) as typeof connection.prepare;
  return (callback) => {
    armed = callback;
  };
}

/** The result, or the SQLite error code when SQLite refuses. */
function attempt<T>(run: () => T): T | string {
  try {
    return run();
  } catch (error) {
    if (error instanceof Database.SqliteError) return error.code;
    throw error;
  }
}

it('holds the write lock from its first read, so another connection cannot change a confirmed row', async () => {
  const file = await migratedFile();
  const first = open(file);
  const onNextRead = hookNextRead(first);
  db = drizzle(first, { schema });
  const gameId = seedOlderGame(db);

  const second = open(file);
  const update = second.prepare('UPDATE user_games SET personal_interest = ? WHERE user_id = ? AND game_id = ?');
  const writeInterest = (interest: number) => attempt(() => update.run(interest, USER_A, gameId).changes);

  // Control: the same write goes through before the switch starts.
  expect(writeInterest(4)).toBe(1);

  const { token } = getAutomaticBasisPreview(USER_A).rows.find((row) => row.gameId === gameId)!;
  // Collected here and checked below: the first read is the scoring settings,
  // whose error handling would swallow a failed assertion.
  const duringFirstRead: Array<number | string> = [];
  onNextRead(() => duringFirstRead.push(writeInterest(1)));
  const switched = attempt(() => switchToAutomaticBasis([{ gameId, token }], USER_A));

  // An empty list means that the write was never tried.
  expect(duringFirstRead).toEqual(['SQLITE_BUSY']);
  expect(switched).toEqual({ ok: true, applied: [gameId], alreadyApplied: [] });
  expect(membership(db, gameId)).toMatchObject({ playtimeSource: 'auto', personalInterest: 4 });

  // Control: and again after the switch ends.
  expect(writeInterest(5)).toBe(1);
  expect(membership(db, gameId)).toMatchObject({ playtimeSource: 'auto', personalInterest: 5 });
});
