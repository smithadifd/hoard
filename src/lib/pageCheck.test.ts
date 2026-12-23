import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SRC = join(process.cwd(), 'src');

let directory: string;
let file: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'hoard-page-check-'));
  file = join(directory, 'hoard.db');
  // A database in rollback-journal mode with two tables: the app's own way in
  // would switch it to WAL and create the rest.
  const db = new Database(file);
  db.exec(`
    CREATE TABLE user (id TEXT PRIMARY KEY);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, description TEXT, updated_at TEXT);
    INSERT INTO user VALUES ('user-1');
  `);
  db.close();
  // The connection is a module-level singleton, so every test loads its own.
  vi.resetModules();
});

// Never reach for getDb() here: with no connection open it would create the
// default database.
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

type Reads = NonNullable<Parameters<typeof import('./pageCheck').runPageCheck>[3]>;

async function check(reads: Reads, databaseUrl = file) {
  const { runPageCheck } = await import('./pageCheck');
  const report: string[] = [];
  const passed = runPageCheck(databaseUrl, (line) => report.push(line), String(process.ppid), reads);
  return { passed, report };
}

describe('openDbReadOnly', () => {
  it('refuses a write and leaves the file as it was', async () => {
    const before = readFileSync(file);
    const { openDbReadOnly } = await import('@/lib/db');
    const { setSetting } = await import('@/lib/db/queries');
    const { $client } = openDbReadOnly(file);
    expect(() => setSetting('key', 'value')).toThrow(expect.objectContaining({ code: 'SQLITE_READONLY' }));
    expect($client.pragma('journal_mode', { simple: true })).toBe('delete');
    expect($client.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").pluck().all())
      .toEqual(['settings', 'user']);
    $client.close();
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it('refuses a missing database and does not create it', async () => {
    const { openDbReadOnly } = await import('@/lib/db');
    const missing = join(directory, 'missing.db');
    expect(() => openDbReadOnly(missing)).toThrow(expect.objectContaining({ code: 'SQLITE_CANTOPEN' }));
    expect(existsSync(missing)).toBe(false);
  });

  it('refuses when a connection is already open', async () => {
    const { openDbReadOnly } = await import('@/lib/db');
    openDbReadOnly(file);
    expect(() => openDbReadOnly(file)).toThrow('before the database is opened');
  });

  it('is reachable only from the page check, which nothing in the app imports', () => {
    const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
      .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name));
    const naming = (pattern: RegExp) =>
      sources.filter((name) => pattern.test(readFileSync(join(SRC, name), 'utf8'))).sort();
    expect(naming(/\bopenDbReadOnly\b/)).toEqual(['lib/db/index.ts', 'lib/pageCheck.ts']);
    // Any form: `from '…'`, `import '…'`, `import('…')` and `require('…')`.
    expect(naming(/\b(from|import|require)\s*\(?\s*['"][^'"]*\/pageCheck['"]/)).toEqual([]);
  });
});

describe('runPageCheck', () => {
  it('passes the account to every read and reports a time for each', async () => {
    const seen: string[] = [];
    const { passed, report } = await check([
      ['page.one', (userId) => seen.push(userId)],
      ['page.two', (userId) => seen.push(userId)],
    ]);
    expect(passed).toBe(true);
    expect(seen).toEqual(['user-1', 'user-1']);
    expect(report.map((line) => line.replace(/ \d+\.\d$/, ' <ms>'))).toEqual([
      'start database', 'done database <ms>',
      'start account', 'done account <ms>',
      'start page.one', 'done page.one <ms>',
      'start page.two', 'done page.two <ms>',
      'end',
    ]);
  });

  it('fails on a read that throws, and says only its class', async () => {
    const { passed, report } = await check([
      ['page.broken', () => { throw new TypeError('Zanzibar Quest costs 13.37'); }],
      ['page.fine', () => 1],
    ]);
    expect(passed).toBe(false);
    expect(report).toContain('fail page.broken TypeError');
    expect(report.join('\n')).not.toMatch(/Zanzibar|13\.37/);
    expect(report).toContain('start page.fine');
    expect(report).not.toContain('end');
  });

  it('reports the code of a wrapped database error', async () => {
    const { report } = await check([['page.wrapped', () => {
      const cause = Object.assign(new Error('no such table: secret'), { code: 'SQLITE_ERROR' });
      throw new Error('Failed query: secret', { cause });
    }]]);
    expect(report).toContain('fail page.wrapped SQLITE_ERROR');
  });

  it('fails on a read that writes', async () => {
    const { setSetting } = await import('@/lib/db/queries');
    const { passed, report } = await check([['page.writes', () => setSetting('key', 'value')]]);
    expect(passed).toBe(false);
    expect(report).toContain('fail page.writes SQLITE_READONLY');
  });

  it('fails on a read that hides its refused write, and on that read only', async () => {
    const { getSetting, setSetting } = await import('@/lib/db/queries');
    const { passed, report } = await check([
      ['page.hides', () => {
        try { setSetting('key', 'value'); } catch { /* hidden */ }
      }],
      ['page.reads', () => getSetting('key')],
    ]);
    expect(passed).toBe(false);
    expect(report).toContain('fail page.hides WRITE_ATTEMPT');
    expect(report.at(-1)).toMatch(/^done page\.reads /);
  });

  it('skips when there is no account yet', async () => {
    const db = new Database(file);
    db.exec('DELETE FROM user');
    db.close();
    const read = vi.fn();
    const { passed, report } = await check([['page.one', read]]);
    expect(passed).toBe(true);
    expect(report.at(-1)).toBe('skip');
    expect(read).not.toHaveBeenCalled();
  });

  it('fails, rather than skips, on a missing database', async () => {
    const { passed, report } = await check([], join(directory, 'missing.db'));
    expect(passed).toBe(false);
    expect(report).toEqual(['start database', 'fail database SQLITE_CANTOPEN']);
  });

  it('fails, rather than skips, on a database without the account table', async () => {
    const db = new Database(file);
    db.exec('DROP TABLE user');
    db.close();
    const { passed, report } = await check([]);
    expect(passed).toBe(false);
    expect(report.at(-1)).toBe('fail account SQLITE_ERROR');
  });
});
