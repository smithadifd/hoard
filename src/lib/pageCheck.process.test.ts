/**
 * The page check as a deploy runs it: scripts/page-check.mjs starting, limiting
 * and reporting a second process. The first half uses small made-up query
 * scripts, the second half the real bundle on a migrated database.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureSchema } from '@/lib/db';
import { buildPageCheckWorker } from '../../scripts/build-page-check.mjs';
import { DEFAULT_LIMIT_MS, parseLimitMs, runCheck } from '../../scripts/page-check.mjs';

const ROOT = process.cwd();
// For runs that must finish. Generous, so a busy machine does not fail them.
const AMPLE_MS = 30_000;

let directory: string;
let cases = 0;

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'hoard-page-check-process-'));
});

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

async function run(workerPath: string, limitMs: number, env: Record<string, string> = {}) {
  const lines: string[] = [];
  const passed: boolean = await runCheck({
    workerPath,
    limitMs,
    print: (line: string) => lines.push(line),
    env: { ...process.env, ...env },
  });
  return { passed, output: lines.join('\n') };
}

/** Writes a query script that runs `body`, with report() writing to the report pipe. */
function madeUpWorker(body: string): string {
  const path = join(directory, `worker-${cases++}.cjs`);
  writeFileSync(path, `
    const fs = require('node:fs');
    const report = (line) => fs.writeSync(3, line + '\\n');
    ${body}
  `);
  return path;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('the limit', () => {
  it('stops a read that never returns, and names it', async () => {
    const pidFile = join(directory, 'stuck.pid');
    const worker = madeUpWorker(`
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      report('start dashboard.stats'); report('done dashboard.stats 1.0');
      report('start dashboard.dealsActive');
      for (;;);
    `);
    const startedAt = Date.now();
    const { passed, output } = await run(worker, 2000);
    expect(passed).toBe(false);
    expect(output).toContain('Page check failed: over the limit of 2000 ms during dashboard.dealsActive. It was stopped.');
    // Twice the limit at most: once for starting up and once for the reads.
    expect(Date.now() - startedAt).toBeLessThan(2 * 2000 + 2000);
    expect(isRunning(Number(readFileSync(pidFile, 'utf8')))).toBe(false);
  }, 20_000);

  it('stops a script that hangs before its first read', async () => {
    const { passed, output } = await run(madeUpWorker('for (;;);'), 500);
    expect(passed).toBe(false);
    expect(output).toBe('Page check failed: over the limit of 500 ms. It was stopped.');
  }, 20_000);

  it('fails when the reads finish but took longer than the limit together', async () => {
    const { passed, output } = await run(madeUpWorker(`
      report('start page.one'); report('done page.one 20000.0');
      report('start page.two'); report('done page.two 20000.0');
      report('end');
    `), AMPLE_MS);
    expect(passed).toBe(false);
    expect(output).toContain('the reads took 40000.0 ms, over the limit of 30000 ms');
  }, 40_000);

  it('defaults to 5 seconds and refuses a value that is not a usable number', () => {
    expect(DEFAULT_LIMIT_MS).toBe(5000);
    expect(parseLimitMs(undefined)).toBe(5000);
    expect(parseLimitMs('')).toBe(5000);
    expect(parseLimitMs('60000')).toBe(60000);
    for (const bad of ['0', '-1', '1.5', '5s', ' 5', '1e3', '05', '60001', '99999999999', 'Infinity', 'none']) {
      expect(() => parseLimitMs(bad), bad).toThrow('PAGE_CHECK_LIMIT_MS must be');
    }
  });
});

describe('a script that does not finish cleanly', () => {
  it('fails when a read failed, even if the script ends with 0', async () => {
    const { passed, output } = await run(madeUpWorker(`
      report('start library.games'); report('fail library.games SQLITE_ERROR');
      report('end');
    `), AMPLE_MS);
    expect(passed).toBe(false);
    expect(output).toContain('library.games: failed (SQLITE_ERROR)');
  }, 40_000);

  it('fails when the script ends with 0 before it has run every read', async () => {
    const { passed, output } = await run(madeUpWorker(`report('start library.games');`), AMPLE_MS);
    expect(passed).toBe(false);
    expect(output).toBe('Page check failed: the query process ended early (exit code 0) during library.games.');
  }, 40_000);

  it('fails when the script crashes after its last read', async () => {
    const { passed, output } = await run(madeUpWorker(`report('end'); process.exit(3);`), AMPLE_MS);
    expect(passed).toBe(false);
    expect(output).toContain('ended early (exit code 3)');
  }, 40_000);

  it('fails when the script is missing', async () => {
    const { passed, output } = await run(join(directory, 'absent.cjs'), AMPLE_MS);
    expect(passed).toBe(false);
    expect(output).toBe('Page check failed: the query script is missing from this image.');
  });

  it('prints nothing the script says outside its report', async () => {
    const { passed, output } = await run(madeUpWorker(`
      console.log('Zanzibar Quest'); console.error('Zanzibar Quest');
      report('Zanzibar Quest'); report('start page.one Zanzibar Quest');
      throw new Error('Zanzibar Quest');
    `), AMPLE_MS);
    expect(passed).toBe(false);
    expect(output).toBe('Page check failed: the query process ended early (exit code 1).');
  }, 40_000);
});

describe('the bundled queries on a migrated database', () => {
  const LIBRARY_DATA = /Zanzibar|Quest|owner-7f3a|secret-person|example\.invalid|7913|4\.83|91\.27/i;
  let worker: string;
  let empty: string;
  let filled: string;

  beforeAll(async () => {
    worker = join(directory, 'page-check-worker.cjs');
    await buildPageCheckWorker(worker);

    empty = join(directory, 'empty.db');
    new Database(empty).close();
    // Exercise the native Node startup boundary, not a Vite-transformed runner.
    const { runMigrations } = await import(/* @vite-ignore */ pathToFileURL(join(ROOT, 'scripts/start.mjs')).href);
    await runMigrations({ dbPath: empty });
    // The account tables come from the app's first connection, not a migration.
    const started = new Database(empty);
    ensureSchema(started);
    started.close();

    filled = join(directory, 'filled.db');
    copyFileSync(empty, filled);
    const db = new Database(filled);
    const today = new Date().toISOString().slice(0, 10);
    db.prepare('INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, 1, 1)')
      .run('owner-7f3a', 'secret-person', 'secret-person@example.invalid');
    db.prepare(`INSERT INTO games (id, steam_app_id, title, release_date, review_score, review_count, hltb_main, is_released)
      VALUES (1, 7913, 'Zanzibar Quest', 'Mar 3, 2015', 91, 1000, 12, 1), (2, 7914, 'Zanzibar Quest II', 'Coming soon', NULL, 0, NULL, 0)`).run();
    db.prepare(`INSERT INTO user_games (user_id, game_id, is_owned, is_wishlisted, playtime_minutes, last_played, price_paid)
      VALUES ('owner-7f3a', 1, 1, 0, 600, ?, 91.27), ('owner-7f3a', 2, 0, 1, 0, NULL, NULL)`).run(today);
    db.prepare(`INSERT INTO price_snapshots (game_id, store, price_current, price_regular, discount_percent, is_historical_low, historical_low_price, snapshot_date)
      VALUES (1, 'steam', 4.83, 91.27, 95, 1, 4.83, ?), (2, 'steam', 4.83, 91.27, 95, 1, 4.83, ?)`).run(today, today);
    db.close();
  }, 60_000);

  // The bundle leaves better-sqlite3 to be found beside it, as in the image.
  const runBundle = (databaseUrl: string) =>
    run(worker, AMPLE_MS, { DATABASE_URL: databaseUrl, NODE_PATH: join(ROOT, 'node_modules') });

  it('passes, times both pages and prints no library or account data', async () => {
    const { passed, output } = await runBundle(filled);
    expect(output).toMatch(/Page check passed: \d+\.\d ms in total \(limit 30000 ms\)\.$/);
    expect(passed).toBe(true);
    expect(output).toMatch(/dashboard\.dealsActive: \d+\.\d ms/);
    expect(output).toMatch(/library\.games: \d+\.\d ms/);
    for (const line of output.split('\n').slice(0, -1)) {
      expect(line).toMatch(/^ {2}(database|account|(dashboard|library)\.\w+): \d+\.\d ms$/);
    }
    expect(output).not.toMatch(LIBRARY_DATA);
  }, 40_000);

  it('fails on a page read the database cannot answer, still without data', async () => {
    const broken = join(directory, 'broken.db');
    copyFileSync(filled, broken);
    const db = new Database(broken);
    db.exec('ALTER TABLE price_snapshots RENAME TO moved_away');
    db.close();
    const { passed, output } = await runBundle(broken);
    expect(passed).toBe(false);
    expect(output).toContain('dashboard.dealsActive: failed (SQLITE_ERROR)');
    expect(output).toMatch(/dashboard\.genreData: \d+\.\d ms/);
    expect(output).not.toMatch(LIBRARY_DATA);
    expect(output).not.toContain('price_snapshots');
  }, 40_000);

  it('skips when there is no account yet', async () => {
    const { passed, output } = await runBundle(empty);
    expect(passed).toBe(true);
    expect(output).toContain('Page check skipped: there is no account yet');
    expect(output).not.toContain('dashboard.');
  }, 40_000);

  it('fails on a missing database and on a file that is not one', async () => {
    const missing = await runBundle(join(directory, 'missing.db'));
    expect(missing.passed).toBe(false);
    expect(missing.output).toContain('database: failed (SQLITE_CANTOPEN)');

    const garbage = join(directory, 'garbage.db');
    writeFileSync(garbage, 'Zanzibar Quest is not a database\n'.repeat(100));
    const unreadable = await runBundle(garbage);
    expect(unreadable.passed).toBe(false);
    expect(unreadable.output).toContain('failed (SQLITE_NOTADB)');
    expect(unreadable.output).not.toMatch(LIBRARY_DATA);
  }, 40_000);
});
