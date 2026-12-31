import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, existsSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';

const root = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '../..'));

test('the recorder never leaves a half-written record to be read', { timeout: 60_000 }, async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'hoard-recorder-')));
  const recorder = pathToFileURL(join(root, 'scripts/tests/fixtures/test-mode-recorder.mjs'));
  // Rewrite every millisecond instead of every 100, so that a short read loop is sure to meet a write.
  const faster = 'data:text/javascript,const real = globalThis.setInterval; globalThis.setInterval = (run) => real(run, 1);';
  const writer = spawn(process.execPath, [`--import=${faster}`, `--import=${recorder}`, '--eval', 'setTimeout(() => {}, 60_000)'],
    { env: { PATH: process.env.PATH, HOARD_RECORDER_DIR: directory, HOARD_TEST_CONTEXT: 'recorder-check' }, stdio: 'inherit' });
  const exited = new Promise((resolve) => writer.once('exit', resolve));
  try {
    const record = join(directory, `${writer.pid}.json`);
    for (let i = 0; i < 200 && !existsSync(record); i++) await delay(50);
    const end = Date.now() + 2000;
    while (Date.now() < end) JSON.parse(readFileSync(record, 'utf8'));
    await delay(100);
    assert.equal(writer.exitCode, null, 'the writer was still rewriting the record');
  } finally {
    writer.kill();
    await exited;
    rmSync(directory, { recursive: true });
  }
});

test('offline fixture app signs in, writes and reads without jobs, notices or outside attempts', { timeout: 240_000 }, async () => {
  const treeBefore = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: root, encoding: 'utf8' });
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'hoard-process-')));
  const audit = join(directory, 'audit');
  mkdirSync(audit);
  const database = join(directory, 'database', 'fixture.db');
  const run = 'offline-process-fixture';
  const recorder = join(root, 'scripts/tests/fixtures/test-mode-recorder.mjs');
  const child = spawn(process.execPath, ['scripts/test-mode.mjs'], {
    cwd: root,
    env: { PATH: process.env.PATH, HOARD_TEST_MODE: 'true', HOARD_TEST_DB: database, HOARD_TEST_RUN: run,
      HOARD_RECORDER_DIR: audit, HOARD_INHERITED_PROBE: 'must-not-reach-app', NODE_OPTIONS: `--import=${recorder}` },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  const origin = 'http://127.0.0.1:3100';
  const request = (path, options = {}) => fetch(origin + path, { ...options, redirect: 'manual' });
  try {
    let ready = false;
    for (let i = 0; i < 1800; i++) {
      if (child.exitCode !== null) assert.fail(`Launcher exited before ready: ${output}`);
      if (output.includes('Fixture sign-in:')) {
        try {
          const response = await request('/login');
          if (response.status === 200) { ready = true; break; }
        } catch { /* Wait only for this newly started server. */ }
      }
      await delay(100);
    }
    assert.equal(ready, true, `Fixture server did not become ready: ${output}`);
    const context = JSON.parse(readFileSync(join(dirname(database), 'launcher.json'), 'utf8'));
    const loginPage = await (await request('/login')).text();
    assert.match(loginPage, /TEST MODE/);
    assert.match(loginPage, /offline-process-fixture/);
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    assert.ok(loginPage.includes(commit), 'sign-in banner names the built commit');
    const login = await request('/api/auth/sign-in/email', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ email: context.email, password: context.password }) });
    assert.equal(login.status, 200, 'fixture account signs in through the real auth handler');
    const cookies = login.headers.getSetCookie().map((cookie) => cookie.split(';', 1)[0]).join('; ');
    assert.ok(cookies, 'real sign-in returns a session cookie');
    const headers = { Cookie: cookies, Origin: origin, 'Content-Type': 'application/json' };
    const update = await request('/api/games/1', { method: 'PATCH', headers, body: JSON.stringify({ pricePaid: 17.25 }) });
    assert.equal(update.status, 200, 'ordinary writes stay enabled');
    const read = await request('/api/games/1', { headers });
    assert.equal(read.status, 200);
    assert.equal((await read.json()).data.pricePaid, 17.25, 'the ordinary write is read back through the real API');
    const secondPage = await request('/api/games?view=library&page=2&pageSize=24', { headers });
    assert.equal(secondPage.status, 200);
    assert.equal((await secondPage.json()).data.length, 12, 'the library has a populated second page');
    for (const path of ['/', '/library', '/library?page=2', '/games/1']) {
      const page = await request(path, { headers });
      assert.equal(page.status, 200, `fixture page ${path} renders`);
      assert.equal(page.headers.get('X-DNS-Prefetch-Control'), 'off');
      assert.match(page.headers.get('Content-Security-Policy'), /img-src 'self';/);
      const html = await page.text();
      assert.match(html, /TEST MODE/);
      assert.ok(html.includes(run));
      assert.doesNotMatch(html, /<img[^>]+https?:\/\//, 'no remote image elements');
      assert.doesNotMatch(html, /fonts\.(googleapis|gstatic)\.com/, 'no hosted fonts');
      assert.doesNotMatch(html, /<a[^>]+href="(?:https?:|steam:)/, 'external destinations are inert');
    }
    const version = await (await request('/api/version')).json();
    assert.equal(version.testMode, true);
    assert.equal(version.commit, commit);
    assert.equal(version.runId, run);
    assert.equal((await (await request('/api/health')).json()).status, 'healthy');
    for (const path of ['/api/sync', '/api/onboarding/drain', '/api/steam/library', '/api/steam/wishlist']) {
      assert.equal((await request(path, { method: 'POST', headers, body: JSON.stringify({ source: 'library', mode: 'full' }) })).status, 403);
    }
    const db = new Database(database, { readonly: true, fileMustExist: true });
    try {
      assert.equal(db.prepare('SELECT count(*) AS n FROM games').get().n, 60);
      assert.deepEqual(db.prepare('SELECT sum(is_owned) AS owned, sum(is_wishlisted) AS wishlist, sum(is_watchlisted) AS watchlist FROM user_games').get(), { owned: 36, wishlist: 18, watchlist: 6 });
      assert.equal(db.prepare('SELECT count(*) AS n FROM price_snapshots WHERE deal_score IS NOT NULL').get().n, 480);
      assert.equal(db.prepare('SELECT count(*) AS n FROM sync_log').get().n, 0);
      assert.ok(db.prepare('SELECT count(*) AS n FROM notifications').get().n >= 4);
    } finally { db.close(); }
    // What the pages ask for on their own must work offline too, not only the first render.
    for (const id of [1, 2]) {
      const history = await request(`/api/games/${id}/prices/ensure-history`, { method: 'POST', headers });
      assert.equal(history.status, 200, `game ${id} fetches its price history offline`);
      assert.equal((await history.json()).data.status, 'backfilled');
    }
    for (const [method, path] of [
      ['POST', '/api/games/1/prices/history'], ['POST', '/api/games/1/refresh'], ['POST', '/api/games/1/steam-playtime-fetch'],
      ['GET', '/api/games/1/itad-overview'], ['GET', '/api/search?q=lantern'], ['GET', '/api/steam/library'],
      ['GET', '/api/steam/wishlist'], ['POST', '/api/backup'],
    ]) {
      const response = await request(path, { method, headers });
      assert.equal(response.status, 200, `${method} ${path} answers offline`);
    }
    assert.equal(readdirSync(join(dirname(database), 'backups')).filter((name) => name.endsWith('.db')).length, 1, 'the backup stays in the run folder');
    const linked = new Database(database, { readonly: true, fileMustExist: true });
    try {
      assert.equal(linked.prepare('SELECT count(DISTINCT itad_game_id) AS n FROM games WHERE itad_game_id IS NOT NULL').get().n, 2, 'each game gets its own invented price link');
    } finally { linked.close(); }
    await delay(200);
    const records = readdirSync(audit).filter((name) => name.endsWith('.json')).map((name) => JSON.parse(readFileSync(join(audit, name), 'utf8')));
    assert.ok(records.some((record) => record.serving), 'independent recorder observed the app process');
    for (const record of records) {
      assert.equal(record.jobs, 0, 'zero scheduler jobs');
      assert.equal(record.notices, 0, 'zero start notices');
      assert.equal(record.inherited, false, 'inherited variables do not reach app children');
      // The app refuses an unknown address before any socket opens, so the recorder's own refusal would not see it.
      assert.equal(record.refused, 0, 'zero outside requests reached the app boundary');
      if (record.serving) {
        assert.ok(record.listeners?.length > 0, 'the recorder observed the real server listener');
        assert.ok(record.listeners.every((host) => host === '127.0.0.1' || host === '::1'), 'the server listens only on literal loopback');
      }
    }
    assert.equal(existsSync(join(audit, 'attempts.jsonl')), false, 'zero non-loopback connection attempts');
    // The build downloads hosted fonts outside Node, where no recorder sees it: check what it left instead.
    const fonts = readdirSync(join(root, '.next-test-mode', 'static'), { recursive: true }).filter((name) => /\.(woff2?|ttf|otf)$/.test(name));
    assert.deepEqual(fonts, [], 'the offline build holds no downloaded font');
    assert.equal(execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: root, encoding: 'utf8' }), treeBefore, 'a test-mode run leaves the source tree unchanged');
  } finally {
    if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGTERM');
    await Promise.race([exited, delay(5000, undefined, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null) {
      process.kill(-child.pid, 'SIGKILL');
      await exited;
    }
    rmSync(directory, { recursive: true });
  }
});
