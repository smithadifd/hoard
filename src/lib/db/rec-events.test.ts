import { describe, it, expect, beforeEach, vi } from 'vitest';
import { eq, and } from 'drizzle-orm';
import { createTestDb, seedGame, seedUserGame, seedPlaytimeSnapshot } from './test-helpers';
import type { TestDb } from './test-helpers';
import { recommendationEvents } from './schema';

let testDb: TestDb;

vi.mock('./index', async () => {
  const actualSchema = await vi.importActual('./schema');
  return { getDb: () => testDb, schema: actualSchema };
});

import {
  recordRecommendationShown,
  recordRecommendationsShown,
  recordRecommendationAccepted,
  recordRecommendationDismissed,
  getRecommendationStats,
  getOwnedGameIdSet,
  getUpNextQueue,
  computeGenreAffinity,
} from './queries';

import { SHELF_BUCKETS } from '@/lib/backlog/shelf';

function eventsFor(gameId: number, userId = 'default') {
  return testDb
    .select()
    .from(recommendationEvents)
    .where(and(eq(recommendationEvents.gameId, gameId), eq(recommendationEvents.userId, userId)))
    .all();
}

beforeEach(() => {
  testDb = createTestDb();
});

describe('recordRecommendationShown', () => {
  it('inserts an event and dedupes a same-day repeat', () => {
    const g = seedGame(testDb, { steamAppId: 1, title: 'A' });
    seedUserGame(testDb, g, { isOwned: true });

    const id1 = recordRecommendationShown({ userId: 'default', gameId: g, bucket: 'start-fresh', reason: 'r', score: 10 });
    const id2 = recordRecommendationShown({ userId: 'default', gameId: g, bucket: 'start-fresh', reason: 'r', score: 10 });

    expect(id1).toBe(id2);
    expect(eventsFor(g)).toHaveLength(1);
  });
});

describe('accept / dismiss mark the latest open event', () => {
  it('accepts the most recent un-acted shown event', () => {
    const g = seedGame(testDb, { steamAppId: 2, title: 'B' });
    seedUserGame(testDb, g, { isOwned: true });
    recordRecommendationShown({ userId: 'default', gameId: g, bucket: 'continue', reason: 'r' });

    expect(recordRecommendationAccepted('default', g)).toBe(true);
    expect(eventsFor(g)[0].acceptedAt).toBeTruthy();
  });

  it('dismiss stamps dismissedAt and feeds getRecommendationStats', () => {
    const g = seedGame(testDb, { steamAppId: 3, title: 'C' });
    seedUserGame(testDb, g, { isOwned: true });
    recordRecommendationShown({ userId: 'default', gameId: g, bucket: 'drop', reason: 'r' });

    expect(recordRecommendationDismissed('default', g)).toBe(true);
    const stats = getRecommendationStats('default');
    expect(stats.get(g)?.dismissalCount).toBe(1);
    expect(stats.get(g)?.daysSinceLastDismissal).toBe(0);
  });

  it('returns false when there is no open event to act on', () => {
    const g = seedGame(testDb, { steamAppId: 4, title: 'D' });
    seedUserGame(testDb, g, { isOwned: true });
    expect(recordRecommendationAccepted('default', g)).toBe(false);
  });
});

describe('Up Next event isolation', () => {
  it.each(SHELF_BUCKETS)('dedupes shown only against Up Next, not %s', (bucket) => {
    const g = seedGame(testDb, { steamAppId: 100, title: 'Shared' });
    seedUserGame(testDb, g, { isOwned: true });
    const shelf = testDb.insert(recommendationEvents).values({
      userId: 'default', gameId: g, bucket, reason: 'shelf',
    }).returning().get();
    const input = { userId: 'default', gameId: g, bucket: 'start-fresh' as const, reason: 'Up Next' };
    const id = recordRecommendationShown(input);
    expect(id).not.toBe(shelf.id);
    expect(recordRecommendationShown(input)).toBe(id);
    expect(eventsFor(g).find((e) => e.id === shelf.id)).toEqual(shelf);
  });

  it.each([
    ['accepted', recordRecommendationAccepted, 'acceptedAt'],
    ['dismissed', recordRecommendationDismissed, 'dismissedAt'],
  ] as const)('%s acts only on Up Next even when a shelf event is newer', (_action, act, field) => {
    const g = seedGame(testDb, { steamAppId: 101, title: 'Shared action' });
    seedUserGame(testDb, g, { isOwned: true });
    const legacy = testDb.insert(recommendationEvents).values({
      userId: 'default', gameId: g, bucket: 'continue', reason: 'Up Next', shownAt: '2026-01-01T00:00:00Z',
    }).returning().get();
    const shelves = SHELF_BUCKETS.map((bucket) => testDb.insert(recommendationEvents).values({
      userId: 'default', gameId: g, bucket, reason: 'shelf', shownAt: '2026-01-02T00:00:00Z',
    }).returning().get());
    expect(act('default', g)).toBe(true);
    expect(eventsFor(g).find((e) => e.id === legacy.id)?.[field]).toBeTruthy();
    expect(eventsFor(g).filter((e) => e.bucket.startsWith('shelf-'))).toEqual(shelves);
    expect(act('default', g)).toBe(false);
    expect(eventsFor(g).filter((e) => e.bucket.startsWith('shelf-'))).toEqual(shelves);
  });

  it('counts only Up Next dismissals and their latest date', () => {
    const g = seedGame(testDb, { steamAppId: 102, title: 'Shared stats' });
    const shelfOnly = seedGame(testDb, { steamAppId: 103, title: 'Shelf only' });
    const older = new Date(Date.now() - 3 * 86_400_000).toISOString();
    testDb.insert(recommendationEvents).values({
      userId: 'default', gameId: g, bucket: 'drop', reason: 'Up Next', dismissedAt: older,
    }).run();
    const before = getRecommendationStats('default');
    for (const gameId of [g, shelfOnly]) {
      for (const bucket of SHELF_BUCKETS) {
        testDb.insert(recommendationEvents).values({
          userId: 'default', gameId, bucket, reason: 'shelf', dismissedAt: new Date().toISOString(),
        }).run();
      }
    }
    expect(getRecommendationStats('default')).toEqual(before);
    expect(before.get(g)).toEqual({ dismissalCount: 1, daysSinceLastDismissal: 3 });
    expect(getRecommendationStats('default').has(shelfOnly)).toBe(false);
  });
});

describe('computeGenreAffinity', () => {
  it('normalises played-genre share to 0..1 against the top genre', () => {
    const rpg = seedGame(testDb, { steamAppId: 10, title: 'RPG' });
    seedUserGame(testDb, rpg, { isOwned: true, playtimeMinutes: 1000 });
    const strat = seedGame(testDb, { steamAppId: 11, title: 'Strat' });
    seedUserGame(testDb, strat, { isOwned: true, playtimeMinutes: 250 });

    // tag both
    const tagRpg = testDb.$client.prepare(`INSERT INTO tags (name, type) VALUES ('RPG','genre')`).run().lastInsertRowid;
    const tagStrat = testDb.$client.prepare(`INSERT INTO tags (name, type) VALUES ('Strategy','genre')`).run().lastInsertRowid;
    testDb.$client.prepare(`INSERT INTO game_tags (game_id, tag_id) VALUES (?, ?)`).run(rpg, tagRpg);
    testDb.$client.prepare(`INSERT INTO game_tags (game_id, tag_id) VALUES (?, ?)`).run(strat, tagStrat);

    const map = computeGenreAffinity('default');
    expect(map.get('rpg')).toBeCloseTo(1);
    expect(map.get('strategy')).toBeCloseTo(0.25);
  });
});

describe('dismissal cooldown moves the Up Next ranking', () => {
  it('a just-dismissed game ranks below an identical un-dismissed one', () => {
    const a = seedGame(testDb, { steamAppId: 20, title: 'Keep', hltbMain: 10, reviewScore: 85 });
    seedUserGame(testDb, a, { isOwned: true, playtimeMinutes: 0 });
    const b = seedGame(testDb, { steamAppId: 21, title: 'Dismissed', hltbMain: 10, reviewScore: 85 });
    seedUserGame(testDb, b, { isOwned: true, playtimeMinutes: 0 });

    // Both start equal in the queue.
    const before = getUpNextQueue('default');
    const aBefore = before.find((e) => e.gameId === a)!;
    const bBefore = before.find((e) => e.gameId === b)!;
    expect(aBefore.score).toBeCloseTo(bBefore.score);

    // Dismiss b — the cooldown penalty should drop its score below a's.
    recordRecommendationShown({ userId: 'default', gameId: b, bucket: 'start-fresh', reason: 'r' });
    recordRecommendationDismissed('default', b);

    const after = getUpNextQueue('default');
    const aAfter = after.find((e) => e.gameId === a)!;
    const bAfter = after.find((e) => e.gameId === b)!;
    expect(bAfter.score).toBeLessThan(aAfter.score);
  });
});

describe('getOwnedGameIdSet — ownership guard for the shown write path', () => {
  it('returns only the games the user actually owns', () => {
    const owned = seedGame(testDb, { steamAppId: 40, title: 'Owned' });
    seedUserGame(testDb, owned, { isOwned: true });
    const notOwned = seedGame(testDb, { steamAppId: 41, title: 'NotOwned' });
    seedUserGame(testDb, notOwned, { isOwned: false });
    const noRow = seedGame(testDb, { steamAppId: 42, title: 'NoUserRow' });

    const set = getOwnedGameIdSet('default', [owned, notOwned, noRow, 99999]);
    expect(set.has(owned)).toBe(true);
    expect(set.has(notOwned)).toBe(false);
    expect(set.has(noRow)).toBe(false);
    expect(set.has(99999)).toBe(false);
  });
});

describe('malformed last_played does not corrupt the ranking', () => {
  it('a garbage lastPlayed still yields a finite score (no NaN poisoning)', () => {
    const g = seedGame(testDb, { steamAppId: 50, title: 'Garbage', hltbMain: 40, reviewScore: 90 });
    seedUserGame(testDb, g, {
      isOwned: true,
      completionStatus: 'playing',
      playtimeMinutes: 600,
      personalInterest: 5,
      lastPlayed: 'not-a-date',
    });
    seedPlaytimeSnapshot(testDb, g, { playtimeMinutes: 600, snapshotDate: '2000-01-01' });

    const q = getUpNextQueue('default');
    const entry = q.find((e) => e.gameId === g);
    expect(entry).toBeTruthy();
    expect(Number.isFinite(entry!.score)).toBe(true);
  });
});

describe('recordRecommendationsShown batches a whole queue', () => {
  it('records every surfaced pick as shown', () => {
    const g1 = seedGame(testDb, { steamAppId: 30, title: 'G1', hltbMain: 5, reviewScore: 80 });
    seedUserGame(testDb, g1, { isOwned: true });
    const g2 = seedGame(testDb, { steamAppId: 31, title: 'G2', hltbMain: 5, reviewScore: 80 });
    seedUserGame(testDb, g2, { isOwned: true });

    const queue = getUpNextQueue('default');
    recordRecommendationsShown('default', queue.map((q) => ({ gameId: q.gameId, bucket: q.bucket, reason: q.reason, score: q.score })));

    expect(eventsFor(g1).length + eventsFor(g2).length).toBe(queue.length);
  });
});
