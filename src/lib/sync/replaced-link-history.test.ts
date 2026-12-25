import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, seedGame, seedPriceSnapshot, seedUserGame } from '../db/test-helpers';
import type { TestDb } from '../db/test-helpers';
import { games } from '../db/schema';
import type { ITADHistoryEntry } from '../itad/types';

// Whether a history is complete is judged by the prices that count. Real queries, history
// job and page-open route on an in-memory database; only the provider, config and auth are faked.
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

const lookupBySteamAppId = vi.fn();
const getPriceHistory = vi.fn();
vi.mock('../itad/client', async () => ({
  ...(await vi.importActual<typeof import('../itad/client')>('../itad/client')),
  getITADClient: () => ({ lookupBySteamAppId, getPriceHistory }),
  getAndResetItadApiCalls: () => 0,
}));

import { POST } from '@/app/api/games/[id]/prices/ensure-history/route';
import { bulkUpdateGameItadIds } from '../db/queries';
import { syncPriceHistoryBackfill } from './price-history-backfill';

const OLD = 'old-entry';
const NEW = 'new-entry';
const APP_ID = 4242;
const START = new Date('2026-06-20T05:00:00Z');
const DAY_MS = 86_400_000;
const AFTER_LAUNCH = '2024-03-02';

const usd = (amount: number) => ({ amount, amountInt: Math.round(amount * 100), currency: 'USD' });
const event = (day: string, price: number): ITADHistoryEntry => ({
  timestamp: `${day}T00:00:00Z`,
  shop: { id: 61, name: 'Steam' },
  deal: { price: usd(price), regular: usd(20), cut: 0 },
});

let gameId: number;
/** What ITAD has for the new entry. */
let history: ITADHistoryEntry[];

const runs = {
  'the nightly job': async () => {
    const run = syncPriceHistoryBackfill();
    await vi.runAllTimersAsync();
    await run;
  },
  'opening the page': async () => {
    const res = await POST(
      new Request(`http://localhost/api/games/${gameId}/prices/ensure-history`, { method: 'POST' }),
      { params: Promise.resolve({ id: String(gameId) }) },
    );
    expect(res.status).toBe(200);
  },
};
const BY = Object.keys(runs) as Array<keyof typeof runs>;

/** The links asked for by one run, `days` days after the replacement. */
async function askedBy(run: keyof typeof runs, days: number): Promise<string[]> {
  vi.setSystemTime(new Date(START.getTime() + days * DAY_MS));
  getPriceHistory.mockClear();
  await runs[run]();
  return getPriceHistory.mock.calls.map(([link]) => link);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
  vi.setSystemTime(START);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  db = createTestDb();
  getPriceHistory.mockImplementation(async (link: string) => (link === NEW ? history : []));
  lookupBySteamAppId.mockImplementation(async () => ({ found: true, game: { id: NEW, title: 'Made-up Game' } }));

  // Another game's prices first, so that no price has the id of its own game. Unlinked: no run asks for it.
  const other = seedGame(db, { steamAppId: 1, title: 'Other Made-up Game' });
  for (const day of ['2020-01-01', '2020-01-02', '2020-01-03']) seedPriceSnapshot(db, other, { snapshotDate: day });
  // Launched on 1 March 2024, with a complete history of the old entry.
  gameId = seedGame(db, {
    steamAppId: APP_ID, title: 'Made-up Game', itadGameId: OLD, isReleased: true, releaseDate: 'Mar 1, 2024',
    priceHistoryBackfilledAt: new Date('2025-01-01T05:00:00Z'),
  });
  seedUserGame(db, gameId, { isWishlisted: true });
  seedPriceSnapshot(db, gameId, { store: 'Steam', snapshotDate: AFTER_LAUNCH });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each(BY)('%s', (run) => {
  it.each<[string, ITADHistoryEntry[]]>([
    ['a short history', [event('2026-05-01', 20), event('2026-06-01', 15)]],
    ['no history', []],
  ])('asks again for %s of the new entry, but only after 30 days', async (_name, answer) => {
    history = answer;
    bulkUpdateGameItadIds([{ steamAppId: APP_ID, itadGameId: NEW }]);

    expect(await askedBy(run, 0)).toEqual([NEW]);
    expect(await askedBy(run, 0)).toEqual([]);
    expect(await askedBy(run, 1)).toEqual([]);
    expect(await askedBy(run, 29)).toEqual([]);
    expect(await askedBy(run, 31)).toEqual([NEW]);
    // That try starts the 30 days again.
    expect(await askedBy(run, 32)).toEqual([]);
    expect(await askedBy(run, 62)).toEqual([NEW]);
  });

  it('does not ask again when the new entry has a complete history', async () => {
    history = [event('2024-03-10', 20)];
    bulkUpdateGameItadIds([{ steamAppId: APP_ID, itadGameId: NEW }]);

    expect(await askedBy(run, 0)).toEqual([NEW]);
    expect(await askedBy(run, 31)).toEqual([]);
  });

  it('counts a price without a link: such a history is still complete', async () => {
    db.update(games).set({ priceHistoryBackfilledAt: START }).where(eq(games.id, gameId)).run();

    expect(await askedBy(run, 31)).toEqual([]);
  });
});
