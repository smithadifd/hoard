import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { createTestDb, seedGame, seedUser, seedUserGame } from '../db/test-helpers';
import type { TestDb } from '../db/test-helpers';
import { notifications, settings } from '../db/schema';

// When a run of the two IsThereAnyDeal jobs may send the low-success alert. Real sync_log rows,
// queries and notifications on an in-memory database; every reply of IsThereAnyDeal is made up here.
let db: TestDb;
vi.mock('@/lib/db/index', async () => ({
  getDb: () => db,
  schema: await vi.importActual('@/lib/db/schema'),
}));
vi.mock('../config', async () => ({
  ...(await vi.importActual<typeof import('../config')>('../config')),
  getEffectiveConfig: () => ({ itadApiKey: 'test-key' }),
}));
const discord = vi.hoisted(() => ({ sendOperationalAlert: vi.fn() }));
vi.mock('../discord/client', () => ({ getDiscordClient: () => discord }));
vi.mock('./alerts', () => ({ checkPriceAlerts: vi.fn() }));
vi.mock('./releases', () => ({ checkReleaseStatus: vi.fn() }));

import { completeSyncLog, createSyncLog, getSyncRunsBefore } from '../db/queries';
import { registerTask, runTaskNow } from '../scheduler';
import { evaluateSyncHealth, LOOK_BACK_RUNS } from './health';
import { syncPriceHistoryBackfill } from './price-history-backfill';
import { syncPrices } from './prices';
import type { SyncResult } from './types';

const PRICES = 'itad_prices';
const NIGHTLY = 'price-history-backfill';

/** Logs a completed run: succeeded and failed of attempted. */
function run(source: string, succeeded: number, failed: number, attempted: number, status?: 'error'): number {
  const id = createSyncLog(source);
  const byRate = attempted > 0 && succeeded / attempted < 0.5 ? 'partial' : 'success';
  completeSyncLog(id, status ?? byRate, succeeded, undefined, attempted, failed);
  return id;
}
/** Logs a run and evaluates it, as the scheduler does. */
async function judge(source: string, succeeded: number, failed: number, attempted: number) {
  const id = run(source, succeeded, failed, attempted);
  await evaluateSyncHealth(source, { attempted, succeeded, failed, skipped: attempted - succeeded - failed }, id);
}
const logLines = () => vi.mocked(console.log).mock.calls.filter(([line]) => String(line).startsWith('[SyncHealth]')).length;

/** What reached the owner, and what was stored about it. The price check's own list of missed games is no part of that. */
const outcome = () => ({
  discord: discord.sendOperationalAlert.mock.calls.length,
  inApp: db.select().from(notifications).all().length,
  stored: db.select({ key: settings.key }).from(settings).all().map(({ key }) => key)
    .filter((key) => key !== 'price_check_miss_reasons'),
  logLines: logLines(),
});
const quiet = (lines: number) => ({ discord: 0, inApp: 0, stored: [], logLines: lines });
const alerted = (source: string, lines: number) => ({
  discord: 1, inApp: 1, stored: [`sync_health_alerted_at:${source}`], logLines: lines,
});

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  discord.sendOperationalAlert.mockReset().mockResolvedValue(true);
  db = createTestDb();
  seedUser(db, { id: 'default', name: 'Made-up User', email: 'user@example.com' });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each([PRICES, NIGHTLY])('%s', (source) => {
  it('0 of 1 after a fine run: one log line, no alert, no quiet days', async () => {
    run(source, 5, 0, 5);
    await judge(source, 0, 1, 1);
    expect(outcome()).toEqual(quiet(1));
  });

  it('0 of 1 with no run before, so its own row is not taken for one', async () => {
    await judge(source, 0, 1, 1);
    expect(outcome()).toEqual(quiet(1));
  });

  it('0 of 1 twice in a row alerts at the second', async () => {
    await judge(source, 0, 1, 1);
    await judge(source, 0, 1, 1);
    expect(outcome()).toEqual(alerted(source, 1));
  });

  it('a run with an answer ends the row of failures', async () => {
    run(source, 0, 1, 1);
    run(source, 5, 0, 5);
    await judge(source, 0, 1, 1);
    expect(outcome()).toEqual(quiet(1));
  });

  it.each([
    ['a price for one of three', 1, 2, 3, undefined],
    ['nothing for one of two games', 0, 1, 2, undefined],
    ['an answer before the run ended in an error', 1, 1, 2, 'error' as const],
    ['a processed item in a row without an attempted count', 5, 0, 0, undefined],
  ])('an answer is %s', async (_case, succeeded, failed, attempted, status) => {
    run(source, 0, 1, 1);
    run(source, succeeded, failed, attempted, status);
    await judge(source, 0, 1, 1);
    expect(outcome()).toEqual(quiet(1));
  });

  it.each([[0, 3, 3], [1, 2, 3]])('%i answered and %i failed of %i alerts at the first run', async (...counts) => {
    await judge(source, ...counts);
    expect(outcome()).toEqual(alerted(source, 0));
  });

  it('0 of 2 is too few as well, and 2 of 4 is not below the threshold', async () => {
    await judge(source, 0, 2, 2);
    await judge(source, 2, 2, 4);
    expect(outcome()).toEqual(quiet(1));
  });

  it('a run before that ended in an error counts as failed, although nothing was attempted', async () => {
    run(source, 0, 0, 0, 'error');
    await judge(source, 0, 1, 1);
    expect(outcome()).toEqual(alerted(source, 0));
  });

  it.each([1, 2])('failed, %i empty, failed alerts at the second failed run', async (empty) => {
    await judge(source, 0, 1, 1);
    for (let i = 0; i < empty; i++) await judge(source, 0, 0, 0);
    expect(outcome()).toEqual(quiet(1));
    await judge(source, 0, 1, 1);
    expect(outcome()).toEqual(alerted(source, 1));
  });

  it('fine, empty, failed: no alert', async () => {
    run(source, 5, 0, 5);
    run(source, 0, 0, 0);
    await judge(source, 0, 1, 1);
    expect(outcome()).toEqual(quiet(1));
  });

  it('a run still under way is passed over', async () => {
    run(source, 0, 1, 1);
    createSyncLog(source);
    await judge(source, 0, 1, 1);
    expect(outcome()).toEqual(alerted(source, 0));
  });

  it('only empty runs within the bound: no alert, nothing reported or stored, one log line', async () => {
    for (let i = 0; i < LOOK_BACK_RUNS; i++) run(source, 0, 0, 0);
    await judge(source, 0, 1, 1);
    expect(outcome()).toEqual(quiet(1));
  });

  it('a failed run just outside the bound is not found', async () => {
    run(source, 0, 1, 1);
    for (let i = 0; i < LOOK_BACK_RUNS; i++) run(source, 0, 0, 0);
    await judge(source, 0, 1, 1);
    expect(outcome()).toEqual(quiet(1));
  });

  it('a failed run just inside the bound is found', async () => {
    run(source, 0, 1, 1);
    for (let i = 1; i < LOOK_BACK_RUNS; i++) run(source, 0, 0, 0);
    await judge(source, 0, 1, 1);
    expect(outcome()).toEqual(alerted(source, 0));
  });

  it('a run of another source is not the run before', async () => {
    run('reviews', 0, 1, 1);
    await judge(source, 0, 1, 1);
    expect(outcome()).toEqual(quiet(1));
  });

  it('when the earlier runs cannot be read, 0 of 1 is only logged', async () => {
    const id = run(source, 0, 1, 1);
    db.run(sql`ALTER TABLE sync_log RENAME TO sync_log_gone`);
    await evaluateSyncHealth(source, { attempted: 1, succeeded: 0, failed: 1, skipped: 0 }, id);
    expect(outcome()).toEqual(quiet(1));
  });

  it('without the id of its row, 0 of 1 is only logged and 0 of 3 still alerts', async () => {
    run(source, 0, 1, 1);
    await evaluateSyncHealth(source, { attempted: 1, succeeded: 0, failed: 1, skipped: 0 });
    expect(outcome()).toEqual(quiet(1));
    await evaluateSyncHealth(source, { attempted: 3, succeeded: 0, failed: 3, skipped: 0 });
    expect(outcome()).toEqual(alerted(source, 1));
  });
});

// Only the price check has such runs: in the nightly job, what did not succeed failed.
it.each([
  ['1 attempted, none failed', 0, 1],
  ['2 attempted, 1 failed', 1, 2],
])('itad_prices: failed, then %s without a price, is no second failure and ends the row', async (_case, failed, attempted) => {
  await judge(PRICES, 0, 1, 1);
  await judge(PRICES, 0, failed, attempted);
  expect(outcome()).toEqual(quiet(2));
  await judge(PRICES, 0, 1, 1);
  expect(outcome()).toEqual(quiet(3));
  await judge(PRICES, 0, 1, 1);
  expect(outcome()).toEqual(alerted(PRICES, 3));
});

it('the nightly job stays silent when fewer than ten items were only skipped, also twice in a row', async () => {
  await judge(NIGHTLY, 0, 0, 9);
  await judge(NIGHTLY, 0, 0, 9);
  expect(outcome()).toEqual(quiet(0));
});

it.each(['reviews', 'metadata_refresh', 'steam_playtime'])('%s alerts at 0 of 1, as before', async (source) => {
  await judge(source, 0, 1, 1);
  expect(outcome()).toEqual(alerted(source, 0));
});

describe('getSyncRunsBefore', () => {
  it('reads at most the given number of rows, through the index and without sorting the table', () => {
    // The index the migrations create; the test schema has none on this table.
    db.run(sql`CREATE INDEX sl_source_started_idx ON sync_log (source, started_at)`);
    const ids = Array.from({ length: 6 }, (_, i) => run(PRICES, i, 0, 5));
    const client = (db as unknown as { $client: { prepare: (query: string) => { all: (...args: unknown[]) => unknown[] } } }).$client;
    const prepare = vi.spyOn(client, 'prepare');

    const runs = getSyncRunsBefore(PRICES, ids[5], 3);

    expect(runs.map((r) => r.itemsProcessed)).toEqual([4, 3, 2]);
    const query = prepare.mock.calls[0][0];
    expect(query).toMatch(/limit \?$/i);
    const plan = client.prepare(`EXPLAIN QUERY PLAN ${query}`).all(PRICES, ids[5], 3) as Array<{ detail: string }>;
    expect(plan.map(({ detail }) => detail)).toEqual([
      expect.stringContaining('SEARCH sync_log USING INDEX sl_source_started_idx'),
    ]);
  });
});

describe('with the real jobs, run by the scheduler', () => {
  let betweenRunAndEvaluation: (() => Promise<unknown>) | undefined;
  let lookup: () => Response;
  let overview: () => Response;
  const down = () => new Response('', { status: 500 });
  const checkPrices = () => syncPrices(undefined, undefined, 'default');

  function scheduled(job: () => Promise<SyncResult>) {
    return async () => {
      const result = await job();
      await betweenRunAndEvaluation?.();
      return result;
    };
  }
  registerTask('price-check', '0 0 1 1 *', scheduled(checkPrices));
  registerTask('price-history-backfill', '0 0 1 1 *', scheduled(() => syncPriceHistoryBackfill()));

  async function runJob(task: string) {
    let done = false;
    const running = runTaskNow(task).finally(() => { done = true; });
    while (!done) await vi.advanceTimersByTimeAsync(1000);
    expect(await running).toBe(true);
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    betweenRunAndEvaluation = undefined;
    lookup = down;
    overview = down;
    vi.stubGlobal('fetch', async (url: string) => {
      const { pathname } = new URL(url);
      if (pathname === '/games/history/v2') return Response.json([]);
      if (pathname === '/games/overview/v2') return overview();
      if (pathname !== '/games/lookup/v1') throw new Error(`Unexpected request: ${pathname}`);
      return lookup();
    });
  });

  function addGame(itadGameId: string | null) {
    const id = seedGame(db, { steamAppId: 4242, title: 'Made-up Game', itadGameId, isReleased: true });
    seedUserGame(db, id, { isWishlisted: true });
  }

  it.each([
    ['price-check', PRICES, null],
    ['price-history-backfill', NIGHTLY, 'stored-entry'],
  ])('%s: one failed lookup sends no alert, the same again sends one', async (task, source, link) => {
    addGame(link);
    await runJob(task);
    expect(outcome()).toEqual(quiet(1));
    await runJob(task);
    expect(outcome()).toEqual(alerted(source, 1));
  });

  it('a failed run started by hand before the evaluation is not the run before', async () => {
    addGame(null);
    betweenRunAndEvaluation = checkPrices;
    await runJob('price-check');
    expect(outcome()).toEqual(quiet(1));
  });

  it('nor does an answered one hide that the run before failed', async () => {
    addGame(null);
    await runJob('price-check');
    betweenRunAndEvaluation = async () => run(PRICES, 5, 0, 5);
    await runJob('price-check');
    expect(outcome()).toEqual(alerted(PRICES, 1));
  });

  it('a reply without a price, after a failed lookup, is no second failure and ends the row', async () => {
    addGame(null);
    await runJob('price-check');
    lookup = () => Response.json({ found: true, game: { id: 'made-up-entry' } });
    overview = () => Response.json({ prices: [], bundles: [] });
    await runJob('price-check');
    expect(outcome()).toEqual(quiet(2));
    overview = down;
    await runJob('price-check');
    expect(outcome()).toEqual(quiet(3));
    await runJob('price-check');
    expect(outcome()).toEqual(alerted(PRICES, 3));
  });

  // Known limit: these replies are not in the counts of the price check.
  it('a run in which every game was unknown looks empty and changes nothing', async () => {
    addGame(null);
    await runJob('price-check');
    lookup = () => Response.json({ found: false });
    await runJob('price-check');
    expect(outcome()).toEqual(quiet(1));
    lookup = down;
    await runJob('price-check');
    expect(outcome()).toEqual(alerted(PRICES, 1));
  });
});
