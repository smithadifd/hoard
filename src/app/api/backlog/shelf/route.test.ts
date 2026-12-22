import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { createTestDb, seedGame, seedUserGame, seedPlaytimeSnapshot } from '@/lib/db/test-helpers';
import type { TestDb } from '@/lib/db/test-helpers';
import { recommendationEvents, userGames } from '@/lib/db/schema';

let db: TestDb;
let nextAppId = 500;
vi.mock('@/lib/db/index', async () => ({
  getDb: () => db,
  schema: await vi.importActual('@/lib/db/schema'),
}));
vi.mock('@/lib/auth-helpers', () => ({ requireUserIdFromRequest: vi.fn(async () => 'default') }));

import { requireUserIdFromRequest } from '@/lib/auth-helpers';
import { GET, POST } from './route';
import { PATCH as patchGame } from '@/app/api/games/[id]/route';

interface CardBody {
  gameId: number;
  slot: string;
  reason: string;
  [key: string]: unknown;
}

function getReq(query = ''): NextRequest {
  return new NextRequest(new URL(`/api/backlog/shelf${query}`, 'http://localhost:3000'), { method: 'GET' });
}

function postReq(body: unknown): NextRequest {
  return new NextRequest(new URL('/api/backlog/shelf', 'http://localhost:3000'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function shelf(query = ''): Promise<{ cards: CardBody[]; wantedCount: number; wantedShortCount: number }> {
  const res = await GET(getReq(query));
  expect(res.status).toBe(200);
  return (await res.json()).data;
}

async function post(body: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await POST(postReq(body));
  const json = await res.json();
  return { status: res.status, data: json.data };
}

/** Seed `n` explicitly rated, unstarted Wanted games with rising hours; returns their ids in rank order. */
function seedWanted(n: number, overrides: { isCoop?: boolean } = {}): number[] {
  const ids: number[] = [];
  for (let i = 0; i < n; i++) {
    nextAppId++;
    const id = seedGame(db, { steamAppId: nextAppId, title: `Wanted ${i}`, hltbMain: i + 1, reviewScore: 80, isCoop: overrides.isCoop });
    seedUserGame(db, id, { isOwned: true, personalInterest: 4, interestRatedAt: '2026-01-01' });
    ids.push(id);
  }
  return ids;
}

function showAll(cards: CardBody[]) {
  return post({
    action: 'shown',
    items: cards.map((c) => ({ gameId: c.gameId, bucket: c.slot === 'wanted' ? 'shelf-wanted' : 'shelf-resume', reason: c.reason })),
  });
}

async function setDone(gameId: number, done: boolean): Promise<number> {
  const req = new Request(`http://localhost:3000/api/games/${gameId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ isIgnored: done }),
  });
  return (await patchGame(req, { params: Promise.resolve({ id: String(gameId) }) })).status;
}

function eventCount(): number {
  return db.select().from(recommendationEvents).all().length;
}

beforeEach(() => {
  db = createTestDb();
  nextAppId = 500;
  vi.mocked(requireUserIdFromRequest).mockResolvedValue('default');
});

describe('GET /api/backlog/shelf', () => {
  it('401s when auth fails', async () => {
    vi.mocked(requireUserIdFromRequest).mockRejectedValueOnce(new Error('no session'));
    expect((await GET(getReq())).status).toBe(401);
  });

  it('returns the named card fields and footer counts', async () => {
    const [id] = seedWanted(1);
    const body = await shelf();
    expect(body.wantedCount).toBe(1);
    expect(body.wantedShortCount).toBe(1);
    expect(Object.keys(body.cards[0]).sort()).toEqual(
      [
        'estimatedHours',
        'gameId',
        'headerImageUrl',
        'hoursSource',
        'isCoop',
        'personalInterest',
        'reason',
        'reviewScore',
        'slot',
        'steamAppId',
        'steamMinutes',
        'title',
      ].sort(),
    );
    expect(body.cards[0]).toMatchObject({ gameId: id, slot: 'wanted', reason: 'wanted', personalInterest: 4, hoursSource: 'hltb', steamMinutes: 0 });
  });

  it('writes nothing', async () => {
    seedWanted(4);
    const userGamesBefore = db.select().from(userGames).all();
    await shelf();
    await shelf('?coop=1');
    expect(eventCount()).toBe(0);
    expect(db.select().from(userGames).all()).toEqual(userGamesBefore);
  });

  it('leaves out a Done game (PATCH isIgnored true) and shows it again after PATCH isIgnored false', async () => {
    const [a, b] = seedWanted(2);
    expect((await shelf()).cards.map((c) => c.gameId)).toEqual([a, b]);

    expect(await setDone(a, true)).toBe(200);
    expect((await shelf()).cards.map((c) => c.gameId)).toEqual([b]);

    expect(await setDone(a, false)).toBe(200);
    expect((await shelf()).cards.map((c) => c.gameId)).toEqual([a, b]);
  });

  it('filters to co-op games with ?coop=1', async () => {
    const solo = seedWanted(2);
    const coop = seedWanted(1, { isCoop: true });
    expect((await shelf()).cards.map((c) => c.gameId).sort()).toEqual([...solo, ...coop].sort());
    const body = await shelf('?coop=1');
    expect(body.cards.map((c) => c.gameId)).toEqual(coop);
    expect(body.cards.every((c) => c.isCoop === true)).toBe(true);
  });
});

describe('POST /api/backlog/shelf', () => {
  it('gives the same set on a refresh after the cards are shown, even when a higher-ranked game arrives', async () => {
    seedWanted(5);
    const first = await shelf();
    expect((await showAll(first.cards)).data.recorded).toBe(3);
    expect((await showAll(first.cards)).data.recorded).toBe(0);
    const newcomer = seedGame(db, { steamAppId: 9999, title: 'Newcomer', hltbMain: 0.5, reviewScore: 99 });
    seedUserGame(db, newcomer, { isOwned: true, personalInterest: 5, interestRatedAt: '2026-01-01' });
    const second = await shelf();
    expect(second.cards.map((c) => c.gameId)).toEqual(first.cards.map((c) => c.gameId));
  });

  it('rotate yields three others and keeps the rotated three off the shelf', async () => {
    const ids = seedWanted(6);
    const first = await shelf();
    expect(first.cards.map((c) => c.gameId)).toEqual(ids.slice(0, 3));
    await showAll(first.cards);
    const rotated = await post({ action: 'rotate', gameIds: ids.slice(0, 3) });
    expect(rotated.status).toBe(200);
    expect(rotated.data.rotated).toBe(3);
    const second = await shelf();
    expect(second.cards.map((c) => c.gameId)).toEqual(ids.slice(3, 6));
    await showAll(second.cards);
    expect((await shelf()).cards.map((c) => c.gameId)).toEqual(ids.slice(3, 6));
  });

  it.each([false, true])('rotates the pick-up card with alternative=%s', async (alternative) => {
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const ids: number[] = [];
    for (let i = 0; i < (alternative ? 2 : 1); i++) {
      const id = seedGame(db, { steamAppId: 800 + i, title: `Resume ${i}` });
      seedUserGame(db, id, { isOwned: true, playtimeMinutes: 500 });
      seedPlaytimeSnapshot(db, id, { snapshotDate: yesterday, playtimeMinutes: 400 });
      seedPlaytimeSnapshot(db, id, { snapshotDate: today, playtimeMinutes: 500 });
      ids.push(id);
    }
    const first = await shelf();
    expect(first.cards.map((c) => [c.gameId, c.slot])).toEqual([[ids[0], 'pick-up-again']]);
    await showAll(first.cards);
    expect((await post({ action: 'rotate', gameIds: [ids[0]] })).data.rotated).toBe(1);
    expect((await shelf()).cards.map((c) => c.gameId)).toEqual(ids.slice(1));
  });

  it('rotates a card the user opened today', async () => {
    const ids = seedWanted(4);
    const first = await shelf();
    expect(first.cards.map((c) => c.gameId)).toEqual(ids.slice(0, 3));
    await showAll(first.cards);
    expect((await post({ action: 'accepted', gameId: ids[0] })).data.updated).toBe(true);
    const rotated = await post({ action: 'rotate', gameIds: [ids[0]] });
    expect(rotated.status).toBe(200);
    expect(rotated.data.rotated).toBe(1);
    expect((await shelf()).cards.map((c) => c.gameId)).toEqual(ids.slice(1, 4));
    expect((await post({ action: 'rotate', gameIds: [ids[0]] })).data.rotated).toBe(0);
  });

  it('keeps a Done game off the shelf when rotating a card opened today', async () => {
    const ids = seedWanted(5);
    const first = await shelf();
    await showAll(first.cards);
    expect((await post({ action: 'accepted', gameId: ids[0] })).data.updated).toBe(true);
    expect(await setDone(ids[3], true)).toBe(200);
    expect((await post({ action: 'rotate', gameIds: [ids[0]] })).data.rotated).toBe(1);
    expect((await shelf()).cards.map((c) => c.gameId)).toEqual([ids[1], ids[2], ids[4]]);
  });

  it('records accepted on the shelf event despite a newer open Up Next event', async () => {
    const [id] = seedWanted(1);
    await showAll((await shelf()).cards);
    const shelfEvent = db.select().from(recommendationEvents).get()!;
    const upNext = db.insert(recommendationEvents).values({
      userId: 'default', gameId: id, bucket: 'start-fresh', reason: 'Up Next',
      shownAt: new Date(Date.parse(shelfEvent.shownAt) + 1000).toISOString(),
    }).returning().get();
    expect((await post({ action: 'accepted', gameId: id })).data.updated).toBe(true);
    const rows = db.select().from(recommendationEvents).all();
    expect(rows.find((e) => e.id === shelfEvent.id)?.acceptedAt).toBeTruthy();
    expect(rows.find((e) => e.id === upNext.id)).toEqual(upNext);
  });

  it('hide and unhide round-trip backlog_state and the card', async () => {
    const [a, b] = seedWanted(2);
    const state = () =>
      db.select({ s: userGames.backlogState }).from(userGames).where(and(eq(userGames.gameId, a), eq(userGames.userId, 'default'))).get()?.s;

    expect((await post({ action: 'hide', gameId: a })).status).toBe(200);
    expect(state()).toBe('dropped');
    expect((await shelf()).cards.map((c) => c.gameId)).toEqual([b]);

    expect((await post({ action: 'unhide', gameId: a })).status).toBe(200);
    expect(state()).toBeNull();
    expect((await shelf()).cards.map((c) => c.gameId)).toEqual([a, b]);
  });

  it('rejects a game outside the library without writing', async () => {
    const stranger = seedGame(db, { steamAppId: 7777, title: 'Not mine' });
    seedUserGame(db, stranger, { isOwned: false, isWishlisted: true });
    const rowsBefore = db.select().from(userGames).all();
    for (const body of [
      { action: 'shown', items: [{ gameId: stranger, bucket: 'shelf-wanted', reason: 'wanted' }] },
      { action: 'hide', gameId: stranger },
      { action: 'unhide', gameId: 4242 },
      { action: 'rotate', gameIds: [stranger] },
      { action: 'accepted', gameId: stranger },
    ]) {
      expect((await post(body)).status).toBe(400);
    }
    expect(eventCount()).toBe(0);
    expect(db.select().from(userGames).all()).toEqual(rowsBefore);
  });

  it('400s on an unknown action or bucket', async () => {
    const [id] = seedWanted(1);
    expect((await post({ action: 'dismissed', gameId: id })).status).toBe(400);
    expect((await post({ action: 'shown', items: [{ gameId: id, bucket: 'start-fresh', reason: 'wanted' }] })).status).toBe(400);
  });
});
