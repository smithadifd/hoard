import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestDb, seedGame, seedPriceAlert, seedPriceSnapshot, seedUserGame } from './test-helpers';
import type { TestDb } from './test-helpers';
import { games, priceSnapshots, userGames } from './schema';
import { AUTO_ALERT_MIN_DEAL_SCORE, calculateDealScore } from '@/lib/scoring/engine';

let db: TestDb;
vi.mock('@/lib/db/index', async () => ({
  getDb: () => db,
  schema: await vi.importActual('@/lib/db/schema'),
}));
vi.mock('@/lib/auth-helpers', () => ({ requireUserIdFromRequest: async () => 'default' }));
vi.mock('@/lib/onboarding/milestones', () => ({ milestones: {} }));

import {
  getActivePriceAlerts,
  getAutoAlertCandidates,
  getDealScoreDistribution,
  getEnrichedGameById,
  getEnrichedGames,
  getGamesForPriceSync,
  getGamesForTriage,
  getScoringConfig,
  getUpNextQueue,
  markGameAsReleased,
  recomputeAllLatestDealScores,
  recomputeLatestSnapshotDealScore,
  setBacklogState,
  setCompletionStatus,
  setPlaytimeSource,
  setPriority,
  updateGameMetadata,
  updateGameSteamPlaytime,
  updateManualHltbData,
  updateReleaseStatus,
  upsertUserGame,
} from './queries';
import { PATCH } from '@/app/api/games/[id]/route';

const USER = 'default';
let appId = 1000;

/**
 * Story 5h and a 50h median from 120 reviews at $30 (regular $60, at its low),
 * 85% reviews, interest 3. The two bases score differently (5h → 68, 50h → 86),
 * so a missed refresh cannot hide behind an equal score.
 */
function seedTitle(overrides: Partial<typeof games.$inferInsert> = {}): number {
  return seedGame(db, {
    steamAppId: appId++,
    title: `Game ${appId}`,
    reviewScore: 85,
    hltbMain: 5,
    steamPlaytimeMedian: 50,
    steamPlaytimeSampleSize: 120,
    isReleased: true,
    ...overrides,
  });
}

function seedPrice(gameId: number, dealScore: number | null = null): number {
  return seedPriceSnapshot(db, gameId, {
    priceCurrent: 30,
    priceRegular: 60,
    discountPercent: 50,
    historicalLowPrice: 30,
    isHistoricalLow: true,
    dealScore,
  });
}

function scoreFor(hours: number | null): number {
  const { weights, thresholds } = getScoringConfig();
  return calculateDealScore({
    currentPrice: 30, regularPrice: 60, historicalLow: 30, reviewPercent: 85, hltbMainHours: hours, personalInterest: 3,
  }, weights, thresholds).overall;
}

function stored(gameId: number): number | null {
  return db.select({ s: priceSnapshots.dealScore }).from(priceSnapshots).where(eq(priceSnapshots.gameId, gameId)).get()!.s;
}

function membership(gameId: number) {
  return db.select().from(userGames).where(eq(userGames.gameId, gameId)).get();
}

function asLookup(gameId: number): void {
  db.update(games).set({ source: 'lookup' }).where(eq(games.id, gameId)).run();
}

function patch(gameId: number, body: unknown) {
  return PATCH(
    new Request(`http://localhost/api/games/${gameId}`, { method: 'PATCH', body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: String(gameId) }) },
  );
}

beforeEach(() => {
  db = createTestDb();
});

describe('fixture', () => {
  it('scores the two bases differently', () => {
    expect(scoreFor(5)).toBe(68);
    expect(scoreFor(50)).toBe(86);
  });
});

describe('new membership gets the automatic default (rule 4)', () => {
  it('C1: a fresh Steam library import creates an automatic, unstamped row scored on the median', () => {
    const id = seedTitle();
    seedPrice(id);
    upsertUserGame(id, { isOwned: true, playtimeMinutes: 0 }, USER);
    expect(membership(id)).toMatchObject({ playtimeSource: 'auto', playtimeSourceChosenAt: null });
    expect(getEnrichedGameById(id, USER)!.dealScore).toBe(scoreFor(50));
  });

  it('C2: a Steam wishlist sync of a known game creates an automatic row', () => {
    const id = seedTitle();
    upsertUserGame(id, { isWishlisted: true, wishlistedLocally: false, wishlistedAt: '2026-12-01T00:00:00.000Z' }, USER);
    expect(membership(id)).toMatchObject({ playtimeSource: 'auto', playtimeSourceChosenAt: null, isWishlisted: true });
  });

  it('C4: wishlisting a looked-up game through the API creates an automatic, unstamped row', async () => {
    const id = seedTitle();
    asLookup(id);
    expect((await patch(id, { isWishlisted: true, wishlistedLocally: true })).status).toBe(200);
    expect(membership(id)).toMatchObject({ playtimeSource: 'auto', playtimeSourceChosenAt: null, isWishlisted: true });
  });

  it('C5: choosing Story on a looked-up game creates the row, stamps the choice and rescores', async () => {
    const id = seedTitle();
    asLookup(id);
    seedPrice(id);
    expect((await patch(id, { playtimeSource: 'hltb' })).status).toBe(200);
    const row = membership(id)!;
    expect(row.playtimeSource).toBe('hltb');
    expect(row.playtimeSourceChosenAt).toEqual(expect.any(String));
    expect(stored(id)).toBe(scoreFor(5));
  });

  it('C6: a shelf drop on an owned game with no row creates an automatic row', () => {
    const id = seedTitle();
    expect(setBacklogState(id, 'dropped', USER)).toBe(true);
    expect(membership(id)).toMatchObject({ playtimeSource: 'auto', backlogState: 'dropped' });
  });

  it('C7: a lifecycle change with no row creates an automatic row', () => {
    const id = seedTitle();
    expect(setCompletionStatus(id, 'playing', USER).ok).toBe(true);
    expect(membership(id)).toMatchObject({ playtimeSource: 'auto', completionStatus: 'playing' });
  });

  it('C8: a priority with no row creates an automatic row', () => {
    const id = seedTitle();
    expect(setPriority(id, 2, USER)).toBe(true);
    expect(membership(id)).toMatchObject({ playtimeSource: 'auto', priority: 2 });
  });

  it('C9: every user_games insert sets the preference in VALUES and never in its conflict update', () => {
    const sources: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith('test-helpers.ts')) sources.push(path);
      }
    };
    walk(join(process.cwd(), 'src'));
    let sites = 0;
    for (const path of sources) {
      const text = readFileSync(path, 'utf8');
      for (const match of text.matchAll(/\.insert\(userGames\)/g)) {
        const statement = text.slice(match.index, text.indexOf('.run()', match.index));
        const [values, conflict = ''] = statement.split('.onConflictDoUpdate(');
        expect(values, `${path}: VALUES`).toContain('playtimeSource: NEW_MEMBERSHIP_PLAYTIME_PREFERENCE');
        expect(conflict, `${path}: conflict set`).not.toMatch(/playtimeSource/);
        sites++;
      }
    }
    expect(sites).toBe(4);
  });
});

describe('a conflict or re-import never changes an existing preference (rule 3)', () => {
  it('R1: a repeat library sync keeps a legacy row on story hours with its stored score', () => {
    const id = seedTitle();
    seedUserGame(db, id, { isOwned: true, playtimeSource: 'hltb' });
    seedPrice(id, scoreFor(5));
    upsertUserGame(id, { isOwned: true, playtimeMinutes: 120 }, USER);
    expect(membership(id)).toMatchObject({ playtimeSource: 'hltb', playtimeSourceChosenAt: null, playtimeMinutes: 120 });
    expect(stored(id)).toBe(scoreFor(5));
  });

  it('R2: a Steam wishlist sync reconciling a Hoard-only entry keeps an explicit Steam choice', () => {
    const id = seedTitle();
    seedUserGame(db, id, { isWishlisted: true, wishlistedLocally: true, playtimeSource: 'steam_reviews' });
    upsertUserGame(id, { isWishlisted: true, wishlistedLocally: false }, USER);
    expect(membership(id)).toMatchObject({ playtimeSource: 'steam_reviews', wishlistedLocally: false });
  });

  it('R3: a repeat sync keeps an explicit, stamped choice and its stamp', () => {
    const id = seedTitle();
    seedUserGame(db, id, { isOwned: true, playtimeSource: 'hltb', playtimeSourceChosenAt: '2026-12-01T00:00:00.000Z' });
    upsertUserGame(id, { isOwned: true, playtimeMinutes: 30 }, USER);
    expect(membership(id)).toMatchObject({ playtimeSource: 'hltb', playtimeSourceChosenAt: '2026-12-01T00:00:00.000Z' });
  });

  it('R5: a shelf drop on an existing legacy row keeps its preference', () => {
    const id = seedTitle();
    seedUserGame(db, id, { isOwned: true, playtimeSource: 'hltb' });
    setBacklogState(id, 'dropped', USER);
    setPriority(id, 1, USER);
    setCompletionStatus(id, 'playing', USER);
    expect(membership(id)).toMatchObject({ playtimeSource: 'hltb', playtimeSourceChosenAt: null });
  });
});

describe('explicit selections', () => {
  it('E1: choosing Story on an automatic row stamps it and rescores the stored key on story hours', () => {
    const id = seedTitle();
    seedUserGame(db, id, { isWishlisted: true, playtimeSource: 'auto' });
    seedPrice(id, scoreFor(50));
    expect(setPlaytimeSource(id, 'hltb', USER)).toBe(true);
    expect(membership(id)!.playtimeSource).toBe('hltb');
    expect(membership(id)!.playtimeSourceChosenAt).toEqual(expect.any(String));
    expect(stored(id)).toBe(scoreFor(5));
  });

  it('E7: choosing Automatic on a legacy row through the API stamps it and rescores on the median', async () => {
    const id = seedTitle();
    seedUserGame(db, id, { isWishlisted: true, playtimeSource: 'hltb' });
    seedPrice(id, scoreFor(5));
    expect((await patch(id, { playtimeSource: 'auto' })).status).toBe(200);
    expect(membership(id)!.playtimeSource).toBe('auto');
    expect(membership(id)!.playtimeSourceChosenAt).toEqual(expect.any(String));
    expect(stored(id)).toBe(scoreFor(50));
  });

  it('M1: entering story hours on an automatic row with nothing usable rescores on them', () => {
    const id = seedTitle({ hltbMain: null, steamPlaytimeMedian: null, steamPlaytimeSampleSize: null });
    seedUserGame(db, id, { isWishlisted: true, playtimeSource: 'auto' });
    seedPrice(id, scoreFor(null));
    updateManualHltbData(id, { hltbMain: 5 });
    expect(stored(id)).toBe(scoreFor(5));
  });
});

describe('score refresh keeps the stored key on the displayed basis', () => {
  it('S1: a lookup with no row is stored on the automatic basis', () => {
    const id = seedTitle();
    asLookup(id);
    seedPrice(id, null);
    recomputeLatestSnapshotDealScore(id);
    expect(stored(id)).toBe(scoreFor(50));
  });

  it('S1b/S3: joining a lookup whose snapshot was scored before automatic existed rescores it at once', () => {
    const id = seedTitle();
    asLookup(id);
    // Stored by the old resolver (no row read as story-first): 5h. No recompute runs before joining.
    seedPrice(id, scoreFor(5));
    upsertUserGame(id, { isWishlisted: true }, USER);
    expect(stored(id)).toBe(scoreFor(50));
    // The stored sort key equals the live badge.
    expect(getEnrichedGameById(id, USER)!.dealScore).toBe(stored(id));
  });

  it('S1c: joining through the API rescores a pre-rollout lookup snapshot too', async () => {
    const id = seedTitle();
    asLookup(id);
    seedPrice(id, scoreFor(5));
    expect((await patch(id, { isWishlisted: true, wishlistedLocally: true })).status).toBe(200);
    expect(stored(id)).toBe(scoreFor(50));
  });

  it('S2 / rule 10: a full recompute leaves legacy rows, their stored scores and the alert candidates unchanged', () => {
    const legacy = seedTitle();
    seedUserGame(db, legacy, { isWishlisted: true, playtimeSource: 'hltb' });
    const steam = seedTitle({ hltbMain: null });
    seedUserGame(db, steam, { isWishlisted: true, playtimeSource: 'steam_reviews' });
    for (const id of [legacy, steam]) {
      for (let i = 4; i >= 1; i--) {
        seedPriceSnapshot(db, id, {
          priceCurrent: 30, priceRegular: 60, historicalLowPrice: 30, isHistoricalLow: true,
          snapshotDate: new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10),
          dealScore: id === legacy ? scoreFor(5) : scoreFor(50),
        });
      }
    }
    const before = getAutoAlertCandidates(USER, 55).map((c) => [c.gameId, c.dealScore]);
    expect(recomputeAllLatestDealScores()).toBe(0);
    expect(getAutoAlertCandidates(USER, 55).map((c) => [c.gameId, c.dealScore])).toEqual(before);
    expect(membership(legacy)!.playtimeSource).toBe('hltb');
    expect(getEnrichedGameById(legacy, USER)!.dealScore).toBe(scoreFor(5));
  });

  it('S4: a new median moves an automatic row onto it', () => {
    const id = seedTitle({ steamPlaytimeMedian: null, steamPlaytimeSampleSize: null });
    seedUserGame(db, id, { isWishlisted: true, playtimeSource: 'auto' });
    seedPrice(id, scoreFor(5));
    updateGameSteamPlaytime(id, { medianHours: 50, sampleSize: 120 });
    expect(stored(id)).toBe(scoreFor(50));
  });

  it('S5: the deal-score chart buckets an automatic row on its median', () => {
    const id = seedTitle();
    seedUserGame(db, id, { isWishlisted: true, playtimeSource: 'auto' });
    seedPrice(id);
    const buckets = Object.fromEntries(getDealScoreDistribution(USER).map((b) => [b.bucket, b.count]));
    expect(buckets).toMatchObject({ Excellent: 1, Good: 0 });
  });

  describe('launch alone refreshes the stored key', () => {
    function unreleasedAuto(): number {
      const id = seedTitle({ isReleased: false });
      seedUserGame(db, id, { isWishlisted: true, playtimeSource: 'auto' });
      seedPrice(id, scoreFor(5));
      return id;
    }

    it('updateReleaseStatus', () => {
      const id = unreleasedAuto();
      updateReleaseStatus(id, { isReleased: true });
      expect(stored(id)).toBe(scoreFor(50));
    });

    it('updateGameMetadata without a review score', () => {
      const id = unreleasedAuto();
      updateGameMetadata(id, { isReleased: true });
      expect(stored(id)).toBe(scoreFor(50));
    });

    it('markGameAsReleased', () => {
      const id = unreleasedAuto();
      markGameAsReleased(id);
      expect(stored(id)).toBe(scoreFor(50));
    });
  });

  it('Y2: price sync reads the sample size and story origin the policy needs', () => {
    const id = seedTitle({ hltbManual: true });
    seedUserGame(db, id, { isWishlisted: true, playtimeSource: 'auto' });
    expect(getGamesForPriceSync(USER)).toEqual([
      expect.objectContaining({ id, playtimeSource: 'auto', steamPlaytimeSampleSize: 120, hltbManual: true }),
    ]);
  });
});

describe('lookups and lists carry the preference (rule 1)', () => {
  it('D2: a lookup shows the automatic basis, and joining keeps the same basis and score', async () => {
    const id = seedTitle();
    asLookup(id);
    seedPrice(id, scoreFor(50));
    const before = getEnrichedGameById(id, USER)!;
    expect(before.playtimeSource).toBe('auto');
    expect(before.dealScore).toBe(scoreFor(50));
    await patch(id, { isWishlisted: true, wishlistedLocally: true });
    const after = getEnrichedGameById(id, USER)!;
    expect(after.playtimeSource).toBe('auto');
    expect(after.dealScore).toBe(before.dealScore);
  });

  it('D5: triage keeps an automatic row automatic', () => {
    const id = seedTitle();
    seedUserGame(db, id, { isWishlisted: true, playtimeSource: 'auto', playtimeSourceChosenAt: '2026-12-01T00:00:00.000Z' });
    expect(getGamesForTriage('wishlist', USER)).toEqual([
      expect.objectContaining({ id, playtimeSource: 'auto', playtimeSourceChosenAt: '2026-12-01T00:00:00.000Z' }),
    ]);
  });

  it('D6: the library list keeps an automatic row automatic', () => {
    const id = seedTitle();
    seedUserGame(db, id, { isWishlisted: true, playtimeSource: 'auto' });
    const listed = getEnrichedGames({ view: 'wishlist' }, 1, 24, USER).games.find((g) => g.id === id)!;
    expect(listed.playtimeSource).toBe('auto');
    expect(listed.playtimeSourceChosenAt).toBeUndefined();
  });
});

describe('alert queries return the purchase-basis inputs', () => {
  /** A released, wishlisted game at its low with a fresh price and a score over the auto-alert gate. */
  function seedAlertable(membershipOverrides: { isWatchlisted?: boolean } = {}): number {
    const id = seedTitle();
    // 'steam_reviews' is not the column default, so the value can only come from this row.
    seedUserGame(db, id, { isWishlisted: true, playtimeSource: 'steam_reviews', ...membershipOverrides });
    seedPrice(id, scoreFor(50));
    return id;
  }

  const inputs = { playtimeSource: 'steam_reviews', steamPlaytimeMedian: 50, isReleased: true };

  it('getActivePriceAlerts carries them on a watched game', () => {
    const id = seedAlertable({ isWatchlisted: true });
    seedPriceAlert(db, id);
    expect(getActivePriceAlerts(USER)).toEqual([expect.objectContaining({ gameId: id, ...inputs })]);
  });

  it('getAutoAlertCandidates carries them on a wishlisted game with no alert', () => {
    const id = seedAlertable();
    expect(getAutoAlertCandidates(USER, AUTO_ALERT_MIN_DEAL_SCORE)).toEqual([
      expect.objectContaining({ gameId: id, ...inputs }),
    ]);
  });
});

describe('reviewer time never claims story progress (rule 6)', () => {
  it('V4: a median-only game is never "finish soon", whatever its preference', () => {
    for (const playtimeSource of ['auto', 'hltb']) {
      db = createTestDb();
      const id = seedTitle({ hltbMain: null, steamPlaytimeMedian: 10 });
      seedUserGame(db, id, { isOwned: true, playtimeSource, playtimeMinutes: 480, completionStatus: 'playing' });
      const entry = getUpNextQueue(USER).find((e) => e.gameId === id)!;
      expect(entry.bucket, playtimeSource).not.toBe('finish-soon');
    }
  });

  it('V5: story hours still put a game near its end in "finish soon"', () => {
    const id = seedTitle({ hltbMain: 10, steamPlaytimeMedian: 40 });
    seedUserGame(db, id, { isOwned: true, playtimeSource: 'hltb', playtimeMinutes: 480, completionStatus: 'playing' });
    expect(getUpNextQueue(USER).find((e) => e.gameId === id)!.bucket).toBe('finish-soon');
  });

  it('V7: a strict short-game filter never matches on reviewer time', () => {
    const median = seedTitle({ hltbMain: null, steamPlaytimeMedian: 5 });
    seedUserGame(db, median, { isWishlisted: true, playtimeSource: 'auto' });
    const story = seedTitle({ hltbMain: 5 });
    seedUserGame(db, story, { isWishlisted: true, playtimeSource: 'auto' });
    const ids = getEnrichedGames({ view: 'wishlist', maxHours: 10, strictFilters: true }, 1, 24, USER).games.map((g) => g.id);
    expect(ids).toEqual([story]);
  });

  it('V2: a legacy row graded against the median says so, with the same tier as before', () => {
    const id = seedTitle({ hltbMain: null, steamPlaytimeMedian: 30 });
    seedUserGame(db, id, { isOwned: true, playtimeSource: 'hltb', playtimeMinutes: 24 * 60 });
    const game = getEnrichedGameById(id, USER)!;
    expect(game.valueReceivedTier).toBe('realized');
    expect(game.valueReceivedSummary).toBe("24h played of ~30h reviewers' median — value realized");
  });
});

describe('SQL and TypeScript agree on the value-received baseline (rule 9)', () => {
  it('P1: the SQL tier filter matches the per-card tier for every preference, story and median cell', () => {
    const ids: number[] = [];
    for (const playtimeSource of ['auto', 'hltb', 'steam_reviews']) {
      for (const hltbMain of [null, 20]) {
        for (const steamPlaytimeMedian of [null, 50]) {
          for (const isReleased of [true, false]) {
            const id = seedTitle({ hltbMain, steamPlaytimeMedian, isReleased });
            seedUserGame(db, id, { isOwned: true, playtimeSource, playtimeMinutes: 18 * 60 });
            ids.push(id);
          }
        }
      }
    }
    const all = getEnrichedGames({ view: 'library' }, 1, 100, USER).games;
    expect(all).toHaveLength(ids.length);
    for (const tier of ['exceeded', 'realized', 'approaching', 'unrealized'] as const) {
      const sql = getEnrichedGames({ view: 'library', valueReceivedTier: tier }, 1, 100, USER).games.map((g) => g.id).sort();
      const ts = all.filter((g) => g.valueReceivedLens !== 'none' && g.valueReceivedTier === tier).map((g) => g.id).sort();
      expect(sql, tier).toEqual(ts);
    }
    // An automatic row with story hours is graded on them (18/20), not the 50h median.
    const autoStory = all.find((g) => g.playtimeSource === 'auto' && g.hltbMain === 20 && g.steamPlaytimeMedian === 50 && g.isReleased)!;
    expect(autoStory.valueReceivedTier).toBe('realized');
  });
});
