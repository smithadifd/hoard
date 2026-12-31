import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, vi, type MockInstance } from 'vitest';
import { childEnvironment } from '../scripts/test-mode-policy.mjs';

/** A new, invented launcher context for isolated unit tests; never a real account. */
export function fixtureContext() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'hoard-unit-fixture-')));
  const root = join(directory, 'project');
  mkdirSync(root);
  let cwd: MockInstance<() => string>;
  beforeAll(() => { cwd = vi.spyOn(process, 'cwd').mockReturnValue(root); });
  afterAll(() => cwd.mockRestore());
  const database = join(directory, 'fixture.db');
  writeFileSync(database, '', { flag: 'wx' });
  const stat = lstatSync(database);
  const context = {
    version: 1, root, database, device: stat.dev, inode: stat.ino,
    run: 'unit-fixture-run', secret: 'unit-fixture-secret-not-for-deployment',
    password: 'unit-fixture-password-not-for-deployment', email: 'player@fixture.invalid',
    port: 3100, origin: 'http://127.0.0.1:3100',
  };
  const path = join(directory, 'launcher.json');
  writeFileSync(path, JSON.stringify(context), { flag: 'wx', mode: 0o600 });
  return { directory, context, path, env: childEnvironment(context, path) };
}

/** Exercise the real launcher in a minimal source checkout, not the developer's checkout. */
export function launchFixtureRun(overrides: Record<string, string | undefined> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hoard-launch-unit-')));
  mkdirSync(join(root, '.git'));
  mkdirSync(join(root, 'scripts'));
  for (const name of ['test-mode.mjs', 'test-mode-policy.mjs']) {
    copyFileSync(new URL(`../scripts/${name}`, import.meta.url), join(root, 'scripts', name));
  }
  const database = join(root, 'run', 'fixture.db');
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { prepareFixtureRun } from './scripts/test-mode.mjs';
    console.log(JSON.stringify(prepareFixtureRun()));
  `], {
    cwd: root, encoding: 'utf8',
    env: { NODE_ENV: 'test', PATH: process.env.PATH, HOARD_TEST_MODE: 'true', HOARD_TEST_DB: database, ...overrides },
  });
  return { result, database, root };
}
