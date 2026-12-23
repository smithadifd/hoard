import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { createTestDb, seedGame, seedPriceSnapshot, seedUserGame } from '../db/test-helpers';
import type { TestDb } from '../db/test-helpers';
import { games, priceSnapshots } from '../db/schema';
import type { ITADHistoryEntry } from '../itad/types';

// Real queries, price check, history job and page-open route on an in-memory database;
// only the provider, config, auth and the chained jobs are faked.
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

const getOverview = vi.fn();
const lookupBySteamAppIds = vi.fn();
const lookupBySteamAppId = vi.fn();
const getPriceHistory = vi.fn();
vi.mock('../itad/client', async () => ({
  ...(await vi.importActual<typeof import('../itad/client')>('../itad/client')),
  getITADClient: () => ({ getOverview, lookupBySteamAppIds, lookupBySteamAppId, getPriceHistory }),
  getAndResetItadApiCalls: () => 0,
}));

import { POST } from '@/app/api/games/[id]/prices/ensure-history/route';
import { bulkUpdateGameItadIds } from '../db/queries';
import { syncPriceHistoryBackfill } from './price-history-backfill';
import { syncPrices } from './prices';

const TITLE = 'Made-up Game';
const NEW_TITLE = 'Made-up Game Redux';
const OLD = 'old-entry';
const NEW = 'new-entry';
const LIVE = 'live-entry';
const APP_ID = 4242;
const STAMP = new Date('2025-01-01T05:00:00Z');
const LAUNCH_DAY = '2024-03-01';

const usd = (amount: number) => ({ amount, amountInt: Math.round(amount * 100), currency: 'USD' });
const event = (day: string, price: number): ITADHistoryEntry => ({
  timestamp: `${day}T00:00:00Z`,
  shop: { id: 61, name: 'Steam' },
  deal: { price: usd(price), regular: usd(20), cut: 0 },
});

/** What ITAD's lookup answers for the game under test. */
let answer: { id: string; title: string };
let history: Record<string, ITADHistoryEntry[]>;
let gameId: number;
let anchorId: number;
let log: MockInstance<typeof console.log>;

/** A game released on 1 March 2024 whose first stored price is one day later. */
function follow(steamAppId: number, title: string, itadGameId: string) {
  const id = seedGame(db, {
    steamAppId,
    title,
    itadGameId,
    releaseDate: 'Mar 1, 2024',
    isReleased: true,
    priceHistoryBackfilledAt: STAMP,
    priceHistoryMissCount: 0,
  });
  seedUserGame(db, id, { isWishlisted: true });
  seedPriceSnapshot(db, id, { store: 'Steam', snapshotDate: '2024-03-02' });
  return id;
}

const row = (id: number) =>
  db
    .select({
      title: games.title,
      link: games.itadGameId,
      stamp: games.priceHistoryBackfilledAt,
      misses: games.priceHistoryMissCount,
    })
    .from(games)
    .where(eq(games.id, id))
    .get();
const storedDays = (id: number) =>
  db
    .select({ day: priceSnapshots.snapshotDate })
    .from(priceSnapshots)
    .where(eq(priceSnapshots.gameId, id))
    .all()
    .map((s) => s.day);
const historyAsked = () => getPriceHistory.mock.calls.map(([id]) => id);
const relinkLines = () =>
  log.mock.calls.map((call: unknown[]) => String(call[0])).filter((line: string) => line.startsWith('[ItadRelink]'));
const priceCheck = () => syncPrices(undefined, undefined, 'default');

async function historyJob() {
  const run = syncPriceHistoryBackfill();
  await vi.runAllTimersAsync();
  return run;
}

async function openPage(id: number) {
  const res = await POST(
    new Request(`http://localhost/api/games/${id}/prices/ensure-history`, { method: 'POST' }),
    { params: Promise.resolve({ id: String(id) }) },
  );
  return (await res.json()).data;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
  vi.setSystemTime(new Date('2026-06-20T05:00:00Z'));
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db = createTestDb();
  gameId = follow(APP_ID, TITLE, OLD);
  anchorId = follow(5555, 'Anchor Game', LIVE);

  answer = { id: NEW, title: TITLE };
  history = { [NEW]: [event(LAUNCH_DAY, 20), event('2024-04-01', 15)] };

  getOverview.mockImplementation(async (ids: string[]) =>
    ids
      .filter((id) => id === NEW || id === LIVE)
      .map((id) => ({
        id,
        current: { price: usd(15), regular: usd(20), cut: 25, shop: { id: 61, name: 'Steam' } },
        urls: {},
      })),
  );
  lookupBySteamAppIds.mockImplementation(
    async (_appIds: number[], _onProgress?: unknown, _signal?: unknown, titles?: Map<number, string>) => {
      titles?.set(APP_ID, answer.title);
      return new Map([[APP_ID, answer.id]]);
    },
  );
  lookupBySteamAppId.mockImplementation(async () => ({ found: true, game: { ...answer } }));
  getPriceHistory.mockImplementation(async (id: string) => history[id] ?? []);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a game whose price link was replaced', () => {
  it('is fetched by the next history job', async () => {
    await priceCheck();
    expect(row(gameId)?.link).toBe(NEW);

    await historyJob();

    expect(historyAsked()).toEqual([NEW]);
    expect(storedDays(gameId)).toContain(LAUNCH_DAY);
    expect(row(gameId)?.stamp).not.toBeNull();
  });

  it('is fetched by opening its page', async () => {
    await priceCheck();

    const reply = await openPage(gameId);

    expect(reply.status).toBe('backfilled');
    expect(historyAsked()).toEqual([NEW]);
    expect(storedDays(gameId)).toContain(LAUNCH_DAY);
  });

  it('is fetched although the old link had been given up on', async () => {
    db.update(games).set({ priceHistoryMissCount: 3 }).where(eq(games.id, gameId)).run();
    await priceCheck();

    await historyJob();

    expect(historyAsked()).toEqual([NEW]);
    expect(row(gameId)?.misses).toBe(0);
  });

  it('is tried once, not every night, when the new link has no history', async () => {
    history = {};
    await priceCheck();

    await historyJob();
    vi.setSystemTime(new Date('2026-06-21T05:00:00Z'));
    await historyJob();

    expect(historyAsked()).toEqual([NEW]);
    expect(row(gameId)?.stamp).not.toBeNull();
  });

  it('keeps its title in Hoard and gets its history when ITAD has another title for it', async () => {
    answer = { id: NEW, title: NEW_TITLE };

    await priceCheck();
    await historyJob();

    expect(row(gameId)).toMatchObject({ title: TITLE, link: NEW });
    expect(storedDays(gameId)).toContain(LAUNCH_DAY);
  });
});

describe('a game that kept its link', () => {
  it('keeps its stamp and is left alone when another game was relinked', async () => {
    await priceCheck();
    await historyJob();

    expect(row(anchorId)?.stamp).toEqual(STAMP);
    expect(historyAsked()).not.toContain(LIVE);
  });

  it('keeps its stamp and is left alone when the lookup gives the same link', async () => {
    answer = { id: OLD, title: TITLE };

    await priceCheck();
    await historyJob();

    expect(row(gameId)?.stamp).toEqual(STAMP);
    expect(historyAsked()).toEqual([]);
  });

  it('keeps its stamp and miss count when the same link is written again', () => {
    db.update(games).set({ priceHistoryMissCount: 2 }).where(eq(games.id, gameId)).run();

    bulkUpdateGameItadIds([{ steamAppId: APP_ID, itadGameId: OLD }]);

    expect(row(gameId)).toMatchObject({ link: OLD, stamp: STAMP, misses: 2 });
  });

  it('keeps link, stamp and miss count when the new link cannot be saved', async () => {
    db.update(games).set({ priceHistoryMissCount: 2 }).where(eq(games.id, gameId)).run();
    db.run(sql.raw("CREATE TRIGGER refuse_link BEFORE UPDATE OF itad_game_id ON games BEGIN SELECT RAISE(ABORT, 'refused'); END"));

    await priceCheck();

    expect(row(gameId)).toMatchObject({ link: OLD, stamp: STAMP, misses: 2 });
  });
});

describe('a link replaced around a history fetch', () => {
  const callers = {
    'history job': () => historyJob(),
    'page open': () => openPage(gameId),
  };
  const names = ['history job', 'page open'] as const;
  const makeDue = (id: number) =>
    db.update(games).set({ priceHistoryBackfilledAt: null }).where(eq(games.id, id)).run();
  const replaceLink = () => bulkUpdateGameItadIds([{ steamAppId: APP_ID, itadGameId: NEW }]);

  /** The price check replaces the link while the old one is being asked for. */
  function replaceDuringFetchOf(link: string, outcome: 'answers' | 'fails') {
    history[link] = [event('2024-03-02', 20)];
    getPriceHistory.mockImplementation(async (id: string) => {
      if (id === link) {
        replaceLink();
        if (outcome === 'fails') throw new Error('ITAD API error: 429 Too Many Requests');
      }
      return history[id] ?? [];
    });
  }

  it.each(names)('gets no stamp from the old link, and is fetched by the next job: %s', async (caller) => {
    makeDue(gameId);
    replaceDuringFetchOf(OLD, 'answers');

    await callers[caller]();
    expect(row(gameId)).toMatchObject({ link: NEW, stamp: null, misses: 0 });

    await historyJob();
    expect(historyAsked()).toEqual([OLD, NEW]);
    expect(row(gameId)?.stamp).not.toBeNull();
  });

  it.each(names)('counts no miss from the old link, and is fetched by the next job: %s', async (caller) => {
    makeDue(gameId);
    replaceDuringFetchOf(OLD, 'fails');

    await callers[caller]();
    expect(row(gameId)).toMatchObject({ link: NEW, stamp: null, misses: 0 });

    await historyJob();
    expect(historyAsked()).toEqual([OLD, NEW]);
    expect(row(gameId)?.stamp).not.toBeNull();
  });

  it.each(names)('stamps the new link when the fetch itself replaced it: %s', async (caller) => {
    makeDue(gameId);

    await callers[caller]();

    expect(historyAsked()).toEqual([OLD, NEW]);
    expect(row(gameId)?.link).toBe(NEW);
    expect(row(gameId)?.stamp).not.toBeNull();
  });

  it.each(names)('counts a failure of the new link when the fetch itself replaced it: %s', async (caller) => {
    makeDue(gameId);
    getPriceHistory.mockImplementation(async (id: string) => {
      if (id === NEW) throw new Error('ITAD API error: 429 Too Many Requests');
      return [];
    });

    await callers[caller]();

    expect(row(gameId)).toMatchObject({ link: NEW, misses: 1 });
  });

  it('stamps a game whose link was replaced after the job picked it', async () => {
    makeDue(gameId);
    // The job takes the game with more reviews first.
    makeDue(anchorId);
    db.update(games).set({ reviewCount: 500 }).where(eq(games.id, anchorId)).run();
    replaceDuringFetchOf(LIVE, 'answers');

    await historyJob();

    expect(historyAsked()).toEqual([LIVE, NEW]);
    expect(row(gameId)?.stamp).not.toBeNull();
  });
});

describe('the relink log line', () => {
  const line = `[ItadRelink] "${TITLE}" (Steam app ${APP_ID}): ITAD id ${OLD} replaced by ${NEW}`;
  const titles = `; title in Hoard "${TITLE}", at IsThereAnyDeal "${NEW_TITLE}"`;
  const callers = {
    'price check': priceCheck,
    'history job': () => {
      db.update(games).set({ priceHistoryBackfilledAt: null }).where(eq(games.id, gameId)).run();
      return historyJob();
    },
  };

  it.each(['price check', 'history job'] as const)('has no titles when they match: %s', async (caller) => {
    await callers[caller]();

    expect(relinkLines()).toEqual([line]);
  });

  it.each(['price check', 'history job'] as const)('has both titles when they differ: %s', async (caller) => {
    answer = { id: NEW, title: NEW_TITLE };

    await callers[caller]();

    expect(relinkLines()).toEqual([line + titles]);
  });
});
