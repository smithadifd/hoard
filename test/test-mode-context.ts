import { lstatSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { childEnvironment } from '../scripts/test-mode-policy.mjs';

/** A new, invented launcher context for isolated unit tests; never a real account. */
export function fixtureContext(root = realpathSync(process.cwd())) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'hoard-unit-fixture-')));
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
