/**
 * The page check as a deploy runs it: scripts/page-check.mjs starting, limiting
 * and reporting a second process. The first half uses small made-up query
 * scripts, the second half the real bundle on a migrated database.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureSchema } from '@/lib/db';
import { PAGE_READS } from '@/lib/pageCheck';
import { buildPageCheckWorker } from '../../scripts/build-page-check.mjs';
import { DEFAULT_LIMIT_MS, parseLimitMs, runCheck } from '../../scripts/page-check.mjs';

const ROOT = process.cwd();
// Where the packages are, for a bundle that runs outside the repository.
const MODULES = dirname(dirname(createRequire(import.meta.url).resolve('better-sqlite3/package.json')));
// For runs that must finish. Generous, so a busy machine does not fail them.
const AMPLE_MS = 30_000;

let directory: string;
// The ids of the processes these tests started that could stay behind.
let startedFile: string;
let cases = 0;

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'hoard-page-check-process-'));
  startedFile = join(directory, 'started.pids');
  writeFileSync(startedFile, '');
});

afterAll(() => {
  endStarted();
  rmSync(directory, { recursive: true, force: true });
});

/**
 * Whether `pid` is running and still one of these tests' processes: its command
 * names their folder. An id can be handed to another program after a process ends.
 */
function isOurs(pid: number): boolean {
  try {
    const command = execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
    return command.includes(directory + sep);
  } catch {
    return false;
  }
}

/** Ends every process these tests started that is still running. */
function endStarted(): void {
  for (const pid of readFileSync(startedFile, 'utf8').split('\n').map(Number)) {
    if (pid > 0 && isOurs(pid)) process.kill(pid, 'SIGKILL');
  }
}

/** Waits until `condition` holds, for at most `ms`. Returns whether it did. */
async function until(condition: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return true;
}

/** The text of a file a process writes to, empty while it is not there yet. */
const written = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');

/**
 * Starts `workerPath` under a parent of its own, which a test can kill, and
 * passes it that parent's id, as scripts/page-check.mjs does. The
 * report goes to a file, so losing the parent does not close a pipe the worker
 * writes to: only the worker's own check can end it.
 */
function startUnderParent(workerPath: string, env: Record<string, string> = {}) {
  const path = join(directory, `parent-${cases++}.cjs`);
  const report = `${path}.report`;
  writeFileSync(path, `
    const { spawn } = require('node:child_process');
    const report = require('node:fs').openSync(${JSON.stringify(report)}, 'w');
    spawn(process.execPath, [${JSON.stringify(workerPath)}, String(process.pid)], { stdio: ['ignore', 'ignore', 'ignore', report] });
  `);
  const parent: ChildProcess = spawn(process.execPath, [path], { stdio: 'ignore', env: { ...process.env, ...env } });
  appendFileSync(startedFile, `${parent.pid}\n`);
  return { parent, report };
}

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

/**
 * Writes a query script that runs `body`, with report() writing to the report
 * pipe. spin() is a read that does not return while the parent lives. It also
 * ends by itself after `spinMs`, whatever else fails.
 */
function madeUpWorker(body: string, spinMs = 30_000): string {
  const path = join(directory, `worker-${cases++}.cjs`);
  writeFileSync(path, `
    const fs = require('node:fs');
    const parent = process.ppid;
    fs.appendFileSync(${JSON.stringify(startedFile)}, process.pid + '\\n');
    const report = (line) => fs.writeSync(3, line + '\\n');
    const spin = () => {
      const end = Date.now() + ${spinMs};
      while (process.ppid === parent && Date.now() < end);
      process.exit(1);
    };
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
      spin();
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
    const { passed, output } = await run(madeUpWorker('spin();'), 500);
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

describe('a worker whose parent is gone', () => {
  it('a busy test worker ends within five seconds of its parent being killed', async () => {
    const pidFile = join(directory, 'orphan.pid');
    const { parent } = startUnderParent(madeUpWorker(`
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      spin();
    `));
    try {
      expect(await until(() => Number(written(pidFile)) > 0, 20_000)).toBe(true);
      const pid = Number(written(pidFile));
      expect(isOurs(pid)).toBe(true);
      parent.kill('SIGKILL');
      expect(await until(() => !isOurs(pid), 5000)).toBe(true);
    } finally {
      parent.kill('SIGKILL');
    }
  }, 40_000);

  it('the page check starts no further read, and ends', async () => {
    const database = join(directory, 'orphan.db');
    const db = new Database(database);
    db.exec("CREATE TABLE user (id TEXT PRIMARY KEY); INSERT INTO user VALUES ('user-1')");
    db.close();

    // The real check with a made-up list: the first read lasts until `go` exists.
    const trace = join(directory, 'orphan.trace');
    const go = join(directory, 'orphan.go');
    const entry = join(directory, 'orphan-entry.ts');
    writeFileSync(entry, `
      import { appendFileSync, existsSync, writeSync } from 'node:fs';
      import { runPageCheck } from ${JSON.stringify(join(ROOT, 'src/lib/pageCheck'))};

      const note = (line: string) => appendFileSync(${JSON.stringify(trace)}, line + '\\n');
      appendFileSync(${JSON.stringify(startedFile)}, process.pid + '\\n');
      process.on('exit', (code) => note('exit ' + code));
      const passed = runPageCheck(${JSON.stringify(database)}, (line) => writeSync(3, line + '\\n'), process.argv[2], [
        ['page.one', () => {
          note('one ' + process.pid);
          const end = Date.now() + 30000;
          while (!existsSync(${JSON.stringify(go)}) && Date.now() < end);
        }],
        ['page.two', () => note('two')],
      ]);
      process.exit(passed ? 0 : 1);
    `);
    const worker = join(directory, 'orphan-worker.cjs');
    await buildPageCheckWorker(worker, entry);

    const { parent, report } = startUnderParent(worker, { DATABASE_URL: database, NODE_PATH: MODULES });
    try {
      expect(await until(() => written(trace).endsWith('\n'), 20_000)).toBe(true);
      const pid = Number(written(trace).split(/\s/)[1]);
      expect(isOurs(pid)).toBe(true);
      parent.kill('SIGKILL');
      expect(await until(() => parent.signalCode !== null, 5000)).toBe(true);
      writeFileSync(go, '');
      expect(await until(() => !isOurs(pid), 5000)).toBe(true);
      expect(written(trace)).toBe(`one ${pid}\nexit 1\n`);
      expect(written(report)).toContain('done page.one');
      expect(written(report)).not.toContain('page.two');
    } finally {
      parent.kill('SIGKILL');
    }
  }, 60_000);

  it('a busy test worker ends by its own deadline while its parent lives', async () => {
    const worker = spawn(process.execPath, [madeUpWorker('spin();', 500)], { stdio: 'ignore' });
    try {
      appendFileSync(startedFile, `${worker.pid}\n`);
      expect(await until(() => worker.exitCode !== null, 10_000)).toBe(true);
      expect(worker.exitCode).toBe(1);
    } finally {
      worker.kill('SIGKILL');
    }
  }, 40_000);

  describe('the bundled query script', () => {
    let worker: string;
    let env: Record<string, string>;

    beforeAll(async () => {
      worker = join(directory, 'gone-worker.cjs');
      await buildPageCheckWorker(worker);
      const database = join(directory, 'gone.db');
      const db = new Database(database);
      db.exec("CREATE TABLE user (id TEXT PRIMARY KEY); INSERT INTO user VALUES ('user-1')");
      db.close();
      env = { DATABASE_URL: database, NODE_PATH: MODULES };
    }, 60_000);

    it('reads nothing when its parent is killed before it has loaded', async () => {
      // Holds the process before the bundle is loaded, until `go` exists.
      const trace = join(directory, 'early.trace');
      const go = join(directory, 'early.go');
      const held = join(directory, 'early-held.cjs');
      writeFileSync(held, `
        const fs = require('node:fs');
        fs.appendFileSync(${JSON.stringify(startedFile)}, process.pid + '\\n');
        const note = (line) => fs.appendFileSync(${JSON.stringify(trace)}, line + '\\n');
        process.on('exit', (code) => note('exit ' + code));
        note('held ' + process.pid);
        const end = Date.now() + 30000;
        while (!fs.existsSync(${JSON.stringify(go)}) && Date.now() < end);
        require(${JSON.stringify(worker)});
      `);

      const { parent, report } = startUnderParent(held, env);
      try {
        expect(await until(() => written(trace).endsWith('\n'), 20_000)).toBe(true);
        const pid = Number(written(trace).split(/\s/)[1]);
        expect(isOurs(pid)).toBe(true);
        parent.kill('SIGKILL');
        expect(await until(() => parent.signalCode !== null, 5000)).toBe(true);
        writeFileSync(go, '');
        expect(await until(() => !isOurs(pid), 10_000)).toBe(true);
        expect(written(trace)).toBe(`held ${pid}\nexit 1\n`);
        expect(written(report)).toBe('');
      } finally {
        parent.kill('SIGKILL');
      }
    }, 60_000);

    /** Runs the script as a child of this process, with `args`. */
    const start = (args: string[]) => {
      const { status, output } = spawnSync(process.execPath, [worker, ...args], {
        stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
        env: { ...process.env, ...env },
        encoding: 'utf8',
        timeout: 20_000,
      });
      return { status, report: output[3] };
    };

    it('reads when it is given the id of its parent', () => {
      expect(start([String(process.pid)]).report).toContain('done account');
    }, 40_000);

    it.each<{ fault: string; args: string[] }>([
      { fault: 'no id', args: [] },
      { fault: 'an empty id', args: [''] },
      { fault: 'a word', args: ['parent'] },
      { fault: 'zero', args: ['0'] },
      { fault: 'a negative number', args: [`-${process.pid}`] },
      { fault: 'its parent id with more text', args: [`${process.pid}x`] },
    ])('reads nothing and fails when given $fault', ({ args }) => {
      expect(start(args)).toEqual({ status: 1, report: '' });
    }, 40_000);
  });

  it('the clean-up ends a worker that a failed test left, and nothing that is not ours', async () => {
    const pidFile = join(directory, 'left.pid');
    const left = spawn(process.execPath, [madeUpWorker(`
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      spin();
    `)], { stdio: 'ignore' });
    // Stands for another program that was given the id of an ended worker.
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    try {
      appendFileSync(startedFile, `${other.pid}\n`);
      expect(await until(() => Number(written(pidFile)) > 0, 20_000)).toBe(true);
      endStarted();
      expect(await until(() => left.signalCode !== null, 5000)).toBe(true);
      expect(left.signalCode).toBe('SIGKILL');
      expect(await until(() => other.signalCode !== null, 500)).toBe(false);
    } finally {
      left.kill('SIGKILL');
      other.kill('SIGKILL');
    }
  }, 40_000);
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
    const { passed, output } = await run(madeUpWorker(`
      report('start page.one'); report('done page.one 1.0');
      report('end'); process.exit(3);
    `), AMPLE_MS);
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

describe('a report that is not whole', () => {
  const MALFORMED = 'Page check failed: the report of the query process is malformed.';
  const GOOD_READ = ['start page.one', 'done page.one 1.0'];
  const GOOD_ACCOUNT = ['start account', 'done account 1.0'];

  /** Runs a script that reports `lines`, then `rest` without a line end, and ends with 0. */
  const runReport = (lines: string[], rest = '') =>
    run(madeUpWorker(`
      ${JSON.stringify(lines)}.forEach((line) => report(line));
      fs.writeSync(3, ${JSON.stringify(rest)});
    `), AMPLE_MS);

  it('passes a whole report, so the cases below fail for their one fault', async () => {
    const { passed, output } = await runReport([...GOOD_READ, 'end']);
    expect(output).toBe('  page.one: 1.0 ms\nPage check passed: 1.0 ms in total (limit 30000 ms).');
    expect(passed).toBe(true);

    const skipped = await runReport([...GOOD_ACCOUNT, 'skip']);
    expect(skipped.output).toContain('Page check skipped:');
    expect(skipped.passed).toBe(true);
  }, 80_000);

  // Where the faulty line can carry text, it carries a made-up title.
  it.each<{ fault: string; lines: string[]; rest?: string }>([
    { fault: 'an unreadable line between good ones', lines: ['start page.one', 'Zanzibar Quest', 'done page.one 1.0', 'end'] },
    { fault: 'an empty line', lines: [...GOOD_READ, '', 'end'] },
    { fault: 'a start with more than a name', lines: ['start page.one Zanzibar', 'done page.one 1.0', 'end'] },
    { fault: 'an end with more text', lines: [...GOOD_READ, 'end Zanzibar'] },
    { fault: 'a skip with more text', lines: [...GOOD_ACCOUNT, 'skip Zanzibar'] },
    { fault: 'a fail without a code', lines: ['start Zanzibar.Quest', 'fail Zanzibar.Quest', 'end'] },
    { fault: 'a done without a number', lines: ['start Zanzibar.Quest', 'done Zanzibar.Quest', 'end'] },
    { fault: 'a done with NaN', lines: ['start Zanzibar.Quest', 'done Zanzibar.Quest NaN', 'end'] },
    { fault: 'a done with a word', lines: ['start page.one', 'done page.one Zanzibar', 'end'] },
    { fault: 'a done with a huge number', lines: ['start Zanzibar.Quest', 'done Zanzibar.Quest 1e999', 'end'] },
    { fault: 'a done with ten digits before the point', lines: ['start Zanzibar.Quest', `done Zanzibar.Quest ${'9'.repeat(10)}.0`, 'end'] },
    { fault: 'a done with a negative number', lines: ['start Zanzibar.Quest', 'done Zanzibar.Quest -5.0', 'end'] },
    { fault: 'a done without a decimal', lines: ['start Zanzibar.Quest', 'done Zanzibar.Quest 5', 'end'] },
    { fault: 'a done with two decimals', lines: ['start Zanzibar.Quest', 'done Zanzibar.Quest 5.25', 'end'] },
    { fault: 'a done while no read is open', lines: [...GOOD_READ, 'done Zanzibar.Quest 1.0', 'end'] },
    { fault: 'a done for another read than the open one', lines: ['start page.one', 'done Zanzibar.Quest 1.0', 'end'] },
    { fault: 'a fail while no read is open', lines: [...GOOD_READ, 'fail Zanzibar.Quest SQLITE_ERROR', 'end'] },
    { fault: 'a fail for another read than the open one', lines: ['start page.one', 'fail Zanzibar.Quest SQLITE_ERROR', 'end'] },
    { fault: 'a start while another read is open', lines: ['start page.one', 'start Zanzibar.Quest', 'done Zanzibar.Quest 1.0', 'end'] },
    { fault: 'an end while a read is open', lines: [...GOOD_READ, 'start Zanzibar.Quest', 'end'] },
    { fault: 'an end before any read', lines: ['end'] },
    { fault: 'a read after the end', lines: [...GOOD_READ, 'end', 'start Zanzibar.Quest', 'done Zanzibar.Quest 1.0'] },
    { fault: 'an end after a skip', lines: [...GOOD_ACCOUNT, 'skip', 'end'] },
    { fault: 'a skip after another read than account', lines: [...GOOD_ACCOUNT, ...GOOD_READ, 'skip'] },
    { fault: 'a skip before any read', lines: ['skip'] },
    { fault: 'a skip while a read is open', lines: [...GOOD_ACCOUNT, 'start Zanzibar.Quest', 'skip'] },
    { fault: 'text without a line end after the end', lines: [...GOOD_READ, 'end'], rest: 'Zanzibar Quest' },
    { fault: 'an end without its line end', lines: GOOD_READ, rest: 'end' },
  ])('fails on $fault, without printing it', async ({ lines, rest }) => {
    const { passed, output } = await runReport(lines, rest);
    expect(passed).toBe(false);
    expect(output.split('\n').at(-1)).toBe(MALFORMED);
    expect(output).not.toMatch(/Zanzibar|Quest/i);
  }, 40_000);

  it('fails a time with nine digits before the point as over the limit, not as malformed', async () => {
    const { passed, output } = await runReport(['start page.one', `done page.one ${'9'.repeat(9)}.0`, 'end']);
    expect(passed).toBe(false);
    expect(output).toContain('over the limit of 30000 ms.');
  }, 40_000);

  it('names a failed read before a malformed report, and that before a missing end or a long total', async () => {
    const failed = await runReport(['start page.one', 'fail page.one SQLITE_ERROR', 'Zanzibar Quest', 'end']);
    expect(failed.passed).toBe(false);
    expect(failed.output).toBe('  page.one: failed (SQLITE_ERROR)\nPage check failed: a read ended with an error.');

    const unended = await runReport([...GOOD_READ, 'Zanzibar Quest']);
    expect(unended.passed).toBe(false);
    expect(unended.output).toBe(`  page.one: 1.0 ms\n${MALFORMED}`);

    const long = await runReport(['start page.one', 'done page.one 40000.0', 'Zanzibar Quest', 'end']);
    expect(long.passed).toBe(false);
    expect(long.output).toBe(`  page.one: 40000.0 ms\n${MALFORMED}`);
  }, 120_000);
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
    run(worker, AMPLE_MS, { DATABASE_URL: databaseUrl, NODE_PATH: MODULES });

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

  it('runs every read of both lists, in order', async () => {
    const { output } = await runBundle(filled);
    const names = output.split('\n').slice(0, -1).map((line) => line.trim().split(':')[0]);
    expect(names).toEqual(['database', 'account', ...PAGE_READS.map(([name]) => name)]);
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
