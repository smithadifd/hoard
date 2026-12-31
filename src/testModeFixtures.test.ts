import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { verifyPassword } from 'better-auth/crypto';
import { existsSync } from 'node:fs';
import { seedFixtures } from '../scripts/seed';
import { fixtureContext, launchFixtureRun } from '../test/test-mode-context';
import { getDb } from './lib/db';
import { createSyncLog, getEnrichedGames, getEnrichedGameById } from './lib/db/queries';

const fixture = fixtureContext();
let db: Database.Database;
interface Count { n: number }
const count = (sql: string): number => (db.prepare(sql).get() as Count).n;

beforeAll(async () => {
  vi.stubEnv('DATABASE_URL', undefined);
  vi.stubEnv('DEMO_MODE', 'false');
  vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', 'false');
  for (const [key, value] of Object.entries(fixture.env)) vi.stubEnv(key, value);
  await seedFixtures();
  db = new Database(fixture.context.database, { readonly: true, fileMustExist: true });
});
afterAll(() => {
  db?.close();
  if (db) getDb().$client.close();
  vi.unstubAllEnvs();
});

describe('invented test-mode fixtures', () => {
  it('fixture completeness: 60 distinct invented titles and exact membership groups', () => {
    expect(count('SELECT count(DISTINCT title) AS n FROM games')).toBe(60);
    expect(db.prepare('SELECT sum(is_owned) AS owned, sum(is_wishlisted) AS wishlist, sum(is_watchlisted) AS watchlist FROM user_games').get())
      .toEqual({ owned: 36, wishlist: 18, watchlist: 6 });
    expect(count("SELECT count(*) AS n FROM user_games WHERE playtime_source = 'auto'")).toBe(60);
    expect(count('SELECT count(DISTINCT completion_status) AS n FROM user_games WHERE is_owned = 1')).toBe(5);
    expect(count('SELECT count(DISTINCT personal_interest) AS n FROM user_games')).toBe(5);
    expect(count('SELECT count(*) AS n FROM tags WHERE type = \'genre\'')).toBe(6);
    expect(count('SELECT count(*) AS n FROM games WHERE is_released = 0')).toBe(3);
    expect(count('SELECT count(*) AS n FROM user_games WHERE price_paid IS NOT NULL')).toBe(36);
  });
  it('fixture completeness: prices, scores, alerts, playtime and recent events already exist', () => {
    expect(count('SELECT count(*) AS n FROM price_snapshots WHERE deal_score IS NOT NULL')).toBe(480);
    expect(count('SELECT count(DISTINCT snapshot_date) AS n FROM price_snapshots')).toBe(8);
    expect(count('SELECT count(*) AS n FROM playtime_snapshots')).toBe(108);
    expect(count('SELECT count(*) AS n FROM price_alerts')).toBe(6);
    expect(count('SELECT count(DISTINCT is_active) AS n FROM price_alerts')).toBe(2);
    expect(count('SELECT count(*) AS n FROM notifications')).toBe(4);
    expect(count("SELECT count(*) AS n FROM notifications WHERE created_at > unixepoch('now', '-1 day') * 1000")).toBe(4);
    expect(count('SELECT count(*) AS n FROM sync_log')).toBe(0);
  });
  it('includes a wishlisted deal a few cents above its recorded lowest price', () => {
    const { games } = getEnrichedGames({ view: 'wishlist' }, 1, 24, 'fixture-player');
    const nearLow = games.find((game) => game.currentPrice !== undefined && game.historicalLow !== undefined
      && game.currentPrice > game.historicalLow && game.currentPrice - game.historicalLow <= 0.05);
    expect(nearLow, 'a wishlisted game should be a few cents above its recorded low').toBeDefined();
    const low = db.prepare('SELECT min(price_current) AS price FROM price_snapshots WHERE game_id = ?')
      .get(nearLow!.id) as { price: number };
    expect(low.price).toBe(nearLow!.historicalLow);
    expect(nearLow!.isAtHistoricalLow).toBe(false);
  });
  it('fixture completeness: the library has a populated second page and a rich game', () => {
    const first = getEnrichedGames({ view: 'library' }, 1, 24, 'fixture-player');
    const second = getEnrichedGames({ view: 'library' }, 2, 24, 'fixture-player');
    expect(first.total).toBe(36);
    expect(first.games).toHaveLength(24);
    expect(second.games).toHaveLength(12);
    expect(new Set([...first.games, ...second.games].map((game) => game.id)).size).toBe(36);
    const rich = getEnrichedGameById(1, 'fixture-player');
    expect(rich?.title).toBe('Lantern Circuit');
    expect(rich?.description).toContain('clockwork landscape');
    expect(rich?.genres).toEqual(['Adventure', 'Puzzle']);
    expect(rich?.currentPrice).toBe(4);
    expect(rich?.pricePaid).toBe(4);
    expect(rich?.hltbMain).toBe(3);
    expect(rich?.reviewScore).toBe(60);
  });
  it('the fixture account has a real password hash under fixture.invalid', async () => {
    const row = db.prepare('SELECT u.email, a.password FROM user u JOIN account a ON a.user_id = u.id').get() as { email: string; password: string };
    expect(row.email).toBe('player@fixture.invalid');
    expect(await verifyPassword({ hash: row.password, password: fixture.context.password })).toBe(true);
    expect(await verifyPassword({ hash: row.password, password: 'wrong-invented-password' })).toBe(false);
  });
  it('cannot reseed the existing fixture database', async () => {
    await expect(seedFixtures()).rejects.toThrow('Fixture seeding requires a new empty database');
    expect(count('SELECT count(*) AS n FROM games')).toBe(60);
    expect(count('SELECT count(*) AS n FROM sync_log')).toBe(0);
  });
  // A game page's own price fetch and a manual backup record a run; sync is refused at its entry points.
  it('records a run for work that a page asks for', () => {
    expect(() => createSyncLog('itad_history')).not.toThrow();
    expect(count('SELECT count(*) AS n FROM sync_log')).toBe(1);
  });
  it('database entry refuses a missing launcher context', async () => {
    vi.resetModules();
    vi.stubEnv('HOARD_TEST_CONTEXT', undefined);
    try {
      const { getDb: open } = await import('./lib/db');
      expect(() => open()).toThrow('Test mode requires the launcher context');
    } finally {
      vi.stubEnv('HOARD_TEST_CONTEXT', fixture.path);
    }
  });
  it('generates a different secret and password for each launcher run, ignoring supplied credentials', () => {
    const first = launchFixtureRun({ BETTER_AUTH_SECRET: 'outside-invented-secret', HOARD_TEST_PASSWORD: 'outside-invented-password' });
    const second = launchFixtureRun({ BETTER_AUTH_SECRET: 'outside-invented-secret', HOARD_TEST_PASSWORD: 'outside-invented-password' });
    expect(first.result.status, first.result.stderr).toBe(0);
    expect(second.result.status, second.result.stderr).toBe(0);
    const a = JSON.parse(first.result.stdout).context;
    const b = JSON.parse(second.result.stdout).context;
    expect(a.secret).not.toBe(b.secret);
    expect(a.password).not.toBe(b.password);
    expect(a.secret).not.toBe('outside-invented-secret');
    expect(a.password).not.toBe('outside-invented-password');
  });
  it('uses only an optional whole-number port from 1024 to 65535, defaulting to 3100', () => {
    for (const [value, port] of [[undefined, 3100], ['1024', 1024], ['4321', 4321], ['65535', 65535]] as const) {
      const { result } = launchFixtureRun({ HOARD_TEST_PORT: value });
      expect(result.status, result.stderr).toBe(0);
      const { context, env } = JSON.parse(result.stdout);
      expect(context.port).toBe(port);
      expect(context.origin).toBe(`http://127.0.0.1:${port}`);
      expect(env.PORT).toBe(String(port));
      expect(env.BETTER_AUTH_URL).toBe(context.origin);
      expect(env.NEXT_PUBLIC_APP_URL).toBe(context.origin);
      expect(env.TRUSTED_ORIGINS).toBe(context.origin);
    }
    for (const value of ['', '0', '1023', '65536', '-3100', '3100.5', '3.1e3', '0xc1c', ' 3100', '3100 ', 'NaN', 'Infinity', 'text']) {
      const { result, database } = launchFixtureRun({ HOARD_TEST_PORT: value });
      expect(result.status, `invalid port ${JSON.stringify(value)}`).not.toBe(0);
      expect(result.stderr).toContain('HOARD_TEST_PORT must be a whole number from 1024 to 65535');
      expect(existsSync(database)).toBe(false);
    }
  });
});
