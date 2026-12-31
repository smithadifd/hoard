import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, lstatSync, symlinkSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { assertBuildMode, assertCheckout, assertDatabasePath, childEnvironment, isTestMode, requireTestContext } from '../scripts/test-mode-policy.mjs';
import { installTestFetch } from '../scripts/test-mode-fetch.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'hoard-policy-')));
const scratch: string[] = [root];
const fetchKey = Symbol.for('hoard.test.fetch');
const registryKey = Symbol.for('hoard.scheduler.tasks');
const originalFetch = globalThis.fetch;

function context() {
  const folder = mkdtempSync(join(root, 'run-'));
  const database = join(folder, 'fixture.db');
  writeFileSync(database, '');
  const stat = lstatSync(database);
  const value = { version: 1, root, database, device: stat.dev, inode: stat.ino, run: 'fixture-run', secret: 'invented-secret', password: 'invented-password', email: 'player@fixture.invalid', origin: 'http://127.0.0.1:3100', port: 3100 };
  const path = join(folder, 'launcher.json');
  writeFileSync(path, JSON.stringify(value));
  return { value, path, env: childEnvironment(value, path) };
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('HOARD_TEST_MODE', '');
  vi.stubEnv('DEMO_MODE', '');
  vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', '');
  Reflect.deleteProperty(globalThis, fetchKey);
  Reflect.deleteProperty(globalThis, registryKey);
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  Reflect.deleteProperty(globalThis, fetchKey);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// Keep scratch roots available for failed-run diagnosis. The process test owns its cleanup.
afterEach(() => { expect(scratch.every((path) => existsSync(path))).toBe(true); });

describe('test-mode admission', () => {
  it.each([undefined, '', 'false'])('keeps normal mode for %s', (value) => {
    expect(isTestMode({ HOARD_TEST_MODE: value })).toBe(false);
  });
  it('accepts only the exact true spelling', () => {
    expect(isTestMode({ HOARD_TEST_MODE: 'true' })).toBe(true);
    for (const value of ['TRUE', ' true', 'true ', '1', 'False']) expect(() => isTestMode({ HOARD_TEST_MODE: value })).toThrow('Invalid HOARD_TEST_MODE');
  });
  it.each(['DEMO_MODE', 'NEXT_PUBLIC_DEMO_MODE'])('refuses %s collision', (key) => {
    expect(() => isTestMode({ HOARD_TEST_MODE: 'true', [key]: 'true' })).toThrow('combined with demo');
  });
  it('refuses inherited DATABASE_URL even when empty', () => {
    expect(() => assertCheckout(root, { DATABASE_URL: '' })).toThrow('DATABASE_URL must be absent');
  });
  it('refuses the named default database without opening or altering it', () => {
    const folder = mkdtempSync(join(root, 'checkout-'));
    mkdirSync(join(folder, 'data'));
    const sentinel = join(folder, 'data', 'hoard.db');
    writeFileSync(sentinel, 'not a SQLite database: sentinel');
    expect(() => assertCheckout(folder, {})).toThrow('Default database exists');
    expect(readFileSync(sentinel, 'utf8')).toBe('not a SQLite database: sentinel');
  });
  it('refuses a dangling default database symlink by name', () => {
    const folder = mkdtempSync(join(root, 'checkout-'));
    mkdirSync(join(folder, 'data'));
    symlinkSync(join(folder, 'missing.db'), join(folder, 'data', 'hoard.db'));
    expect(() => assertCheckout(folder, {})).toThrow('Default database exists');
  });
  it.each(['.env', '.env.local', '.env.production'])('refuses ambient %s by name', (name) => {
    const folder = mkdtempSync(join(root, 'checkout-'));
    writeFileSync(join(folder, name), 'INVENTED=ignored');
    expect(() => assertCheckout(folder, {})).toThrow('Ambient env file exists');
  });
  it('allows the example env filename without reading it', () => {
    const folder = mkdtempSync(join(root, 'checkout-'));
    mkdirSync(join(folder, '.env.example'));
    expect(() => assertCheckout(folder, {})).not.toThrow();
  });
  it.each(['', 'relative.db', ':memory:', 'file:/fixture.db', 'https://fixture.invalid/db'])('refuses non-filesystem path %s', (path) => {
    expect(() => assertDatabasePath(path, root)).toThrow('absolute filesystem path');
  });
  it('refuses a database anywhere under checkout data', () => {
    expect(() => assertDatabasePath(join(root, 'data', 'nested', 'new.db'), root)).toThrow('outside the checkout data');
  });
  it('refuses existing files and preserves the sentinel', () => {
    const { value } = context();
    writeFileSync(value.database, 'sentinel');
    expect(() => assertDatabasePath(value.database, root)).toThrow('already exists');
    expect(readFileSync(value.database, 'utf8')).toBe('sentinel');
  });
  it('refuses a populated parent folder', () => {
    const { value } = context();
    expect(() => assertDatabasePath(join(value.database, '..', 'other.db'), root)).toThrow('folder must be empty');
  });
  it('refuses symlinked path components', () => {
    const folder = mkdtempSync(join(root, 'links-'));
    symlinkSync(folder, join(folder, 'alias'));
    expect(() => assertDatabasePath(join(folder, 'alias', 'new.db'), root)).toThrow('symlink');
  });
  it('refuses a symlink at the database filename itself', () => {
    const folder = mkdtempSync(join(root, 'links-'));
    symlinkSync(join(folder, 'missing.db'), join(folder, 'new.db'));
    expect(() => assertDatabasePath(join(folder, 'new.db'), root)).toThrow('symlink');
  });
  it('accepts a new file in an empty or absent directory', () => {
    const folder = mkdtempSync(join(root, 'empty-'));
    expect(assertDatabasePath(join(folder, 'new.db'), root)).toBe(join(folder, 'new.db'));
    expect(assertDatabasePath(join(folder, 'absent', 'new.db'), root)).toBe(join(folder, 'absent', 'new.db'));
  });
  it('requires launcher context and binds it to the live inode', () => {
    expect(() => requireTestContext({ HOARD_TEST_MODE: 'true' })).toThrow('launcher context');
    const fixture = context();
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    expect(requireTestContext(fixture.env).run).toBe('fixture-run');
    writeFileSync(fixture.path, JSON.stringify({ ...fixture.value, inode: fixture.value.inode + 1 }));
    expect(() => requireTestContext(fixture.env)).toThrow('identity changed');
  });
  it('refuses both build/serve mismatches', () => {
    expect(() => assertBuildMode('true', {})).toThrow('Build mode and serving mode differ');
    expect(() => assertBuildMode('false', { HOARD_TEST_MODE: 'true' })).toThrow('Build mode and serving mode differ');
    expect(assertBuildMode('false', {})).toBeNull();
  });
  it('does not inherit credentials, proxy or Node options', () => {
    vi.stubEnv('STEAM_API_KEY', 'invented-inherited-key');
    vi.stubEnv('NODE_OPTIONS', '--invented');
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.fixture.invalid');
    const { env } = context();
    expect(env).not.toHaveProperty('STEAM_API_KEY');
    expect(env).not.toHaveProperty('NODE_OPTIONS');
    expect(env).not.toHaveProperty('HTTPS_PROXY');
    expect(env.NEXT_TELEMETRY_DISABLED).toBe('1');
    expect(env.HOSTNAME).toBe('127.0.0.1');
  });
  it('container start refuses before demo seeding or opening any database', () => {
    const result = spawnSync(process.execPath, ['scripts/start.mjs'], { encoding: 'utf8', env: { NODE_ENV: 'test', PATH: process.env.PATH, HOARD_TEST_MODE: 'true' } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Container startup is unavailable in test mode');
    expect(result.stdout).not.toContain('[startup]');
  });
  it('migrations refuse any database but the one the launcher made', async () => {
    const fixture = context();
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    vi.stubEnv('DATABASE_URL', undefined);
    for (const [key, value] of Object.entries(fixture.env)) vi.stubEnv(key, value);
    const other = join(mkdtempSync(join(root, 'other-')), 'other.db');
    const { runMigrations } = await import('../scripts/start.mjs');
    await expect(runMigrations({ dbPath: other })).rejects.toThrow('Migration path differs from test database');
    expect(existsSync(other)).toBe(false);
  });
  it('read-only database maintenance refuses before opening anything', async () => {
    vi.stubEnv('HOARD_TEST_MODE', 'true');
    const missing = join(mkdtempSync(join(root, 'absent-')), 'missing.db');
    const { openDbReadOnly } = await import('@/lib/db');
    expect(() => openDbReadOnly(missing)).toThrow('Read-only database maintenance is unavailable in test mode');
    expect(existsSync(missing)).toBe(false);
  });
  it('maintenance and deployment entry points refuse before live work', () => {
    for (const script of ['scripts/deploy.sh', 'scripts/deploy-demo.sh']) {
      const result = spawnSync('/bin/bash', [script], { encoding: 'utf8', env: { NODE_ENV: 'test', PATH: process.env.PATH, HOARD_TEST_MODE: 'true' } });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('Deployment refuses HOARD_TEST_MODE');
    }
    const result = spawnSync(process.execPath, ['scripts/refresh-broken-images.mjs'], { encoding: 'utf8', env: { NODE_ENV: 'test', PATH: process.env.PATH, HOARD_TEST_MODE: 'true' } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Image maintenance is unavailable in test mode');
    expect(execFileSync('/bin/bash', ['--version'], { encoding: 'utf8' })).toContain('version');
  });
});

describe('offline fetch boundary', () => {
  it.each([
    ['steam', 'https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/', 200],
    ['itad', 'https://api.isthereanydeal.com/games/lookup/v1?appid=900000001', 200],
    ['discord', 'https://discord.com/api/webhooks/fixture/fixture', 204],
  ])('stubs %s without touching the original transport', async (service, url, status) => {
    const transport = vi.fn(() => { throw new Error('Real transport used'); });
    globalThis.fetch = transport;
    const state = installTestFetch();
    expect((await fetch(String(url))).status).toBe(status);
    expect(transport).not.toHaveBeenCalled();
    expect(state[service as 'steam' | 'itad' | 'discord']).toBe(1);
    expect(installTestFetch()).toBe(state);
  });
  it('rejects an unknown address before connecting', async () => {
    const transport = vi.fn(() => { throw new Error('Real transport used'); });
    globalThis.fetch = transport;
    const state = installTestFetch();
    await expect(fetch('https://unknown.fixture.invalid/')).rejects.toThrow('Outside fetch refused');
    expect(transport).not.toHaveBeenCalled();
    expect(state.refused).toBe(1);
  });
  it('does not resolve a loopback-looking hostname through DNS', async () => {
    const transport = vi.fn(() => { throw new Error('Real transport used'); });
    globalThis.fetch = transport;
    installTestFetch();
    await expect(fetch('http://localhost:3100/')).rejects.toThrow('Outside fetch refused');
    expect(transport).not.toHaveBeenCalled();
  });
  it('permits literal loopback without following redirects', async () => {
    const transport = vi.fn(async () => new Response('local'));
    globalThis.fetch = transport;
    installTestFetch();
    expect(await (await fetch('http://127.0.0.1:3100/')).text()).toBe('local');
    expect(transport).toHaveBeenCalledWith('http://127.0.0.1:3100/', { redirect: 'error' });
  });
});
