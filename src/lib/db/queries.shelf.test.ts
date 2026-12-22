import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, seedGame, seedGenre, seedPlaytimeSnapshot, seedUserGame } from './test-helpers';
import type { TestDb } from './test-helpers';
import { recommendationEvents } from './schema';

let db: TestDb;

vi.mock('./index', async () => {
  const actualSchema = await vi.importActual('./schema');
  return { getDb: () => db, schema: actualSchema };
});

import { getShelf, getShelfInputs, recordShelfAccepted, recordShelfShown, rotateShelf } from './queries';

const TODAY = new Date().toISOString().slice(0, 10);

/** YYYY-MM-DD `n` days before today (UTC). */
function day(n: number): string {
  const d = new Date(`${TODAY}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

let nextAppId = 100;

function owned(
  title: string,
  game: Partial<Parameters<typeof seedGame>[1]> = {},
  userGame: Parameters<typeof seedUserGame>[2] = {},
): number {
  nextAppId++;
  const id = seedGame(db, { steamAppId: nextAppId, title, ...game });
  seedUserGame(db, id, { isOwned: true, ...userGame });
  return id;
}

function wantedGame(title: string, hours: number, userGame: Parameters<typeof seedUserGame>[2] = {}): number {
  return owned(title, { hltbMain: hours }, { personalInterest: 4, interestRatedAt: '2026-01-01', ...userGame });
}

function shelfEvent(gameId: number, daysAgo: number, extra: Partial<typeof recommendationEvents.$inferInsert> = {}) {
  db.insert(recommendationEvents)
    .values({ userId: 'default', gameId, bucket: 'shelf-wanted', reason: 'wanted', shownAt: `${day(daysAgo)}T12:00:00.000Z`, ...extra })
    .run();
}

function ids(opts: { coop?: boolean } = {}): number[] {
  return getShelf('default', { coop: opts.coop ?? false, today: TODAY }).cards.map((c) => c.gameId);
}

beforeEach(() => {
  db = createTestDb();
  nextAppId = 100;
});

describe('getShelfInputs', () => {
  it('reads owned games only, for this user', () => {
    const mine = wantedGame('Mine', 5);
    owned('Wishlisted', {}, { isOwned: false, isWishlisted: true });
    const other = seedGame(db, { steamAppId: 999, title: 'Theirs' });
    seedUserGame(db, other, { isOwned: true, userId: 'someone-else' });
    expect(getShelfInputs('default', TODAY).candidates.map((c) => c.gameId)).toEqual([mine]);
  });

  it('never makes a pair from a game’s first snapshot', () => {
    const g = owned('One snapshot', {}, { playtimeMinutes: 300 });
    seedPlaytimeSnapshot(db, g, { playtimeMinutes: 300, snapshotDate: day(1) });
    expect(getShelfInputs('default', TODAY).snapshotPairs).toEqual([]);
    expect(ids()).toEqual([]);
  });

  it('reads only shelf events within the skip window', () => {
    const g = wantedGame('Seen', 5);
    shelfEvent(g, 2);
    shelfEvent(g, 30);
    shelfEvent(g, 1, { bucket: 'start-fresh', reason: 'Up Next' });
    expect(getShelfInputs('default', TODAY).events.map((e) => e.shownAt.slice(0, 10))).toEqual([day(2)]);
  });
});

describe('getShelf', () => {
  it('excludes hidden and done games and an enjoyment-rated one', () => {
    wantedGame('Dropped', 1, { backlogState: 'dropped' });
    wantedGame('Snoozed', 1, { backlogState: 'snoozed' });
    wantedGame('Ignored', 1, { isIgnored: true });
    wantedGame('Beaten', 1, { completionStatus: 'beaten' });
    wantedGame('Completed', 1, { completionStatus: 'completed' });
    wantedGame('Abandoned', 1, { completionStatus: 'abandoned' });
    wantedGame('Enjoyed', 1, { enjoymentRating: 5 });
    const keep = wantedGame('Keep', 9);
    expect(ids()).toEqual([keep]);
  });

  it('applies the under-15-minute line to the stored Steam playtime', () => {
    const fourteen = wantedGame('Fourteen', 5, { playtimeMinutes: 14 });
    wantedGame('Fifteen', 5, { playtimeMinutes: 15 });
    expect(ids()).toEqual([fourteen]);
  });

  it('fills from genres the user plays but never with an explicit interest 2 game', () => {
    const played = owned('Played a lot', {}, { playtimeMinutes: 6000, completionStatus: 'beaten' });
    seedGenre(db, played, 'RPG');
    const low = owned('Low interest RPG', { reviewScore: 97 }, { personalInterest: 2, interestRatedAt: '2026-01-01' });
    seedGenre(db, low, 'RPG');
    const plain = owned('Plain RPG', { reviewScore: 60 });
    seedGenre(db, plain, 'RPG');
    const shelf = getShelf('default', { coop: false, today: TODAY });
    expect(shelf.cards.map((c) => [c.gameId, c.reason])).toEqual([[plain, 'genre-you-play']]);
  });

  it('skips a game shown on an earlier day', () => {
    const [a, b, c, d] = [1, 2, 3, 4].map((h) => wantedGame(`W${h}`, h));
    shelfEvent(a, 1);
    expect(ids()).toEqual([b, c, d]);
  });

  it('picks up again from a measured gain, but not one 61 days old', () => {
    const recent = owned('Recent', {}, { playtimeMinutes: 400 });
    seedPlaytimeSnapshot(db, recent, { playtimeMinutes: 300, snapshotDate: day(70) });
    seedPlaytimeSnapshot(db, recent, { playtimeMinutes: 400, snapshotDate: day(61) });
    expect(ids()).toEqual([]);
    seedPlaytimeSnapshot(db, recent, { playtimeMinutes: 450, snapshotDate: day(60) });
    const card = getShelf('default', { coop: false, today: TODAY }).cards[0];
    expect(card).toMatchObject({ gameId: recent, slot: 'pick-up-again', lastGainDate: day(60), gainedMinutes: 50 });
  });

  it('filters every slot to co-op games when the toggle is on', () => {
    wantedGame('Solo', 1);
    const coop = owned('Coop', { hltbMain: 2, isCoop: true }, { personalInterest: 5, interestRatedAt: '2026-01-01' });
    const soloResume = owned('Solo resume', {}, { playtimeMinutes: 500 });
    seedPlaytimeSnapshot(db, soloResume, { playtimeMinutes: 400, snapshotDate: day(3) });
    seedPlaytimeSnapshot(db, soloResume, { playtimeMinutes: 500, snapshotDate: day(1) });
    expect(ids({ coop: true })).toEqual([coop]);
    expect(ids({ coop: false })).toContain(soloResume);
  });
});

describe('shelf events', () => {
  it('records a shown card once per game per day, ignoring Up Next events', () => {
    const g = wantedGame('Shown', 3);
    shelfEvent(g, 0, { bucket: 'start-fresh', reason: 'Up Next' });
    expect(recordShelfShown('default', [{ gameId: g, bucket: 'shelf-wanted', reason: 'wanted' }])).toBe(1);
    expect(recordShelfShown('default', [{ gameId: g, bucket: 'shelf-wanted', reason: 'wanted' }])).toBe(0);
    expect(db.select().from(recommendationEvents).all()).toHaveLength(2);
  });

  it('rotates only today’s open shelf events', () => {
    const g = wantedGame('Rotate me', 3);
    shelfEvent(g, 3);
    shelfEvent(g, 0, { bucket: 'start-fresh', reason: 'Up Next' });
    recordShelfShown('default', [{ gameId: g, bucket: 'shelf-wanted', reason: 'wanted' }]);
    expect(rotateShelf('default', [g])).toBe(1);
    const rows = db.select().from(recommendationEvents).all();
    expect(rows.filter((r) => r.dismissedAt !== null).map((r) => r.bucket)).toEqual(['shelf-wanted']);
    expect(rows.find((r) => r.dismissedAt !== null)?.shownAt.slice(0, 10)).toBe(TODAY);
  });

  it('rotates a card the user opened today, and the shelf leaves it out', () => {
    const [a, b, c, d] = [1, 2, 3, 4].map((h) => wantedGame(`W${h}`, h));
    expect(ids()).toEqual([a, b, c]);
    recordShelfShown('default', [a, b, c].map((gameId) => ({ gameId, bucket: 'shelf-wanted' as const, reason: 'wanted' as const })));
    expect(recordShelfAccepted('default', a)).toBe(true);
    expect(rotateShelf('default', [a])).toBe(1);
    const shelf = ids();
    expect(shelf).not.toContain(a);
    expect(shelf).toEqual([b, c, d]);
  });

  it('does not rotate an already dismissed event twice', () => {
    const g = wantedGame('Opened', 3);
    recordShelfShown('default', [{ gameId: g, bucket: 'shelf-wanted', reason: 'wanted' }]);
    expect(recordShelfAccepted('default', g)).toBe(true);
    expect(rotateShelf('default', [g])).toBe(1);
    const firstDismissedAt = db.select().from(recommendationEvents).get()?.dismissedAt;
    expect(rotateShelf('default', [g])).toBe(0);
    expect(db.select().from(recommendationEvents).get()?.dismissedAt).toBe(firstDismissedAt);
  });

  it('does not rotate an opened card shown on an earlier day', () => {
    const g = wantedGame('Opened yesterday', 3);
    shelfEvent(g, 1, { acceptedAt: `${day(1)}T13:00:00.000Z` });
    expect(rotateShelf('default', [g])).toBe(0);
    expect(db.select().from(recommendationEvents).get()?.dismissedAt).toBeNull();
  });
});
