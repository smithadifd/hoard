import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { createTestDb, seedGame, seedPriceSnapshot, seedSetting, seedUserGame } from '../db/test-helpers';
import type { TestDb } from '../db/test-helpers';
import { games, priceSnapshots, settings, syncLog } from '../db/schema';

// Real queries on an in-memory database; only the provider and the chained jobs are faked.
let db: TestDb;
vi.mock('@/lib/db/index', async () => ({
  getDb: () => db,
  schema: await vi.importActual('@/lib/db/schema'),
}));
vi.mock('../config', async () => ({
  ...(await vi.importActual<typeof import('../config')>('../config')),
  getEffectiveConfig: () => ({ itadApiKey: 'test-key' }),
}));
vi.mock('./alerts', () => ({ checkPriceAlerts: vi.fn() }));
vi.mock('./releases', () => ({ checkReleaseStatus: vi.fn() }));

const getOverview = vi.fn();
const lookupBySteamAppIds = vi.fn();
vi.mock('../itad/client', () => ({
  getITADClient: () => ({ getOverview, lookupBySteamAppIds }),
  getAndResetItadApiCalls: () => 0,
}));

import { checkPriceAlerts } from './alerts';
import { syncPrices } from './prices';
import { checkReleaseStatus } from './releases';

const usd = (amount: number) => ({ amount, currency: 'USD' });
const priced = (id: string) => ({
  id,
  current: { price: usd(15), regular: usd(20), cut: 25, shop: { id: 61, name: 'Steam' } },
  urls: {},
});
const foreign = (id: string) => ({
  id,
  current: { price: { amount: 12, currency: 'GBP' }, regular: { amount: 16, currency: 'GBP' }, cut: 25, shop: { id: 62, name: 'Elsewhere' } },
  urls: {},
});

/** Ids ITAD prices in USD, ids it prices in another currency, ids in a failed batch. */
let known: Set<string>;
let foreignIds: Set<string>;
let brokenIds: Set<string>;
/** Steam app ids whose lookup fails; ITAD knows no other game, unless a test says so. */
let failingLookups: Set<number>;
let nextAppId: number;
let log: MockInstance<typeof console.log>;

function follow(title: string, itadGameId: string | null) {
  const steamAppId = nextAppId++;
  const id = seedGame(db, { steamAppId, title, itadGameId, isReleased: true });
  seedUserGame(db, id, { isWishlisted: true });
  return { id, steamAppId };
}

const link = (id: number) => db.select({ link: games.itadGameId }).from(games).where(eq(games.id, id)).get()?.link;
const days = (id: number) =>
  db.select({ day: priceSnapshots.snapshotDate }).from(priceSnapshots).where(eq(priceSnapshots.gameId, id)).all().length;
const lines = (prefix: string): string[] =>
  log.mock.calls.map((call: unknown[]) => String(call[0])).filter((line: string) => line.startsWith(prefix));
const missLines = () => lines('[PriceSync] Without a price:');
const lookedUp = () => lookupBySteamAppIds.mock.calls.map(([ids]) => ids);
const run = () => syncPrices(undefined, undefined, 'default');

function refuseSnapshotsFor(gameId: number) {
  db.run(sql.raw(
    `CREATE TRIGGER refuse_snapshot BEFORE INSERT ON price_snapshots WHEN NEW.game_id = ${gameId} BEGIN SELECT RAISE(ABORT, 'refused'); END`,
  ));
}

beforeEach(() => {
  vi.resetAllMocks();
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db = createTestDb();
  nextAppId = 4242;
  known = new Set(['live-entry', 'current-entry']);
  foreignIds = new Set();
  brokenIds = new Set();
  failingLookups = new Set();
  getOverview.mockImplementation(async (ids: string[], _country?: string, onFailedBatch?: (failed: string[]) => void) => {
    const lost = ids.filter((id) => brokenIds.has(id));
    if (lost.length > 0) onFailedBatch?.(lost);
    return ids.flatMap((id) => {
      if (known.has(id)) return [priced(id)];
      return foreignIds.has(id) ? [foreign(id)] : [];
    });
  });
  lookupBySteamAppIds.mockImplementation(async (ids: number[], _progress, _signal, _titles, onFailedLookup) => {
    for (const id of ids) if (failingLookups.has(id)) onFailedLookup?.(id);
    return new Map();
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a followed game whose stored id ITAD no longer answers for', () => {
  let dead: { id: number; steamAppId: number };
  let live: { id: number; steamAppId: number };

  beforeEach(() => {
    // One old price, then nothing.
    dead = follow('Renamed Game', 'old-entry');
    live = follow('Ordinary Game', 'live-entry');
    for (const { id } of [dead, live]) seedPriceSnapshot(db, id, { snapshotDate: '2024-01-01' });
  });

  const lookupAnswers = (itadId: string) =>
    lookupBySteamAppIds.mockResolvedValue(new Map([[dead.steamAppId, itadId]]));

  it('is linked again and priced in the same run, with the old id in the log', async () => {
    lookupAnswers('current-entry');

    const { stats } = await run();

    // Only the unanswered game is looked up.
    expect(lookedUp()).toEqual([[dead.steamAppId]]);
    expect(link(dead.id)).toBe('current-entry');
    expect(days(dead.id)).toBe(2);
    expect(days(live.id)).toBe(2);
    expect(stats).toEqual({ attempted: 2, succeeded: 2, failed: 0, skipped: 0 });
    expect(lines('[ItadRelink]')).toEqual([
      `[ItadRelink] "Renamed Game" (Steam app ${dead.steamAppId}): ITAD id old-entry replaced by current-entry`,
    ]);
  });

  it('keeps its stored id and is counted when the lookup finds nothing', async () => {
    const { stats } = await run();

    expect(link(dead.id)).toBe('old-entry');
    expect(stats).toEqual({ attempted: 2, succeeded: 1, failed: 0, skipped: 1 });
  });

  it('keeps its stored id and stays "no answer" when the lookup fails, with the number in the log', async () => {
    failingLookups.add(dead.steamAppId);

    const { stats } = await run();

    expect(link(dead.id)).toBe('old-entry');
    expect(stats).toEqual({ attempted: 2, succeeded: 1, failed: 0, skipped: 1 });
    expect(missLines()[0]).toContain('no answer 1: "Renamed Game"');
    expect(log).toHaveBeenCalledWith('[PriceSync] 1 of 1 lookups of unanswered games failed');
  });

  it('keeps its stored id when another game holds the id the lookup returns', async () => {
    const holder = seedGame(db, { steamAppId: 9999, title: 'Unfollowed Holder', itadGameId: 'current-entry' });
    lookupAnswers('current-entry');

    const { stats } = await run();

    expect(link(dead.id)).toBe('old-entry');
    expect(link(holder)).toBe('current-entry');
    expect(stats).toEqual({ attempted: 2, succeeded: 1, failed: 0, skipped: 1 });
  });

  it('is not asked for again when the lookup returns the stored id', async () => {
    lookupAnswers('old-entry');

    await run();

    expect(getOverview).toHaveBeenCalledTimes(1);
    expect(lines('[ItadRelink]')).toEqual([]);
  });

  it('keeps its stored id when the new id cannot be saved', async () => {
    db.run(sql.raw("CREATE TRIGGER refuse_link BEFORE UPDATE OF itad_game_id ON games BEGIN SELECT RAISE(ABORT, 'refused'); END"));
    lookupAnswers('current-entry');

    const { stats } = await run();

    expect(link(dead.id)).toBe('old-entry');
    expect(stats).toEqual({ attempted: 2, succeeded: 1, failed: 0, skipped: 1 });
  });

  it('is looked up only once when the new id gets no answer either', async () => {
    lookupAnswers('silent-entry');

    const { stats } = await run();

    expect(lookupBySteamAppIds).toHaveBeenCalledTimes(1);
    expect(getOverview).toHaveBeenCalledTimes(2);
    expect(link(dead.id)).toBe('silent-entry');
    expect(stats).toEqual({ attempted: 2, succeeded: 1, failed: 0, skipped: 1 });
  });

  it('gives a new id to one game only when the lookup returns it for two', async () => {
    const second = follow('Second Renamed Game', 'older-entry');
    lookupBySteamAppIds.mockResolvedValue(
      new Map([[dead.steamAppId, 'current-entry'], [second.steamAppId, 'current-entry']]),
    );

    await run();

    expect([link(dead.id), link(second.id)].filter((id) => id === 'current-entry')).toHaveLength(1);
  });

  it('is not looked up when ITAD answered for no game at all', async () => {
    known = new Set();
    lookupAnswers('current-entry');

    const { stats } = await run();

    expect(lookupBySteamAppIds).not.toHaveBeenCalled();
    expect(link(dead.id)).toBe('old-entry');
    expect(stats).toEqual({ attempted: 2, succeeded: 0, failed: 0, skipped: 2 });
  });

  it('is not looked up when its batch failed', async () => {
    brokenIds = new Set(['old-entry']);
    lookupAnswers('current-entry');

    const { stats } = await run();

    expect(lookupBySteamAppIds).not.toHaveBeenCalled();
    expect(link(dead.id)).toBe('old-entry');
    expect(stats).toEqual({ attempted: 2, succeeded: 1, failed: 1, skipped: 0 });
  });

  it('is looked up only after the prices of the other games are stored', async () => {
    let storedBefore = 0;
    lookupBySteamAppIds.mockImplementation(async () => {
      storedBefore = days(live.id);
      return new Map();
    });

    await run();

    expect(storedBefore).toBe(2);
  });

  it('counts as no answer when the lookup is refused, and the run goes on', async () => {
    lookupBySteamAppIds.mockRejectedValue(new Error('ITAD API error: 403 Forbidden'));

    const { stats } = await run();

    expect(stats).toEqual({ attempted: 2, succeeded: 1, failed: 0, skipped: 1 });
    expect(missLines()[0]).toContain('no answer 1: "Renamed Game"');
    expect(link(dead.id)).toBe('old-entry');
    expect(days(live.id)).toBe(2);
    expect(console.error).toHaveBeenCalledWith(
      '[PriceSync] Could not finish looking up unanswered games:', expect.any(Error),
    );
    expect(checkPriceAlerts).toHaveBeenCalledTimes(1);
    expect(checkReleaseStatus).toHaveBeenCalledTimes(1);
  });

  it('counts as failed batch when it is linked again and the second price request is refused', async () => {
    lookupAnswers('current-entry');
    getOverview
      .mockResolvedValueOnce([priced('live-entry')])
      .mockRejectedValueOnce(new Error('ITAD API error: 403 Forbidden'));

    const { stats } = await run();

    expect(stats).toEqual({ attempted: 2, succeeded: 1, failed: 1, skipped: 0 });
    expect(missLines()[0]).toContain('failed batch 1: "Renamed Game"');
    expect(link(dead.id)).toBe('current-entry');
    expect(days(live.id)).toBe(2);
    expect(checkPriceAlerts).toHaveBeenCalledTimes(1);
    expect(checkReleaseStatus).toHaveBeenCalledTimes(1);
  });

  it('counts as failed batch when it is linked again and its new batch fails', async () => {
    lookupAnswers('current-entry');
    known.delete('current-entry');
    brokenIds = new Set(['current-entry']);

    const { stats } = await run();

    expect(stats).toEqual({ attempted: 2, succeeded: 1, failed: 1, skipped: 0 });
    expect(missLines()[0]).toContain('failed batch 1: "Renamed Game"');
  });

  it('keeps its stored id when the run is cancelled during the lookup, and the stored prices stay', async () => {
    const controller = new AbortController();
    lookupBySteamAppIds.mockImplementation(async () => {
      controller.abort();
      return new Map([[dead.steamAppId, 'current-entry']]);
    });

    const { stats } = await syncPrices(undefined, controller.signal, 'default');

    // The lookup gets the signal, so it can stop between two games.
    expect(lookupBySteamAppIds.mock.calls[0][2]).toBe(controller.signal);
    expect(getOverview).toHaveBeenCalledTimes(1);
    expect(link(dead.id)).toBe('old-entry');
    expect(days(live.id)).toBe(2);
    expect(stats).toEqual({ attempted: 2, succeeded: 1, failed: 0, skipped: 0 });
  });
});

describe('a reply that repeats an id', () => {
  const cheaperElsewhere = {
    id: 'live-entry',
    current: { price: usd(12), regular: usd(20), cut: 40, shop: { id: 62, name: 'Elsewhere' } },
    urls: {},
  };
  const prices = (id: number) =>
    db.select({ price: priceSnapshots.priceCurrent }).from(priceSnapshots).where(eq(priceSnapshots.gameId, id)).all();

  it.each([
    ['the usable entry first', [priced('live-entry'), foreign('live-entry')]],
    ['the usable entry last', [foreign('live-entry'), priced('live-entry')]],
    ['two usable entries', [priced('live-entry'), cheaperElsewhere]],
  ])('stores the first usable entry once: %s', async (_case, reply) => {
    const game = follow('Repeated Game', 'live-entry');
    getOverview.mockResolvedValue(reply);

    const { stats } = await run();

    expect(prices(game.id)).toEqual([{ price: 15 }]);
    expect(stats).toEqual({ attempted: 1, succeeded: 1, failed: 0, skipped: 0 });
    expect(missLines()[0]).toContain('no usable price 0');
  });

  it('counts the game once when no entry is usable', async () => {
    const game = follow('Repeated Game', 'live-entry');
    getOverview.mockResolvedValue([foreign('live-entry'), foreign('live-entry')]);

    const { stats } = await run();

    expect(prices(game.id)).toEqual([]);
    expect(stats).toEqual({ attempted: 1, succeeded: 0, failed: 0, skipped: 1 });
  });
});

describe('each followed game left without a price', () => {
  const cases = [
    {
      reason: 'no id', title: 'No Id', stats: { attempted: 1, succeeded: 1, failed: 0, skipped: 0 },
      seed: () => { follow('No Id', null); },
    },
    {
      reason: 'failed lookup', title: 'Lookup Lost', stats: { attempted: 2, succeeded: 1, failed: 1, skipped: 0 },
      seed: () => { failingLookups.add(follow('Lookup Lost', null).steamAppId); },
    },
    {
      reason: 'shared id', title: 'Live Game', stats: { attempted: 2, succeeded: 1, failed: 0, skipped: 1 },
      seed: () => { follow('Live Game', 'live-entry'); },
    },
    {
      reason: 'no answer', title: 'Silent', stats: { attempted: 2, succeeded: 1, failed: 0, skipped: 1 },
      seed: () => { follow('Silent', 'silent-entry'); },
    },
    {
      reason: 'no usable price', title: 'Foreign', stats: { attempted: 2, succeeded: 1, failed: 0, skipped: 1 },
      seed: () => { follow('Foreign', 'gbp-entry'); foreignIds.add('gbp-entry'); },
    },
    {
      reason: 'failed batch', title: 'Batch Lost', stats: { attempted: 2, succeeded: 1, failed: 1, skipped: 0 },
      seed: () => { follow('Batch Lost', 'lost-entry'); brokenIds.add('lost-entry'); },
    },
    {
      reason: 'not saved', title: 'Unsaved', stats: { attempted: 2, succeeded: 1, failed: 1, skipped: 0 },
      seed: () => {
        const game = follow('Unsaved', 'unsaved-entry');
        known.add('unsaved-entry');
        refuseSnapshotsFor(game.id);
      },
    },
  ];

  it.each(cases)('is counted under "$reason"', async ({ reason, title, stats, seed }) => {
    // The anchor is seeded last so that, with a shared id, it may be either game.
    seed();
    follow(reason === 'shared id' ? 'Live Game' : 'Anchor', 'live-entry');

    const result = await run();

    expect(result.stats).toEqual(stats);
    expect(result.message).toContain(`${reason} 1`);
    expect(missLines()).toHaveLength(1);
    expect(missLines()[0]).toContain(`${reason} 1: "${title}"`);
  });

  it('gets exactly one outcome when every reason happens in one run', async () => {
    const anchor = follow('Priced', 'current-entry');
    follow('No Id', null);
    const sharedA = follow('Shared A', 'live-entry');
    const sharedB = follow('Shared B', 'live-entry');
    for (const { reason, seed } of cases) if (reason !== 'no id' && reason !== 'shared id') seed();

    const result = await run();

    expect(result.stats).toEqual({ attempted: 8, succeeded: 2, failed: 3, skipped: 3 });
    expect(result.message).toBe(
      'Priced 2 of 7 linked games. Without a price: no id 1, failed lookup 1, shared id 1, no answer 1, no usable price 1, failed batch 1, not saved 1.',
    );
    expect(missLines()).toHaveLength(1);
    expect(missLines()[0]).toMatch(
      /^\[PriceSync\] Without a price: no id 1: "No Id"; failed lookup 1: "Lookup Lost"; shared id 1: "Shared [AB]"; no answer 1: "Silent"; no usable price 1: "Foreign"; failed batch 1: "Batch Lost"; not saved 1: "Unsaved"$/,
    );
    expect(days(anchor.id)).toBe(1);
    expect(days(sharedA.id) + days(sharedB.id)).toBe(1);
    expect(db.select({ failed: syncLog.itemsFailed }).from(syncLog).where(eq(syncLog.id, result.syncLogId)).get()?.failed).toBe(3);
  });

  it('is reported when no followed game has an id', async () => {
    follow('No Id', null);

    const result = await run();

    expect(result.stats).toEqual({ attempted: 0, succeeded: 0, failed: 0, skipped: 0 });
    expect(result.message).toContain('no id 1');
    expect(missLines()[0]).toContain('no id 1: "No Id"');
  });

  it('is not called unknown when its lookup failed and no followed game has an id', async () => {
    failingLookups.add(follow('Lookup Lost', null).steamAppId);
    follow('No Id', null);

    const result = await run();

    expect(result.stats).toEqual({ attempted: 1, succeeded: 0, failed: 1, skipped: 0 });
    expect(missLines()[0]).toContain('no id 1: "No Id"; failed lookup 1: "Lookup Lost"');
  });

  it('is named up to 20 titles per reason', async () => {
    for (let i = 0; i < 21; i++) follow(`Unlinked ${i}`, null);

    await run();

    expect(missLines()[0]).toContain('no id 21: ');
    expect(missLines()[0].match(/"Unlinked \d+"/g)).toHaveLength(20);
    expect(missLines()[0]).toContain(' (+1 more)');
  });

  it('is not given a reason when a cancelled run did not reach it', async () => {
    follow('First', 'live-entry');
    follow('Second', 'current-entry');
    follow('Silent', 'silent-entry');
    const controller = new AbortController();

    const result = await syncPrices(() => controller.abort(), controller.signal, 'default');

    expect(result.stats).toEqual({ attempted: 3, succeeded: 1, failed: 0, skipped: 0 });
    expect(missLines()[0]).toContain('no answer 0');
  });
});

describe('the stored reasons', () => {
  const KEY = 'price_check_miss_reasons';
  const EARLIER = { checkedAt: '2024-01-01T04:00:00.000Z', reasons: { 77: 'noAnswer' } };
  const stored = () => {
    const row = db.select({ value: settings.value }).from(settings).where(eq(settings.key, KEY)).get();
    return row && JSON.parse(row.value);
  };

  beforeEach(() => {
    seedSetting(db, KEY, JSON.stringify(EARLIER));
  });

  it('are replaced as a whole by each run that finishes', async () => {
    follow('Priced', 'live-entry');
    const unlinked = follow('No Id', null);
    const silent = follow('Silent', 'silent-entry');

    await run();
    expect(stored().reasons).toEqual({ [unlinked.id]: 'noId', [silent.id]: 'noAnswer' });

    known.add('silent-entry');
    await run();
    expect(stored()).toEqual({ checkedAt: expect.any(String), reasons: { [unlinked.id]: 'noId' } });
  });

  it('carry the time the check started, also when it ends on the next day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-06-20T23:59:00.000Z'));
      follow('Silent', 'silent-entry');
      getOverview.mockImplementation(async () => {
        vi.setSystemTime(new Date('2026-06-21T00:01:00.000Z'));
        return [];
      });

      await run();

      expect(stored().checkedAt).toBe('2026-06-20T23:59:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('are emptied by a run with no followed games', async () => {
    await run();

    expect(stored().reasons).toEqual({});
  });

  it('are replaced by a run in which no followed game has an id', async () => {
    const unlinked = follow('No Id', null);

    await run();

    expect(stored().reasons).toEqual({ [unlinked.id]: 'noId' });
  });

  it('stay as they were after a cancelled run', async () => {
    follow('First', 'live-entry');
    follow('No Id', null);
    const controller = new AbortController();
    const cancelOncePriced = (_done: number, _total: number, detail?: { gameName?: string }) => {
      if (detail?.gameName === 'First') controller.abort();
    };

    const result = await syncPrices(cancelOncePriced, controller.signal, 'default');

    expect(result.stats.succeeded).toBe(1);
    expect(stored()).toEqual(EARLIER);
  });

  it('stay as they were after a run that fails', async () => {
    follow('First', 'live-entry');
    follow('No Id', null);
    getOverview.mockRejectedValue(new Error('refused key'));

    await expect(run()).rejects.toThrow('refused key');

    expect(stored()).toEqual(EARLIER);
  });

  it('do not fail the price check when they cannot be written', async () => {
    const game = follow('Priced', 'live-entry');
    db.run(sql.raw("CREATE TRIGGER refuse_setting BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT, 'refused'); END"));

    const { stats } = await run();

    expect(stats).toEqual({ attempted: 1, succeeded: 1, failed: 0, skipped: 0 });
    expect(days(game.id)).toBe(1);
    expect(stored()).toEqual(EARLIER);
    expect(console.error).toHaveBeenCalledWith(
      '[PriceSync] Could not store why games have no price:', expect.anything(),
    );
  });
});
