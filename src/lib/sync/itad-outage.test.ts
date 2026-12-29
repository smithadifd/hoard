import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desc, eq } from 'drizzle-orm';
import { createTestDb, seedGame, seedUserGame } from '../db/test-helpers';
import type { TestDb } from '../db/test-helpers';
import { games, syncLog } from '../db/schema';

// What an ITAD outage leaves behind. The real client, history job, price check, both history
// routes and queries on an in-memory database; every reply of ITAD is made up here.
let db: TestDb;
vi.mock('@/lib/db/index', async () => ({
  getDb: () => db,
  schema: await vi.importActual('@/lib/db/schema'),
}));
vi.mock('../config', async () => ({
  ...(await vi.importActual<typeof import('../config')>('../config')),
  getEffectiveConfig: () => ({ itadApiKey: 'test-key' }),
}));
vi.mock('@/lib/auth-helpers', () => ({
  requireUserIdFromRequest: vi.fn().mockResolvedValue('default'),
}));
vi.mock('./alerts', () => ({ checkPriceAlerts: vi.fn() }));
vi.mock('./releases', () => ({ checkReleaseStatus: vi.fn() }));

import { POST as openPageRoute } from '@/app/api/games/[id]/prices/ensure-history/route';
import { POST as buttonRoute } from '@/app/api/games/[id]/prices/history/route';
import { readMissReason } from './price-check-reasons';
import { syncPriceHistoryBackfill } from './price-history-backfill';
import { syncPrices } from './prices';

type Reply = () => Response;
const json = (body: unknown): Reply => () => Response.json(body);
const OUTAGES: Array<[string, Reply]> = [
  ['a 500', () => new Response('', { status: 500, statusText: 'Server Error' })],
  ['a 404', () => new Response('', { status: 404, statusText: 'Not Found' })],
  ['a network error', () => { throw new TypeError('fetch failed'); }],
  ['a page that is not JSON', () => new Response('<html>')],
];
const UNKNOWN = json({ found: false });
const event = {
  timestamp: '2025-01-01T00:00:00Z',
  shop: { id: 61, name: 'Steam' },
  deal: { price: { amount: 10, currency: 'USD' }, regular: { amount: 20, currency: 'USD' }, cut: 50 },
};

let lookup: Reply;
let history: Reply;
let gameId: number;

function addGame(itadGameId: string | null) {
  gameId = seedGame(db, { steamAppId: 4242, title: 'Made-up Game', itadGameId, isReleased: true });
  seedUserGame(db, gameId, { isWishlisted: true });
}
const state = () =>
  db
    .select({ link: games.itadGameId, stamp: games.priceHistoryBackfilledAt, misses: games.priceHistoryMissCount })
    .from(games).where(eq(games.id, gameId)).get();
const lastRun = (source: string) =>
  db.select({ status: syncLog.status }).from(syncLog).where(eq(syncLog.source, source)).orderBy(desc(syncLog.id)).get()?.status;
const request = (route: typeof buttonRoute) =>
  route(
    new Request(`http://localhost/api/games/${gameId}/prices`, { method: 'POST' }),
    { params: Promise.resolve({ id: String(gameId) }) },
  );
const openPage = async () => (await (await request(openPageRoute)).json()).data;
async function historyJob() {
  const run = syncPriceHistoryBackfill();
  await vi.runAllTimersAsync();
  return run;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db = createTestDb();
  history = json([]);
  vi.stubGlobal('fetch', async (url: string) => {
    const { pathname } = new URL(url);
    if (pathname === '/games/lookup/v1') return lookup();
    if (pathname === '/games/history/v2') return history();
    throw new Error(`Unexpected request: ${pathname}`);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(OUTAGES)('when the lookup ends in %s', (_case, reply) => {
  beforeEach(() => { lookup = reply; });

  it('a game without a link is asked for again on every page open, until ITAD answers', async () => {
    addGame(null);
    for (let open = 0; open < 4; open++) {
      expect(await openPage()).toEqual({ status: 'lookup-failed', itadLinked: false, missCount: 0 });
    }
    expect(state()).toEqual({ link: null, stamp: null, misses: 0 });

    lookup = json({ found: true, game: { id: 'made-up-entry' } });
    history = json([event]);
    expect(await openPage()).toMatchObject({ status: 'backfilled', inserted: 1 });
  });

  it('a linked game without history is neither stamped nor counted by the night job', async () => {
    addGame('stored-entry');

    expect((await historyJob()).stats).toMatchObject({ attempted: 1, succeeded: 0, failed: 1 });

    expect(state()).toEqual({ link: 'stored-entry', stamp: null, misses: 0 });
    expect(lastRun('itad_history')).toBe('error');
  });

  it.each([['opening the page', openPageRoute], ['the button', buttonRoute]])(
    'nor by %s, which is an error of the server and not of the user',
    async (_caller, route) => {
      addGame('stored-entry');

      expect((await request(route)).status).toBe(500);

      expect(state()).toEqual({ link: 'stored-entry', stamp: null, misses: 0 });
    },
  );

  it('the price check gives it as the reason and is logged as partial', async () => {
    addGame(null);

    const { stats } = await syncPrices(undefined, undefined, 'default');

    expect(stats).toEqual({ attempted: 1, succeeded: 0, failed: 1, skipped: 0 });
    expect(readMissReason(gameId, undefined)).toBe('failedLookup');
    expect(lastRun('itad_prices')).toBe('partial');
  });
});

describe('when ITAD answers that it does not know the game', () => {
  beforeEach(() => { lookup = UNKNOWN; });

  it('each page open counts a miss, and after three it stops asking', async () => {
    addGame(null);
    const statuses = [];
    for (let open = 0; open < 4; open++) statuses.push((await openPage()).status);

    expect(statuses).toEqual(['no-itad-link', 'no-itad-link', 'no-itad-link', 'already-backfilled']);
    expect(state()).toMatchObject({ misses: 3, stamp: expect.any(Date) });
  });

  it('the night job stamps a linked game that has no history', async () => {
    addGame('stored-entry');

    expect((await historyJob()).stats).toMatchObject({ succeeded: 1, failed: 0 });

    expect(state()).toMatchObject({ misses: 0, stamp: expect.any(Date) });
  });

  it('the price check says so and is logged as a success', async () => {
    addGame(null);

    const { stats } = await syncPrices(undefined, undefined, 'default');

    expect(stats).toEqual({ attempted: 0, succeeded: 0, failed: 0, skipped: 0 });
    expect(readMissReason(gameId, undefined)).toBe('noId');
    expect(lastRun('itad_prices')).toBe('success');
  });
});
