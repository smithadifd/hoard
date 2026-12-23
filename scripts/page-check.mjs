/**
 * Times the queries behind the front page and the library on the real database.
 * scripts/deploy.sh runs it inside the new container after the health check:
 *
 *   node scripts/page-check.mjs
 *
 * The queries are synchronous, so a stuck one cannot be timed out from within
 * its own process. This process starts the queries in a second one and kills
 * that one at the limit. Ends with 0 when every read finished in time or there
 * is no account yet, and with 1 otherwise. A report that is not whole fails the
 * check. Prints read names, timings and error codes only.
 */

import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_LIMIT_MS = 5000;
const MAX_LIMIT_MS = 60000;

// How long to wait for the killed process to be gone before giving up on it.
const KILL_GRACE_MS = 2000;

// The lines src/lib/pageCheck.ts describes. Anything else is malformed.
const REPORT_LINE = /^(?:start [\w.]+|done [\w.]+ \d{1,9}\.\d|fail [\w.]+ [\w.]+|skip|end)$/;

/** Reads PAGE_CHECK_LIMIT_MS. A value that is not a usable limit is an error. */
export function parseLimitMs(raw) {
  if (raw === undefined || raw === '') return DEFAULT_LIMIT_MS;
  if (!/^[1-9]\d{0,4}$/.test(raw) || Number(raw) > MAX_LIMIT_MS) {
    throw new Error(`PAGE_CHECK_LIMIT_MS must be a whole number of milliseconds from 1 to ${MAX_LIMIT_MS}`);
  }
  return Number(raw);
}

/** Runs the worker under the limit, prints the outcome, and resolves to whether it passed. */
export function runCheck({ workerPath, limitMs, print, env = process.env }) {
  if (!existsSync(workerPath)) {
    print('Page check failed: the query script is missing from this image.');
    return Promise.resolve(false);
  }

  return new Promise((resolve) => {
    // The report arrives on its own pipe. The worker's other output is dropped,
    // because an error message can hold library data.
    // The worker is given this process's id, to tell when it has lost its parent.
    const worker = spawn(process.execPath, ['--max-old-space-size=128', workerPath, String(process.pid)], {
      stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
      env,
    });
    // Never leave a stuck query running after this process has ended.
    const killWorker = () => worker.kill('SIGKILL');
    process.once('exit', killWorker);

    let buffered = '';
    let currentRead = null;
    let lastRead = null;
    let started = false;
    let outcome = null;
    let malformed = false;
    let failedReads = 0;
    let totalMs = 0;
    let killedAtLimit = false;
    let settled = false;
    let timer;

    const finish = (passed, message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.removeListener('exit', killWorker);
      print(message);
      resolve(passed);
    };
    const during = () => (currentRead ? ` during ${currentRead}` : '');
    const overLimit = () => `Page check failed: over the limit of ${limitMs} ms${during()}.`;

    const armLimit = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        killedAtLimit = true;
        killWorker();
        timer = setTimeout(() => finish(false, `${overLimit()} The stuck process did not stop.`), KILL_GRACE_MS);
      }, limitMs);
    };

    /** Whether the line is well formed and may come at this point of the report. */
    const isExpected = (line) => {
      if (!REPORT_LINE.test(line)) return false;
      if (outcome !== null) return false;
      const [kind, read] = line.split(' ');
      if (kind === 'done' || kind === 'fail') return read === currentRead;
      if (currentRead !== null) return false;
      if (kind === 'skip') return lastRead === 'account';
      return kind === 'start' || lastRead !== null;
    };

    const onLine = (line) => {
      if (!isExpected(line)) {
        // Only noted, never printed: the line could hold library data.
        malformed = true;
        return;
      }
      const [kind, read, value] = line.split(' ');
      if (kind === 'start') {
        // Starting Node and loading the code is bounded too, but does not use
        // up the time allowed for the reads.
        if (!started) armLimit();
        started = true;
        currentRead = read;
      } else if (kind === 'done') {
        totalMs += Number(value);
        currentRead = null;
        lastRead = read;
        print(`  ${read}: ${value} ms`);
      } else if (kind === 'fail') {
        failedReads += 1;
        currentRead = null;
        lastRead = read;
        print(`  ${read}: failed (${value})`);
      } else {
        outcome = kind;
      }
    };

    armLimit();
    worker.stdio[3].setEncoding('utf8');
    worker.stdio[3].on('data', (chunk) => {
      buffered += chunk;
      const lines = buffered.split('\n');
      buffered = lines.pop();
      if (!killedAtLimit) lines.forEach(onLine);
    });
    worker.on('error', () => finish(false, 'Page check failed: the query process could not be started.'));
    worker.on('close', (code, signal) => {
      const total = `${totalMs.toFixed(1)} ms`;
      const endedEarly = `Page check failed: the query process ended early (${signal ?? `exit code ${code}`})${during()}.`;
      if (killedAtLimit) {
        finish(false, `${overLimit()} It was stopped.`);
      } else if (failedReads > 0) {
        finish(false, 'Page check failed: a read ended with an error.');
      } else if (code !== 0) {
        finish(false, endedEarly);
      } else if (malformed || buffered !== '') {
        // Text left in the buffer is a last line that was never finished.
        finish(false, 'Page check failed: the report of the query process is malformed.');
      } else if (outcome === null) {
        finish(false, endedEarly);
      } else if (totalMs > limitMs) {
        finish(false, `Page check failed: the reads took ${total}, over the limit of ${limitMs} ms.`);
      } else if (outcome === 'skip') {
        finish(true, 'Page check skipped: there is no account yet, so the pages have nothing to read.');
      } else {
        finish(true, `Page check passed: ${total} in total (limit ${limitMs} ms).`);
      }
    });
  });
}

async function main() {
  // Ending through process.exit runs the handler that stops the worker.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(1));

  let limitMs;
  try {
    limitMs = parseLimitMs(process.env.PAGE_CHECK_LIMIT_MS);
  } catch (error) {
    console.log(`Page check failed: ${error.message}.`);
    process.exitCode = 1;
    return;
  }
  const workerPath = join(dirname(fileURLToPath(import.meta.url)), 'page-check-worker.cjs');
  const passed = await runCheck({ workerPath, limitMs, print: (line) => console.log(line) });
  process.exitCode = passed ? 0 : 1;
}

const isMain =
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isMain) await main();
