import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';
import { games, priceSnapshots, userGames } from '@/lib/db/schema';
import { createTestDb, seedSetting, type TestDb } from '@/lib/db/test-helpers';
import {
  SHORT_STORY,
  USER_A,
  USER_B,
  day,
  dump,
  membership,
  seedOlderGame,
  seedPrice,
} from '@/lib/db/basis-switch-fixtures';
import type { BasisPreview, BasisPreviewRow } from '@/lib/scoring/basisPreview';

// The real routes on the real query layer; only the database handle and the
// signed-in user are replaced.
let db: TestDb;
let databaseCalls = 0;
let signedIn: string | null = USER_A;
vi.mock('@/lib/db/index', async () => ({
  getDb: () => {
    databaseCalls++;
    return db;
  },
  schema: await vi.importActual('@/lib/db/schema'),
}));
vi.mock('@/lib/auth-helpers', () => ({
  requireUserIdFromRequest: async () => {
    if (signedIn === null) throw new Error('Authentication required');
    return signedIn;
  },
}));

import {
  countAutomaticBasisCandidates,
  getAutomaticBasisPreview,
  getEnrichedGameById,
  getScoringConfig,
  setPlaytimeSource,
} from '@/lib/db/queries';
import { GET, POST } from './route';

const ROUTE = 'http://localhost:3000/api/games/purchase-basis';
const CHANGED = 'Some of these games changed since you opened this page. This request switched nothing.';
const TOKEN = 'a'.repeat(64);

beforeEach(() => {
  db = createTestDb();
  signedIn = USER_A;
  // Replace the scoring settings cached by the previous test.
  getScoringConfig({ fresh: true });
  databaseCalls = 0;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function preview(): Promise<BasisPreviewRow[]> {
  const res = await GET(new NextRequest(ROUTE));
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: BasisPreview }).data.rows;
}

async function listed(): Promise<number[]> {
  return (await preview()).map((row) => row.gameId).sort((a, b) => a - b);
}

function send(body: unknown): Promise<Response> {
  return POST(new NextRequest(ROUTE, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }));
}

function confirm(entries: Array<{ gameId: number; token: string }>): Promise<Response> {
  return send({ entries: entries.map(({ gameId, token }) => ({ gameId, token })) });
}

function setGame(id: number, values: Partial<typeof games.$inferInsert>): void {
  db.update(games).set(values).where(eq(games.id, id)).run();
}

function setMembership(id: number, values: Partial<typeof userGames.$inferInsert>): void {
  db.update(userGames).set(values).where(eq(userGames.gameId, id)).run();
}

function setPriceRow(id: number, values: Partial<typeof priceSnapshots.$inferInsert>): void {
  db.update(priceSnapshots).set(values).where(eq(priceSnapshots.gameId, id)).run();
}

describe('which games are offered', () => {
  it('C1: a story-first game that was never chosen', async () => {
    const id = seedOlderGame(db);
    expect(await listed()).toEqual([id]);
  });

  it('C2: not a recorded story choice', async () => {
    seedOlderGame(db, { membership: { playtimeSourceChosenAt: '2026-12-01T00:00:00.000Z' } });
    expect(await listed()).toEqual([]);
  });

  it('C3: not a Reviews choice', async () => {
    seedOlderGame(db, { membership: { playtimeSource: 'steam_reviews' } });
    expect(await listed()).toEqual([]);
  });

  it('C4: not a game already on Automatic, stamped or not', async () => {
    seedOlderGame(db, { membership: { playtimeSource: 'auto' } });
    seedOlderGame(db, { membership: { playtimeSource: 'auto', playtimeSourceChosenAt: '2026-12-01T00:00:00.000Z' } });
    expect(await listed()).toEqual([]);
  });

  it('C5: not a stored value Hoard does not recognise, which still scores as Story', async () => {
    const id = seedOlderGame(db, { ...SHORT_STORY, membership: { playtimeSource: 'something-else' } });
    expect(await listed()).toEqual([]);
    expect(getEnrichedGameById(id, USER_A)!.dealScore).toBe(68);
  });

  it('C6: not a game removed from the wishlist and tracked nowhere else', async () => {
    seedOlderGame(db, { membership: { wishlistRemovedAt: '2026-12-01T00:00:00.000Z' } });
    expect(await listed()).toEqual([]);
  });

  it('C7: not an ignored game', async () => {
    seedOlderGame(db, { membership: { isIgnored: true } });
    expect(await listed()).toEqual([]);
  });

  it('C8: owned-only and watched-only games', async () => {
    const owned = seedOlderGame(db, { membership: { isWishlisted: false, isOwned: true } });
    const watched = seedOlderGame(db, { membership: { isWishlisted: false, isWatchlisted: true } });
    expect(await listed()).toEqual([owned, watched]);
  });

  it("C9: never another user's game, in the list or the count", async () => {
    const mine = seedOlderGame(db);
    seedOlderGame(db, { membership: { userId: USER_B } });
    expect(await listed()).toEqual([mine]);
    expect(countAutomaticBasisCandidates(USER_A)).toBe(1);
  });
});

describe('a confirm is rejected whole when anything shown has changed', () => {
  /** Preview `ids`, make one change, confirm: 409 naming `rejected`, nothing written. */
  async function expectStale(ids: number[], change: () => void, rejected: number[] = ids): Promise<void> {
    const rows = await preview();
    const entries = ids.map((id) => rows.find((row) => row.gameId === id)!);
    change();
    const before = dump(db);
    const res = await confirm(entries);
    expect(res.status).toBe(409);
    expect((await res.json()).data.rejected).toEqual(rejected);
    expect(dump(db)).toEqual(before);
  }

  /** The scores the preview shows for one game, as [now, with Automatic]. */
  function scores(id: number): [number | null, number | null] {
    const row = getAutomaticBasisPreview(USER_A).rows.find((r) => r.gameId === id)!;
    return [row.current.score, row.automatic.score];
  }

  function saveThreshold(veryPositive: number): void {
    seedSetting(db, 'scoring_thresholds', JSON.stringify({ maxDollarsPerHour: { veryPositive } }));
  }

  it('S1: story hours, with the scores unchanged', async () => {
    const id = seedOlderGame(db);
    const before = scores(id);
    await expectStale([id], () => setGame(id, { hltbMain: 21 }));
    expect(scores(id)).toEqual(before);
  });

  it('S2: the median, with the scores unchanged', async () => {
    const id = seedOlderGame(db);
    const before = scores(id);
    await expectStale([id], () => setGame(id, { steamPlaytimeMedian: 51 }));
    expect(scores(id)).toEqual(before);
  });

  it('S3: the price, with the scores unchanged', async () => {
    const id = seedOlderGame(db);
    const before = scores(id);
    await expectStale([id], () => setPriceRow(id, { priceCurrent: 29, historicalLowPrice: 29 }));
    expect(scores(id)).toEqual(before);
  });

  it('S4: only the Automatic score', async () => {
    const id = seedOlderGame(db, { game: { hltbMain: 2 } });
    expect(scores(id)).toEqual([64, 86]);
    await expectStale([id], () => saveThreshold(0.9));
    expect(scores(id)).toEqual([64, 80]);
  });

  it('S5: only the current score', async () => {
    const id = seedOlderGame(db);
    expect(scores(id)).toEqual([86, 86]);
    await expectStale([id], () => saveThreshold(2));
    expect(scores(id)).toEqual([80, 86]);
  });

  it('S6: the number of reviews behind the same median', async () => {
    const id = seedOlderGame(db);
    await expectStale([id], () => setGame(id, { steamPlaytimeSampleSize: 130 }));
  });

  it('S7: the same story hours, now entered by the user', async () => {
    const id = seedOlderGame(db);
    await expectStale([id], () => setGame(id, { hltbManual: true }));
  });

  it('S8: a release that changes no figure', async () => {
    const id = seedOlderGame(db, {
      game: { isReleased: false, steamPlaytimeMedian: null, steamPlaytimeSampleSize: null },
    });
    await expectStale([id], () => setGame(id, { isReleased: true }));
  });

  it('S9: personal interest', async () => {
    const id = seedOlderGame(db);
    await expectStale([id], () => setMembership(id, { personalInterest: 5 }));
  });

  it('S10: the review score', async () => {
    const id = seedOlderGame(db);
    await expectStale([id], () => setGame(id, { reviewScore: 60 }));
  });

  it('S11: scoring weights saved while the old ones are still cached', async () => {
    const id = seedOlderGame(db);
    // Straight to the table: setSetting would clear the cached copy.
    await expectStale([id], () => seedSetting(db, 'scoring_weights', JSON.stringify({
      priceWeight: 0.7, reviewWeight: 0.1, valueWeight: 0.1, interestWeight: 0.1,
    })));
  });

  it('S12: but not by a new price day with the same values', async () => {
    const id = seedOlderGame(db, { price: { snapshotDate: day(1) } });
    const rows = await preview();
    seedPrice(db, id);
    const res = await confirm(rows);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ applied: [id], alreadyApplied: [] });
  });

  it('S13: tokens swapped between two games with the same values', async () => {
    const a = seedOlderGame(db);
    const b = seedOlderGame(db);
    const rows = await preview();
    const tokenOf = (id: number) => rows.find((row) => row.gameId === id)!.token;
    const before = dump(db);
    const res = await confirm([{ gameId: a, token: tokenOf(b) }, { gameId: b, token: tokenOf(a) }]);
    expect(res.status).toBe(409);
    expect((await res.json()).data.rejected).toEqual([a, b]);
    expect(dump(db)).toEqual(before);
  });

  it('S14: a Story choice made on the game page since, whose stamp stays', async () => {
    const id = seedOlderGame(db);
    await expectStale([id], () => setPlaytimeSource(id, 'hltb', USER_A));
    expect(membership(db, id)).toMatchObject({ playtimeSource: 'hltb', playtimeSourceChosenAt: expect.any(String) });
  });

  it('S15: leaving the wishlist', async () => {
    const id = seedOlderGame(db);
    await expectStale([id], () => setMembership(id, { wishlistRemovedAt: '2026-12-01T00:00:00.000Z' }));
  });

  it('S16: one stale game among three, the last one sent', async () => {
    const ids = [seedOlderGame(db), seedOlderGame(db), seedOlderGame(db)];
    await expectStale(ids, () => setGame(ids[2], { hltbMain: 21 }), [ids[2]]);
  });

  it("S17: a game only another user has, even with that user's valid token", async () => {
    seedOlderGame(db);
    const theirs = seedOlderGame(db, { membership: { userId: USER_B } });
    const [mine] = await preview();
    const theirToken = getAutomaticBasisPreview(USER_B).rows[0].token;
    const before = dump(db);

    const foreign = await confirm([mine, { gameId: theirs, token: theirToken }]);
    expect(foreign.status).toBe(409);
    expect(await foreign.json()).toEqual({ data: { rejected: [theirs] }, error: CHANGED });
    expect(dump(db)).toEqual(before);

    const missing = await confirm([mine, { gameId: 9999, token: theirToken }]);
    expect(missing.status).toBe(409);
    expect(await missing.json()).toEqual({ data: { rejected: [9999] }, error: CHANGED });
  });

  it('S18: an unknown game beside a valid one', async () => {
    seedOlderGame(db);
    const rows = await preview();
    const before = dump(db);
    const res = await confirm([...rows, { gameId: 9999, token: TOKEN }]);
    expect(res.status).toBe(409);
    expect(dump(db)).toEqual(before);
  });

  it('S19: the 409 body carries both the message and the rejected games', async () => {
    seedOlderGame(db);
    const stale = seedOlderGame(db);
    const rows = await preview();
    setGame(stale, { hltbMain: 21 });
    const res = await confirm(rows);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: CHANGED, data: { rejected: [stale] } });
  });
});

describe('access and validation', () => {
  it('V1: GET without a session is 401 and reads nothing', async () => {
    signedIn = null;
    const res = await GET(new NextRequest(ROUTE));
    expect(res.status).toBe(401);
    expect(databaseCalls).toBe(0);
  });

  it('V2: POST without a session is 401 and writes nothing', async () => {
    seedOlderGame(db);
    const rows = await preview();
    const before = dump(db);
    signedIn = null;
    expect((await confirm(rows)).status).toBe(401);
    expect(dump(db)).toEqual(before);
  });

  it('V5: a body that is not JSON', async () => {
    const res = await send('not json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
  });

  it('V6: no entries', async () => {
    expect((await send({ entries: [] })).status).toBe(400);
  });

  it('V7: 500 entries pass validation, 501 do not', async () => {
    const entries = (count: number) => Array.from({ length: count }, (_, i) => ({ gameId: i + 1, token: TOKEN }));
    // Unknown games: past validation, so refused as changed.
    expect((await send({ entries: entries(500) })).status).toBe(409);
    expect((await send({ entries: entries(501) })).status).toBe(400);
  });

  it('V8: the same game twice', async () => {
    seedOlderGame(db);
    const [row] = await preview();
    const before = dump(db);
    expect((await confirm([row, row])).status).toBe(400);
    expect(dump(db)).toEqual(before);
  });

  it.each([
    ['too short', 'a'.repeat(63)],
    ['too long', 'a'.repeat(65)],
    ['upper case', 'A'.repeat(64)],
    ['not hex', 'g'.repeat(64)],
    ['empty', ''],
  ])('V9: a token that is %s', async (_case, token) => {
    expect((await send({ entries: [{ gameId: 1, token }] })).status).toBe(400);
  });

  it.each([
    ['userId', (entry: object) => ({ entries: [entry], userId: USER_B })],
    ['playtimeSource', (entry: object) => ({ entries: [{ ...entry, playtimeSource: 'steam_reviews' }] })],
  ])('V10: an extra %s key', async (_key, body) => {
    seedOlderGame(db);
    const [{ gameId, token }] = await preview();
    const before = dump(db);
    expect((await send(body({ gameId, token }))).status).toBe(400);
    expect(dump(db)).toEqual(before);
  });

  it.each([0, -1, 1.5])('V11: a game id of %s', async (gameId) => {
    expect((await send({ entries: [{ gameId, token: TOKEN }] })).status).toBe(400);
  });
});
