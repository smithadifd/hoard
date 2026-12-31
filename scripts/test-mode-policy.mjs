import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * @typedef {Record<string, string | undefined>} Environment
 * @typedef {{version: number, root: string, database: string, device: number, inode: number,
 * run: string, secret: string, password: string, email: string, port: number, origin: string}} TestRunContext
 */

/** Only these exact spellings are accepted; mistakes never enable normal mode.
 * @param {Environment} [env]
 */
export function isTestMode(env = process.env) {
  const value = env.HOARD_TEST_MODE;
  if (value === undefined || value === '' || value === 'false') return false;
  if (value !== 'true') throw new Error('Invalid HOARD_TEST_MODE; expected true, false or empty');
  if (env.DEMO_MODE === 'true' || env.NEXT_PUBLIC_DEMO_MODE === 'true') {
    throw new Error('Test mode cannot be combined with demo mode');
  }
  return true;
}

/** @param {string} entry @param {Environment} [env] */
export function refuseTestMode(entry, env = process.env) {
  if (isTestMode(env)) throw new Error(`${entry} is unavailable in test mode`);
}

/** @param {string} root @param {Environment} [env] */
export function assertCheckout(root, env = process.env) {
  if (Object.hasOwn(env, 'DATABASE_URL')) throw new Error('DATABASE_URL must be absent in test mode');
  if (lstatSync(join(root, 'data', 'hoard.db'), { throwIfNoEntry: false })) throw new Error('Default database exists; test mode refuses this checkout');
  if (readdirSync(root).some((name) => name.startsWith('.env') && name !== '.env.example')) {
    throw new Error('Ambient env file exists; test mode refuses this checkout');
  }
}

function assertNoSymlinks(path) {
  let cursor = path;
  for (;;) {
    try {
      if (lstatSync(cursor).isSymbolicLink()) throw new Error('Test database path must not contain a symlink');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}

export function assertDatabasePath(path, root, fresh = true) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') || path.includes(':')) {
    throw new Error('HOARD_TEST_DB must be an absolute filesystem path, not memory or a URI');
  }
  const target = resolve(path);
  const data = resolve(root, 'data');
  const within = relative(data, target);
  if (within === '' || (!within.startsWith(`..${sep}`) && within !== '..' && !isAbsolute(within))) {
    throw new Error('Test database must be outside the checkout data folder');
  }
  assertNoSymlinks(target);
  if (fresh) {
    if (existsSync(target)) throw new Error('Test database already exists');
    const folder = dirname(target);
    if (existsSync(folder) && readdirSync(folder).length !== 0) throw new Error('Test database folder must be empty or new');
  }
  return target;
}

/** The launcher records the actual file identity, not merely its pathname.
 * @param {Environment} [env]
 */
export function requireTestContext(env = process.env) {
  if (!isTestMode(env)) throw new Error('Test mode is required');
  if (!env.HOARD_TEST_CONTEXT) throw new Error('Test mode requires the launcher context');
  /** @type {TestRunContext} */
  const context = JSON.parse(readFileSync(env.HOARD_TEST_CONTEXT, 'utf8'));
  if (context.version !== 1 || context.root !== realpathSync(process.cwd())) throw new Error('Invalid test launcher context');
  assertCheckout(context.root, env);
  const path = assertDatabasePath(env.HOARD_TEST_DB, context.root, false);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.dev !== context.device || stat.ino !== context.inode || context.database !== path) {
    throw new Error('Test database identity changed');
  }
  if (!context.run || !context.secret || !context.password || env.BETTER_AUTH_SECRET !== context.secret) {
    throw new Error('Invalid test launcher credentials');
  }
  return context;
}

/** @param {string | undefined} builtForTest @param {Environment} [env] */
export function assertBuildMode(builtForTest, env = process.env) {
  const test = isTestMode(env);
  if ((builtForTest === 'true') !== test) throw new Error('Build mode and serving mode differ');
  if (test) return requireTestContext(env);
  return null;
}

/** @param {TestRunContext} context */
export function syntheticConfig(context) {
  return {
    databaseUrl: context.database,
    steamApiKey: 'fixture-steam-key',
    steamUserId: '00000000000000001',
    itadApiKey: 'fixture-itad-key',
    discordWebhookUrl: 'https://discord.com/api/webhooks/fixture/fixture',
    discordOpsWebhookUrl: 'https://discord.com/api/webhooks/fixture/operations',
    appUrl: context.origin,
  };
}

/** No inherited keys, credentials, proxies, Node options, or npm configuration.
 * @param {TestRunContext} context
 * @param {string} contextPath
 * @returns {NodeJS.ProcessEnv}
 */
export function childEnvironment(context, contextPath) {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    HOARD_TEST_MODE: 'true',
    HOARD_TEST_DB: context.database,
    HOARD_TEST_CONTEXT: contextPath,
    HOARD_TEST_RUN: context.run,
    BETTER_AUTH_SECRET: context.secret,
    BETTER_AUTH_URL: context.origin,
    NEXT_PUBLIC_APP_URL: context.origin,
    TRUSTED_ORIGINS: context.origin,
    HOSTNAME: '127.0.0.1',
    PORT: String(context.port),
  };
}
