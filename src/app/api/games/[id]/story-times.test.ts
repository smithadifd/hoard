import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, seedGame, seedUserGame } from '@/lib/db/test-helpers';
import type { TestDb } from '@/lib/db/test-helpers';
import { games, userGames } from '@/lib/db/schema';

let db: TestDb;
vi.mock('@/lib/db/index', async () => ({
  getDb: () => db,
  schema: await vi.importActual('@/lib/db/schema'),
}));
vi.mock('@/lib/auth-helpers', () => ({ requireUserIdFromRequest: async () => 'default' }));
vi.mock('@/lib/onboarding/milestones', () => ({ milestones: {} }));
const { steam, hltb } = vi.hoisted(() => ({
  steam: { getAppDetails: vi.fn(), getReviewSummary: vi.fn(), readReviewPlaytimes: vi.fn() },
  hltb: vi.fn(),
}));
vi.mock('@/lib/steam/client', () => ({ getSteamClient: () => steam }));
vi.mock('@/lib/hltb/client', () => ({ getHLTBClient: () => ({ search: hltb }) }));

import { POST as refresh } from './refresh/route';
import { POST as lookup } from '../lookup/route';
import { GET, PATCH } from './route';
import { getGamesForHltbSync, getGamesForTriage } from '@/lib/db/queries';

const old = '2024-01-02T03:04:05.000Z';
const fields = { hltbId: 42, hltbMain: 8, hltbMainExtra: 12, hltbCompletionist: 20, hltbLastUpdated: old, hltbManual: false, hltbMissCount: 9 };
function read(id: number) { return db.select().from(games).where(eq(games.id, id)).get()!; }
function params(id: number) { return { params: Promise.resolve({ id: String(id) }) }; }
function request(body: unknown) { return new Request('http://localhost/api/games/1', { method: 'PATCH', body: JSON.stringify(body) }); }
function seed() {
  const id = seedGame(db, { steamAppId: 1, title: 'Stored game' });
  db.update(games).set(fields).where(eq(games.id, id)).run();
  seedUserGame(db, id, { isWishlisted: true, playtimeSource: 'hltb' });
  return id;
}

beforeEach(() => {
  db = createTestDb();
  vi.clearAllMocks();
  steam.getAppDetails.mockResolvedValue(null);
  steam.getReviewSummary.mockResolvedValue(null);
  steam.readReviewPlaytimes.mockResolvedValue({ status: 'complete', playtimes: Array.from({ length: 40 }, () => 300) });
  hltb.mockResolvedValue({ id: '99', similarity: 1, gameplayMain: 100, gameplayMainExtra: 200, gameplayCompletionist: 300 });
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected outbound request'); }));
});
afterEach(() => vi.unstubAllGlobals());

describe('cached and manual story time persistence', () => {
  it.each([
    ['cached', { hltbManual: false }],
    ['manual', { hltbManual: true }],
    ['missing with old misses', { hltbId: null, hltbMain: null, hltbMainExtra: null, hltbCompletionist: null }],
    ['excluded', { hltbMain: null, hltbMainExtra: null, hltbCompletionist: null, hltbManual: true }],
    ['extras only', { hltbMain: null }],
  ])('preserves %s across lookup, refresh and reload without HLTB', async (_state, overrides) => {
    const id = seed();
    db.update(games).set(overrides).where(eq(games.id, id)).run();
    const before = read(id);
    expect((await lookup(request({ steamAppId: 1 }))).status).toBe(200);
    expect((await refresh(request({}), params(id))).status).toBe(200);
    const response = await GET(new Request('http://localhost/api/games/1'), params(id));
    expect(response.status).toBe(200);
    const reloaded = (await response.json()).data;
    for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
      expect(read(id)[key], key).toBe(before[key]);
      if (key !== 'hltbId') expect(reloaded[key] ?? null, key).toBe(before[key]);
    }
    expect(db.select().from(userGames).get()!.playtimeSource).toBe('hltb');
    expect(hltb).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps a new lookup unknown after Steam refresh instead of inventing story hours', async () => {
    steam.getAppDetails.mockResolvedValue({ name: 'New game', release_date: { coming_soon: false, date: 'Jan 1, 2020' } });
    const body = await (await lookup(request({ steamAppId: 2 }))).json();
    const id = body.data.id;
    await refresh(request({}), params(id));
    expect(read(id)).toMatchObject({ hltbMain: null, hltbMainExtra: null, hltbCompletionist: null, hltbLastUpdated: null, hltbManual: false, hltbMissCount: 0, steamPlaytimeMedian: 5 });
    expect(hltb).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('edits and clears individual fields, then all fields, through the manual API', async () => {
    const id = seed();
    expect((await PATCH(request({ hltbMain: 6.5, hltbMainExtra: null, hltbCompletionist: 25 }), params(id))).status).toBe(200);
    expect(read(id)).toMatchObject({ hltbId: 42, hltbMain: 6.5, hltbMainExtra: null, hltbCompletionist: 25, hltbManual: true });
    expect((await PATCH(request({ hltbMain: 7 }), params(id))).status).toBe(200);
    expect(read(id)).toMatchObject({ hltbMain: 7, hltbMainExtra: null, hltbCompletionist: 25 });
    expect((await PATCH(request({ hltbMain: null, hltbMainExtra: null, hltbCompletionist: null }), params(id))).status).toBe(200);
    const reloaded = (await (await GET(new Request('http://localhost/api/games/1'), params(id))).json()).data;
    expect(reloaded.hltbMain).toBeUndefined();
    expect(read(id)).toMatchObject({ hltbId: 42, hltbMain: null, hltbMainExtra: null, hltbCompletionist: null, hltbManual: false, hltbLastUpdated: null });
  });

  it.each(['hltbMain', 'hltbMainExtra', 'hltbCompletionist'] as const)(
    'resumes scheduled enrichment after clearing the last populated %s',
    async (field) => {
      const id = seed();
      db.update(games).set({
        hltbMain: null, hltbMainExtra: null, hltbCompletionist: null,
        [field]: 8, hltbManual: true, hltbMissCount: 0,
      }).where(eq(games.id, id)).run();

      expect((await PATCH(request({ [field]: null }), params(id))).status).toBe(200);
      expect(read(id)).toMatchObject({
        hltbId: 42, hltbMain: null, hltbMainExtra: null, hltbCompletionist: null,
        hltbManual: false, hltbLastUpdated: null,
      });
      const reloaded = (await (await GET(new Request('http://localhost/api/games/1'), params(id))).json()).data;
      expect(reloaded.hltbManual).toBe(false);
      expect(getGamesForHltbSync().map(game => game.id)).toContain(id);
    },
  );

  it('resumes scheduled enrichment after explicitly clearing all three durations', async () => {
    const id = seed();
    db.update(games).set({ hltbManual: true, hltbMissCount: 0 }).where(eq(games.id, id)).run();

    expect((await PATCH(request({ hltbMain: null, hltbMainExtra: null, hltbCompletionist: null }), params(id))).status).toBe(200);
    expect(read(id)).toMatchObject({
      hltbId: 42, hltbMain: null, hltbMainExtra: null, hltbCompletionist: null,
      hltbManual: false, hltbLastUpdated: null,
    });
    expect(getGamesForHltbSync().map(game => game.id)).toContain(id);
  });

  it('keeps omitted durations manual after a partial clear leaves other values', async () => {
    const id = seed();

    expect((await PATCH(request({ hltbMain: null }), params(id))).status).toBe(200);
    expect(read(id)).toMatchObject({
      hltbId: 42, hltbMain: null, hltbMainExtra: 12, hltbCompletionist: 20,
      hltbManual: true,
    });
    expect(read(id).hltbLastUpdated).not.toBeNull();
    expect(read(id).hltbLastUpdated).not.toBe(old);
    const reloaded = (await (await GET(new Request('http://localhost/api/games/1'), params(id))).json()).data;
    expect(reloaded).toMatchObject({ hltbMainExtra: 12, hltbCompletionist: 20, hltbManual: true });
    expect(getGamesForHltbSync().map(game => game.id)).not.toContain(id);
  });

  it('passes cached extras and completionist times to triage independently of missing main time', () => {
    const id = seed();
    db.update(games).set({ hltbMain: null }).where(eq(games.id, id)).run();
    expect(getGamesForTriage('missing-hltb', 'default')[0]).toMatchObject({ hltbMain: null, hltbMainExtra: 12, hltbCompletionist: 20, hltbManual: false });
  });

  it.each([-1, 10001])('rejects invalid manual hours %s without changing stored times', async (hours) => {
    const id = seed();
    const before = read(id);
    const response = await PATCH(request({ hltbMain: hours }), params(id));
    expect(response.status).toBe(400);
    expect(read(id)).toEqual(before);
  });
});
