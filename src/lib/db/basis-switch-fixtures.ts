/**
 * Shared fixtures for the tests of moving older games to the Automatic basis.
 *
 * The default game: released, on user A's wishlist, story-first and never
 * chosen; story 20h, reviewers' median 50h from 120 reviews; $30 now, $60
 * regular, at its $30 low; 85% reviews, interest 3. Both bases score 86, so a
 * case that relies on a score change uses SHORT_STORY (5h: 68 on Story, 86 on
 * Automatic) or CROSSES_55 (50 on Story, 60 on Automatic).
 */

import { eq, sql } from 'drizzle-orm';
import { games, priceSnapshots, userGames } from './schema';
import { seedGame, seedPriceSnapshot, seedUserGame, type TestDb } from './test-helpers';

export const USER_A = 'user-a';
export const USER_B = 'user-b';

type GameValues = Partial<typeof games.$inferInsert>;
type MembershipValues = Partial<typeof userGames.$inferInsert>;
type PriceValues = Partial<typeof priceSnapshots.$inferInsert>;

export interface OlderGameOptions {
  game?: GameValues;
  /** null = this user has no membership. */
  membership?: MembershipValues | null;
  /** null = no price row. */
  price?: PriceValues | null;
}

/** 5h of story: 68 on Story, 86 on Automatic. */
export const SHORT_STORY = { game: { hltbMain: 5 }, price: { dealScore: 68 } } satisfies OlderGameOptions;

/** Crosses the auto-alert score: 50 on Story, 60 on Automatic. */
export const CROSSES_55 = {
  game: { hltbMain: 5, steamPlaytimeMedian: 12, reviewScore: 70 },
  membership: { personalInterest: 1 },
  price: { dealScore: 50 },
} satisfies OlderGameOptions;

let nextAppId = 5000;

/** YYYY-MM-DD (UTC), `daysAgo` days before today. */
export function day(daysAgo: number): string {
  return new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
}

export function seedPrice(db: TestDb, gameId: number, overrides: PriceValues = {}): number {
  return seedPriceSnapshot(db, gameId, {
    priceCurrent: 30,
    priceRegular: 60,
    discountPercent: 50,
    historicalLowPrice: 30,
    isHistoricalLow: true,
    dealScore: 86,
    ...overrides,
  });
}

export function seedOlderGame(db: TestDb, options: OlderGameOptions = {}): number {
  const appId = nextAppId++;
  const id = seedGame(db, {
    steamAppId: appId,
    title: `Game ${appId}`,
    reviewScore: 85,
    hltbMain: 20,
    steamPlaytimeMedian: 50,
    steamPlaytimeSampleSize: 120,
    isReleased: true,
    ...options.game,
  });
  if (options.membership !== null) {
    seedUserGame(db, id, { userId: USER_A, isWishlisted: true, playtimeSource: 'hltb', ...options.membership });
  }
  if (options.price !== null) seedPrice(db, id, options.price);
  return id;
}

/** Four earlier days at $45, so today's $30 is a new low. */
export function seedNewLowHistory(db: TestDb, gameId: number): void {
  for (let daysAgo = 4; daysAgo >= 1; daysAgo--) {
    seedPrice(db, gameId, {
      priceCurrent: 45, discountPercent: 25, historicalLowPrice: 45, isHistoricalLow: false, dealScore: 40,
      snapshotDate: day(daysAgo),
    });
  }
}

/** $30 a month ago, then three weeks at $45, so today's $30 is a repeat. */
export function seedRepeatLowHistory(db: TestDb, gameId: number): void {
  seedPrice(db, gameId, { dealScore: 40, snapshotDate: day(30) });
  for (const daysAgo of [20, 10, 1]) {
    seedPrice(db, gameId, {
      priceCurrent: 45, discountPercent: 25, isHistoricalLow: false, dealScore: 40, snapshotDate: day(daysAgo),
    });
  }
}

/** Every row of every table a preview or a rejected confirm must leave alone. */
export function dump(db: TestDb): Record<string, unknown[]> {
  const tables = ['user_games', 'games', 'price_snapshots', 'price_alerts', 'notifications', 'settings', 'sync_log'];
  return Object.fromEntries(
    tables.map((table) => [table, db.all(sql`SELECT * FROM ${sql.identifier(table)} ORDER BY rowid`)]),
  );
}

export function membership(db: TestDb, gameId: number, userId: string = USER_A) {
  return db.select().from(userGames).where(eq(userGames.gameId, gameId)).all().find((row) => row.userId === userId)!;
}

/** Stored deal scores of a game's price rows, oldest day first. */
export function storedScores(db: TestDb, gameId: number): Array<number | null> {
  return db
    .select({ score: priceSnapshots.dealScore })
    .from(priceSnapshots)
    .where(eq(priceSnapshots.gameId, gameId))
    .orderBy(priceSnapshots.snapshotDate, priceSnapshots.id)
    .all()
    .map((row) => row.score);
}
