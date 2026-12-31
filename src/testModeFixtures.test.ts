import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { verifyPassword } from 'better-auth/crypto';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedFixtures } from '../scripts/seed';
import { prepareFixtureRun } from '../scripts/test-mode.mjs';
import { fixtureContext } from '../test/test-mode-context';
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
  it('cannot reseed or admit sync work into the existing fixture database', async () => {
    await expect(seedFixtures()).rejects.toThrow('Fixture seeding requires a new empty database');
    expect(() => createSyncLog('fixture')).toThrow('Sync admission is unavailable in test mode');
    expect(count('SELECT count(*) AS n FROM games')).toBe(60);
    expect(count('SELECT count(*) AS n FROM sync_log')).toBe(0);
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
    vi.stubEnv('BETTER_AUTH_SECRET', 'outside-invented-secret');
    vi.stubEnv('HOARD_TEST_PASSWORD', 'outside-invented-password');
    const runs = realpathSync(mkdtempSync(join(tmpdir(), 'hoard-launch-unit-')));
    vi.stubEnv('HOARD_TEST_DB', join(runs, 'one', 'fixture.db'));
    const first = prepareFixtureRun();
    vi.stubEnv('HOARD_TEST_DB', join(runs, 'two', 'fixture.db'));
    const second = prepareFixtureRun();
    expect(first.context.secret).not.toBe(second.context.secret);
    expect(first.context.password).not.toBe(second.context.password);
    expect(first.context.secret).not.toBe('outside-invented-secret');
    expect(first.context.password).not.toBe('outside-invented-password');
    vi.stubEnv('BETTER_AUTH_SECRET', fixture.context.secret);
    vi.stubEnv('HOARD_TEST_DB', fixture.context.database);
  });
});
