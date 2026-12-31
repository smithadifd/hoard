import { constants, closeSync, existsSync, lstatSync, mkdirSync, openSync, realpathSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { assertCheckout, assertDatabasePath, childEnvironment, isTestMode } from './test-mode-policy.mjs';

const root = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..'));

export function prepareFixtureRun() {
  if (!isTestMode()) throw new Error('Set HOARD_TEST_MODE=true to launch fixtures');
  if (realpathSync(process.cwd()) !== root || !existsSync(join(root, '.git'))) throw new Error('Test mode requires a source checkout');
  assertCheckout(root);
  const database = assertDatabasePath(process.env.HOARD_TEST_DB, root);
  const value = process.env.HOARD_TEST_PORT;
  const port = value === undefined ? 3100 : Number(value);
  if ((value !== undefined && !/^[0-9]+$/.test(value)) || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('HOARD_TEST_PORT must be a whole number from 1024 to 65535');
  }
  mkdirSync(dirname(database), { recursive: true });
  // O_EXCL arbitrates concurrent launchers. Never truncate, reuse or remove a file.
  closeSync(openSync(database, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600));
  const stat = lstatSync(database);
  const context = {
    version: 1, root, database, device: stat.dev, inode: stat.ino,
    run: process.env.HOARD_TEST_RUN || randomUUID(),
    secret: randomBytes(32).toString('hex'),
    password: randomBytes(24).toString('base64url'),
    email: 'player@fixture.invalid', port, origin: `http://127.0.0.1:${port}`,
  };
  const contextPath = join(dirname(database), 'launcher.json');
  writeFileSync(contextPath, JSON.stringify(context), { flag: 'wx', mode: 0o600 });
  return { context, env: childEnvironment(context, contextPath) };
}

function run(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: root, env, stdio: 'inherit' });
    const stop = (signal) => child.kill(signal);
    const onTerm = () => stop('SIGTERM');
    const onInt = () => stop('SIGINT');
    process.once('SIGTERM', onTerm);
    process.once('SIGINT', onInt);
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      process.removeListener('SIGTERM', onTerm);
      process.removeListener('SIGINT', onInt);
      if (code === 0) resolve();
      else reject(new Error(`Test-mode child exited ${code ?? signal}`));
    });
  });
}

async function main() {
  const { context, env } = prepareFixtureRun();
  await run(['--import', 'tsx', 'scripts/seed.ts'], env);
  // The preload installs the transport boundary before Next or application imports.
  env.NODE_OPTIONS = `--import=${join(root, 'scripts/test-mode-preload.mjs')}`;
  await run(['node_modules/next/dist/bin/next', 'build'], env);
  console.log(`Fixture sign-in: ${context.email} ${context.password}`);
  console.log(`TEST MODE ${context.origin} run=${context.run}`);
  await run(['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(context.port)], env);
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
