import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { and, eq, sql } from 'drizzle-orm';
import { games, notifications, priceAlerts, priceSnapshots } from '@/lib/db/schema';
import { createTestDb, seedPriceAlert, seedUserGame, type TestDb } from '@/lib/db/test-helpers';
import {
  CROSSES_55,
  SHORT_STORY,
  USER_A,
  USER_B,
  day,
  dump,
  membership,
  seedNewLowHistory,
  seedOlderGame,
  seedPrice,
  seedRepeatLowHistory,
  storedScores,
} from '@/lib/db/basis-switch-fixtures';
import type { BasisPreviewRow } from '@/lib/scoring/basisPreview';

// The real routes, query layer and alert check; only the database handle, the
// signed-in user, the milestone hook and the Discord client are replaced.
let db: TestDb;
const discord = vi.hoisted(() => ({ sendPriceAlert: vi.fn(), sendAtlDigest: vi.fn() }));
vi.mock('@/lib/db/index', async () => ({
  getDb: () => db,
  schema: await vi.importActual('@/lib/db/schema'),
}));
vi.mock('@/lib/auth-helpers', () => ({ requireUserIdFromRequest: async () => USER_A }));
vi.mock('@/lib/onboarding/milestones', () => ({ milestones: { firstDeal: async () => {} } }));
vi.mock('@/lib/discord/client', () => ({ getDiscordClient: () => discord }));

import {
  getAutomaticBasisPreview,
  getEnrichedGameById,
  getEnrichedGames,
  getScoringConfig,
  recomputeLatestSnapshotDealScore,
  setPlaytimeSource,
  updateGameSteamPlaytime,
} from '@/lib/db/queries';
import { calculateDealScore, purchaseBasisLabel, resolvePurchaseBasis } from '@/lib/scoring/engine';
import { checkPriceAlerts } from '@/lib/sync/alerts';
import { PATCH } from '@/app/api/games/[id]/route';
import { POST } from './route';

const EARLIER = '2026-12-01T00:00:00.000Z';

beforeEach(() => {
  db = createTestDb();
  // Replace the scoring settings cached by the previous test.
  getScoringConfig({ fresh: true });
  discord.sendPriceAlert.mockReset().mockResolvedValue(true);
  discord.sendAtlDigest.mockReset().mockResolvedValue(true);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function previewRow(id: number): BasisPreviewRow | undefined {
  return getAutomaticBasisPreview(USER_A).rows.find((row) => row.gameId === id);
}

function entriesFor(...ids: number[]): Array<{ gameId: number; token: string }> {
  return ids.map((id) => ({ gameId: id, token: previewRow(id)!.token }));
}

function send(entries: Array<{ gameId: number; token: string }>): Promise<Response> {
  return POST(new NextRequest('http://localhost:3000/api/games/purchase-basis', {
    method: 'POST',
    body: JSON.stringify({ entries }),
  }));
}

/** Preview and confirm these games; every one must be applied. */
async function confirm(...ids: number[]): Promise<void> {
  const res = await send(entriesFor(...ids));
  expect(res.status).toBe(200);
  expect((await res.json()).data).toEqual({ applied: ids, alreadyApplied: [] });
}

describe('what a confirm writes', () => {
  it('W1: only the confirmed game', async () => {
    const chosen = seedOlderGame(db);
    const other = seedOlderGame(db);
    const otherBefore = membership(db, other);
    await confirm(chosen);
    expect(membership(db, chosen)).toMatchObject({ playtimeSource: 'auto', playtimeSourceChosenAt: expect.any(String) });
    expect(membership(db, other)).toEqual(otherBefore);
  });

  it("W2: never another user's row for the same game", async () => {
    const id = seedOlderGame(db);
    seedUserGame(db, id, { userId: USER_B, isWishlisted: true });
    const theirs = membership(db, id, USER_B);
    await confirm(id);
    expect(membership(db, id).playtimeSource).toBe('auto');
    expect(membership(db, id, USER_B)).toEqual(theirs);
  });

  it('W3: one stamp for the batch, labelled as a choice and never offered again', async () => {
    const a = seedOlderGame(db);
    const b = seedOlderGame(db);
    const started = new Date().toISOString();
    await confirm(a, b);
    const stamp = membership(db, a).playtimeSourceChosenAt!;
    expect(stamp).toEqual(expect.any(String));
    expect(stamp >= started && stamp <= new Date().toISOString()).toBe(true);
    expect(membership(db, b).playtimeSourceChosenAt).toBe(stamp);

    const game = getEnrichedGameById(a, USER_A)!;
    const basis = resolvePurchaseBasis({
      playtimePreference: game.playtimeSource ?? null,
      hltbMain: game.hltbMain ?? null,
      hltbManual: game.hltbManual ?? null,
      steamPlaytimeMedian: game.steamPlaytimeMedian ?? null,
      steamPlaytimeSampleSize: game.steamPlaytimeSampleSize ?? null,
      isReleased: game.isReleased ?? null,
    });
    expect(purchaseBasisLabel(basis, game.playtimeSourceChosenAt)).toMatch(/^Automatic, your choice: ~50h/);
    expect(getAutomaticBasisPreview(USER_A).rows).toEqual([]);
  });

  it('W4: the previewed score, stored and live, on the list and the game page', async () => {
    const id = seedOlderGame(db, SHORT_STORY);
    expect(storedScores(db, id)).toEqual([68]);
    expect(previewRow(id)!.automatic.score).toBe(86);
    await confirm(id);
    expect(storedScores(db, id)).toEqual([86]);
    expect(getEnrichedGames({ view: 'wishlist' }, 1, 24, USER_A).games.map((g) => g.dealScore)).toEqual([86]);
    expect(getEnrichedGameById(id, USER_A)!.dealScore).toBe(86);
  });

  it("W5: this user's score, not another user's whose row is read first", async () => {
    const id = seedOlderGame(db, { ...SHORT_STORY, membership: null });
    seedUserGame(db, id, { userId: USER_B, isWishlisted: true });
    seedUserGame(db, id, { userId: USER_A, isWishlisted: true });
    await confirm(id);
    expect(membership(db, id, USER_B).playtimeSource).toBe('hltb');
    expect(storedScores(db, id)).toEqual([86]);
  });

  it('W6: every row of the latest price day and no older one', async () => {
    const id = seedOlderGame(db, SHORT_STORY);
    for (const daysAgo of [4, 3, 2, 1]) seedPrice(db, id, { dealScore: 11, snapshotDate: day(daysAgo) });
    seedPrice(db, id, { store: 'gog', priceCurrent: 35, dealScore: 12 });
    const olderRows = () =>
      db.select().from(priceSnapshots).where(eq(priceSnapshots.gameId, id)).all()
        .filter((row) => row.snapshotDate !== day(0));
    const before = olderRows();
    expect(before).toHaveLength(4);
    await confirm(id);
    expect(olderRows()).toEqual(before);
    const { weights, thresholds } = getScoringConfig();
    const at35 = calculateDealScore({
      currentPrice: 35, regularPrice: 60, historicalLow: 30, reviewPercent: 85, hltbMainHours: 50, personalInterest: 3,
    }, weights, thresholds).overall;
    expect(at35).not.toBe(86);
    expect(storedScores(db, id)).toEqual([11, 11, 11, 11, 86, at35]);
  });

  it('W7: story hours the user entered stay saved', async () => {
    const id = seedOlderGame(db, { game: { hltbManual: true } });
    const before = db.select().from(games).where(eq(games.id, id)).get();
    expect(before).toMatchObject({ hltbMain: 20, hltbManual: true });
    await confirm(id);
    expect(db.select().from(games).where(eq(games.id, id)).get()).toEqual(before);
  });

  it('W8: nothing at all when a later score refresh fails', async () => {
    const first = seedOlderGame(db, SHORT_STORY);
    const second = seedOlderGame(db, SHORT_STORY);
    const entries = entriesFor(first, second);
    db.run(sql.raw(`
      CREATE TRIGGER refuse_second BEFORE UPDATE OF deal_score ON price_snapshots WHEN NEW.game_id = ${second}
      BEGIN SELECT RAISE(ABORT, 'refused'); END
    `));
    const before = dump(db);
    const res = await send(entries);
    expect(res.status).toBe(500);
    expect(dump(db)).toEqual(before);
  });

  it('W9: a game that changes nothing today moves when a median arrives', async () => {
    const id = seedOlderGame(db, {
      game: { hltbMain: 5, steamPlaytimeMedian: null, steamPlaytimeSampleSize: null },
      price: { dealScore: 68 },
    });
    expect(previewRow(id)!.changesNow).toBe(false);
    await confirm(id);
    expect(membership(db, id).playtimeSource).toBe('auto');
    expect(getEnrichedGameById(id, USER_A)).toMatchObject({ dealScore: 68, dollarsPerHour: 30 / 5 });

    updateGameSteamPlaytime(id, { medianHours: 50, sampleSize: 120 });
    expect(getEnrichedGameById(id, USER_A)).toMatchObject({ dealScore: 86, dollarsPerHour: 30 / 50 });
    expect(storedScores(db, id)).toEqual([86]);
  });

  it('W10: a game with no price is switched, and no price row appears', async () => {
    const id = seedOlderGame(db, { price: null });
    await confirm(id);
    expect(membership(db, id).playtimeSource).toBe('auto');
    expect(storedScores(db, id)).toEqual([]);
  });

  it('W11: a free game is switched and keeps its stored score', async () => {
    const id = seedOlderGame(db, { price: { priceCurrent: 0, historicalLowPrice: 0, dealScore: 77 } });
    await confirm(id);
    expect(membership(db, id).playtimeSource).toBe('auto');
    expect(storedScores(db, id)).toEqual([77]);
  });

  it('W12: Value Received does not move', async () => {
    // No price paid, so the tier is graded on hours played against the baseline.
    const id = seedOlderGame(db, {
      membership: { isWishlisted: false, isOwned: true, playtimeMinutes: 18 * 60 },
    });
    const valueReceived = () => {
      const { valueReceivedTier, valueReceivedSummary, completionRatio } = getEnrichedGameById(id, USER_A)!;
      return { valueReceivedTier, valueReceivedSummary, completionRatio };
    };
    const before = valueReceived();
    expect(before.completionRatio).toBe(18 / 20);
    await confirm(id);
    expect(membership(db, id).playtimeSource).toBe('auto');
    expect(valueReceived()).toEqual(before);
  });
});

describe('repeating a confirm, and going back', () => {
  it('R1: the same request again writes nothing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const id = seedOlderGame(db, SHORT_STORY);
    const entries = entriesFor(id);
    expect((await send(entries)).status).toBe(200);
    const before = dump(db);
    vi.setSystemTime(Date.now() + 5_000);
    const res = await send(entries);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ applied: [], alreadyApplied: [id] });
    expect(dump(db)).toEqual(before);
  });

  it('R2: a request with one game already moved applies the other', async () => {
    const done = seedOlderGame(db);
    const pending = seedOlderGame(db);
    const entries = entriesFor(done, pending);
    expect((await send([entries[0]])).status).toBe(200);
    const res = await send(entries);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ applied: [pending], alreadyApplied: [done] });
  });

  it('R3: an old request cannot undo a later Story choice', async () => {
    const id = seedOlderGame(db);
    const entries = entriesFor(id);
    expect((await send(entries)).status).toBe(200);
    setPlaytimeSource(id, 'hltb', USER_A);
    const before = dump(db);
    expect((await send(entries)).status).toBe(409);
    expect(membership(db, id).playtimeSource).toBe('hltb');
    expect(dump(db)).toEqual(before);
  });

  it('R4: an old request after a price change is rejected', async () => {
    const id = seedOlderGame(db);
    const entries = entriesFor(id);
    expect((await send(entries)).status).toBe(200);
    db.update(priceSnapshots).set({ priceCurrent: 29, historicalLowPrice: 29 }).where(eq(priceSnapshots.gameId, id)).run();
    const before = dump(db);
    expect((await send(entries)).status).toBe(409);
    expect(dump(db)).toEqual(before);
  });

  it('R5: Story on the game page brings the old score back and is not offered again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const id = seedOlderGame(db, SHORT_STORY);
    await confirm(id);
    const switchedAt = membership(db, id).playtimeSourceChosenAt!;
    expect(storedScores(db, id)).toEqual([86]);

    vi.setSystemTime(Date.now() + 5_000);
    const res = await PATCH(
      new Request(`http://localhost:3000/api/games/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ playtimeSource: 'hltb' }),
      }),
      { params: Promise.resolve({ id: String(id) }) },
    );
    expect(res.status).toBe(200);
    expect(membership(db, id).playtimeSource).toBe('hltb');
    expect(membership(db, id).playtimeSourceChosenAt! > switchedAt).toBe(true);
    expect(storedScores(db, id)).toEqual([68]);
    expect(getEnrichedGameById(id, USER_A)!.dealScore).toBe(68);
    expect(previewRow(id)).toBeUndefined();
  });
});

describe('a switch is not price news', () => {
  const checkAlerts = () => checkPriceAlerts(undefined, USER_A);

  /** In-app alerts for this one game; a digest links to the wishlist instead. */
  function individualAlerts(id: number) {
    return db.select().from(notifications).where(eq(notifications.link, `/games/${id}`)).all();
  }

  /** The games of every in-app digest, in order. */
  function digestGames(): number[] {
    return db.select().from(notifications).where(eq(notifications.link, '/wishlist')).all()
      .flatMap((row) => (JSON.parse(row.metadata!) as { games: Array<{ gameId: number }> }).games.map((g) => g.gameId));
  }

  /** A new low whose stored score goes from 50 to 60 when switched. */
  function seedCrossing(overrides: { membership?: object; price?: object } = {}): number {
    const id = seedOlderGame(db, {
      game: CROSSES_55.game,
      membership: { ...CROSSES_55.membership, ...overrides.membership },
      price: { ...CROSSES_55.price, ...overrides.price },
    });
    seedNewLowHistory(db, id);
    return id;
  }

  /** The stored score of the latest price day. */
  const storedNow = (id: number) => storedScores(db, id).at(-1);

  it('A1: the confirm itself sends and logs nothing', async () => {
    const id = seedOlderGame(db);
    seedNewLowHistory(db, id);
    await confirm(id);
    expect(discord.sendPriceAlert).not.toHaveBeenCalled();
    expect(discord.sendAtlDigest).not.toHaveBeenCalled();
    expect(dump(db)).toMatchObject({ notifications: [], sync_log: [], price_alerts: [] });
  });

  it('A2: an unchanged price is not announced as a new low', async () => {
    const id = seedCrossing();
    expect(storedNow(id)).toBe(50);
    await confirm(id);
    expect(storedNow(id)).toBe(60);
    await checkAlerts();
    expect(individualAlerts(id)).toEqual([]);
    expect(discord.sendPriceAlert).not.toHaveBeenCalled();
    // Read by the check, so the silence is the hold and not a missing candidate.
    expect(digestGames()).toEqual([id]);
  });

  it('A3: a strictly lower price still is', async () => {
    const id = seedCrossing();
    await confirm(id);
    db.update(priceSnapshots)
      .set({ priceCurrent: 25, historicalLowPrice: 25 })
      .where(and(eq(priceSnapshots.gameId, id), eq(priceSnapshots.snapshotDate, day(0))))
      .run();
    recomputeLatestSnapshotDealScore(id, USER_A);
    await checkAlerts();
    expect(individualAlerts(id)).toHaveLength(1);
  });

  it('A4: an alert that was already due is not lost', async () => {
    const id = seedCrossing({ price: { dealScore: 60 } });
    await confirm(id);
    expect(membership(db, id).lastAutoAlertPrice).toBeNull();
    await checkAlerts();
    expect(individualAlerts(id)).toHaveLength(1);
  });

  it.each([null, EARLIER])('A5: the time of the last alert stays %s', async (lastAutoAlertAt) => {
    const id = seedCrossing({ membership: { lastAutoAlertAt } });
    await confirm(id);
    expect(membership(db, id)).toMatchObject({ lastAutoAlertPrice: 30, lastAutoAlertAt });
  });

  it('A6: a lower price already announced stays', async () => {
    const id = seedCrossing({ membership: { lastAutoAlertAt: EARLIER, lastAutoAlertPrice: 25 } });
    await confirm(id);
    expect(storedNow(id)).toBe(60);
    expect(membership(db, id).lastAutoAlertPrice).toBe(25);
  });

  it('A7: a repeat low is listed once in the daily digest and not alerted', async () => {
    const id = seedOlderGame(db, CROSSES_55);
    seedRepeatLowHistory(db, id);
    await confirm(id);
    await checkAlerts();
    expect(digestGames()).toEqual([id]);
    expect(individualAlerts(id)).toEqual([]);
  });

  it('A8: a price target the game has not reached stays as it was', async () => {
    const id = seedCrossing({ membership: { isWatchlisted: true } });
    seedPriceAlert(db, id, { userId: USER_A, targetPrice: 25, notifyOnAllTimeLow: false });
    await confirm(id);
    await checkAlerts();
    expect(individualAlerts(id)).toEqual([]);
    expect(db.select().from(priceAlerts).all()).toMatchObject([{ targetPrice: 25, lastNotifiedAt: null }]);
  });

  it('A9: no price is held for a game that is not at its low', async () => {
    const id = seedOlderGame(db, {
      game: CROSSES_55.game,
      membership: { personalInterest: 2 },
      price: { historicalLowPrice: 20, isHistoricalLow: false, dealScore: 48 },
    });
    expect(previewRow(id)!.current.score).toBe(48);
    await confirm(id);
    expect(storedNow(id)).toBe(58);
    expect(membership(db, id).lastAutoAlertPrice).toBeNull();
  });

  it('A10: a missing stored score counts as below the alert score', async () => {
    const id = seedCrossing({ price: { dealScore: null } });
    await confirm(id);
    expect(membership(db, id).lastAutoAlertPrice).toBe(30);
    await checkAlerts();
    expect(individualAlerts(id)).toEqual([]);
  });

  it('A11: no price is held for a game that is only watched', async () => {
    const id = seedCrossing({ membership: { isWishlisted: false, isWatchlisted: true } });
    await confirm(id);
    expect(storedNow(id)).toBe(60);
    expect(membership(db, id).lastAutoAlertPrice).toBeNull();
  });

  it('A12: a price target already reached still alerts, on the price', async () => {
    const id = seedOlderGame(db, { membership: { isWatchlisted: true } });
    seedNewLowHistory(db, id);
    seedPriceAlert(db, id, { userId: USER_A, targetPrice: 40, notifyOnAllTimeLow: false });
    await confirm(id);
    await checkAlerts();
    const alerts = individualAlerts(id);
    expect(alerts).toHaveLength(1);
    expect(JSON.parse(alerts[0].metadata!)).toMatchObject({ currentPrice: 30 });
    expect(db.select().from(priceAlerts).all()).toMatchObject([{ targetPrice: 40, notifiedPrice: 30 }]);
  });

  it('A13: no price is held for a game at its low that stays below the alert score', async () => {
    // An 8h median instead of 12h: 54 on Automatic, one point short.
    const id = seedOlderGame(db, { ...CROSSES_55, game: { ...CROSSES_55.game, steamPlaytimeMedian: 8 } });
    seedNewLowHistory(db, id);
    // Differs only in its median, so the score after the switch is what decides.
    const crossing = seedCrossing();
    expect(previewRow(id)).toMatchObject({
      isWishlisted: true, priceCurrent: 30, current: { score: 50 }, automatic: { score: 54 },
    });
    expect(storedNow(id)).toBe(50);
    await confirm(id, crossing);
    expect([storedNow(id), storedNow(crossing)]).toEqual([54, 60]);
    expect(membership(db, id).lastAutoAlertPrice).toBeNull();
    expect(membership(db, crossing).lastAutoAlertPrice).toBe(30);
  });

  it('A14: a score of exactly the alert score after the switch holds the price', async () => {
    // 74% reviews and an 8h median: 51 on Story, 55 on Automatic.
    const id = seedOlderGame(db, {
      ...CROSSES_55,
      game: { ...CROSSES_55.game, reviewScore: 74, steamPlaytimeMedian: 8 },
      price: { dealScore: 51 },
    });
    seedNewLowHistory(db, id);
    expect(previewRow(id)).toMatchObject({ current: { score: 51 }, automatic: { score: 55 } });
    expect(storedNow(id)).toBe(51);
    expect(membership(db, id).lastAutoAlertPrice).toBeNull();
    await confirm(id);
    expect(storedNow(id)).toBe(55);
    expect(membership(db, id).lastAutoAlertPrice).toBe(30);
  });
});
