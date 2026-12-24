import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { createTestDb, seedGame, seedPriceAlert, seedPriceSnapshot, seedUserGame } from './test-helpers';
import type { TestDb } from './test-helpers';
import { games, priceAlerts, userGames } from './schema';

// What replacing a stored link clears, and what it must leave alone: a wrong clear
// deletes a price the user typed, a missing one keeps a low of the new entry silent.
let db: TestDb;
vi.mock('./index', async () => ({
  getDb: () => db,
  schema: await vi.importActual('./schema'),
}));

import {
  bulkConfirmPricePaidSuggestions,
  bulkUpdateGameItadIds,
  capturePricePaidSuggestions,
  getEnrichedGameById,
  getPendingPricePaidSuggestions,
  insertPriceSnapshot,
  updateUserGame,
} from './queries';

const FIRST = 'first-entry';
const SECOND = 'second-entry';
const AT = '2026-05-01T10:00:00.000Z';

/** The Steam app id is never the id of the game, so a mix-up of the two shows. */
function linkedGame(steamAppId: number, itadGameId: string | null): number {
  return seedGame(db, { steamAppId, title: `Made-up Game ${steamAppId}`, itadGameId, isReleased: true });
}
const link = (steamAppId: number, itadGameId: string) => ({ steamAppId, itadGameId });
const linkOf = (gameId: number) =>
  db.select({ link: games.itadGameId }).from(games).where(eq(games.id, gameId)).get()?.link;

/** Refuses the new link of the game with this Steam app id, as a full or locked database would. */
const refuseLinkOf = (steamAppId: number) =>
  db.run(sql.raw(`CREATE TRIGGER refuse_link BEFORE UPDATE OF itad_game_id ON games
    WHEN NEW.steam_app_id = ${steamAppId} BEGIN SELECT RAISE(ABORT, 'refused'); END`));

beforeEach(() => {
  db = createTestDb();
});

describe('replacing a link', () => {
  const ANNOUNCED = { lastAutoAlertAt: AT, lastAutoAlertPrice: 4, pricePaidSuggested: 5 };
  let gameId: number;
  let otherId: number;

  /** Fills every field a replacement could touch, for two users of each game. */
  function fill(id: number): void {
    seedUserGame(db, id, {
      ...ANNOUNCED, isOwned: true, isWishlisted: true, personalInterest: 5, priceThreshold: 9, purchasedAtSuggested: '2026-04-30',
    });
    seedUserGame(db, id, {
      ...ANNOUNCED, userId: 'second-user', isOwned: true, pricePaid: 7, pricePaidAt: AT, purchasedAt: '2026-04-29',
      pricePaidSuggestionDismissedAt: AT, autoAlertDisabled: true,
    });
    seedPriceAlert(db, id, { targetPrice: 9, notifyOnThreshold: false, lastNotifiedAt: AT, notifiedPrice: 4 });
    // An alert that is switched off can be switched on again.
    seedPriceAlert(db, id, { userId: 'second-user', isActive: false, notifyOnAllTimeLow: false, lastNotifiedAt: AT, notifiedPrice: 4 });
  }
  const stored = () => ({
    alerts: db.select().from(priceAlerts).all(),
    memberships: db.select().from(userGames).all(),
  });

  beforeEach(() => {
    // The other game comes first, so that a mix-up of ids cannot go unseen.
    otherId = linkedGame(20, 'other-entry');
    gameId = linkedGame(10, FIRST);
    for (const id of [otherId, gameId]) fill(id);
  });

  it('clears the announced price and time of every alert of the game and the suggested price, and nothing else', () => {
    const before = stored();

    bulkUpdateGameItadIds([link(10, SECOND)]);

    expect(linkOf(gameId)).toBe(SECOND);
    expect(stored()).toEqual({
      alerts: before.alerts.map((row) =>
        row.gameId === gameId ? { ...row, lastNotifiedAt: null, notifiedPrice: null } : row),
      memberships: before.memberships.map((row) =>
        row.gameId === gameId
          ? { ...row, lastAutoAlertAt: null, lastAutoAlertPrice: null, pricePaidSuggested: null }
          : row),
    });
    expect(stored().memberships.filter((row) => row.gameId === otherId)).toEqual([
      expect.objectContaining(ANNOUNCED), expect.objectContaining(ANNOUNCED),
    ]);
  });

  it('clears again when the link goes back to the first one', () => {
    bulkUpdateGameItadIds([link(10, SECOND)]);
    db.update(priceAlerts).set({ lastNotifiedAt: AT, notifiedPrice: 4 }).run();
    db.update(userGames).set(ANNOUNCED).run();

    bulkUpdateGameItadIds([link(10, FIRST)]);

    const { alerts, memberships } = stored();
    expect(alerts.filter((row) => row.notifiedPrice === null).map((row) => row.gameId)).toEqual([gameId, gameId]);
    expect(memberships.filter((row) => row.pricePaidSuggested === null).map((row) => row.gameId)).toEqual([gameId, gameId]);
  });

  it.each([
    ['the same link is saved again', FIRST, FIRST],
    ['the game gets its first link', null, FIRST],
  ])('clears nothing when %s', (_name, had, gets) => {
    db.update(games).set({ itadGameId: had }).where(eq(games.id, gameId)).run();
    const before = stored();

    bulkUpdateGameItadIds([link(10, gets)]);

    expect(linkOf(gameId)).toBe(gets);
    expect(stored()).toEqual(before);
  });

  it('clears nothing when the new link cannot be saved', () => {
    refuseLinkOf(10);
    const before = stored();

    expect(() => bulkUpdateGameItadIds([link(10, SECOND)])).toThrow('refused');

    expect(linkOf(gameId)).toBe(FIRST);
    expect(stored()).toEqual(before);
  });

  it('clears nothing for a game saved together with one that fails', () => {
    refuseLinkOf(20);
    const before = stored();

    expect(() => bulkUpdateGameItadIds([link(10, SECOND), link(20, SECOND)])).toThrow('refused');

    expect(linkOf(gameId)).toBe(FIRST);
    expect(stored()).toEqual(before);
  });
});

describe('the suggested purchase price, as the library shows it', () => {
  let gameId: number;
  const pending = () => getPendingPricePaidSuggestions('default').map((row) => row.pricePaidSuggested);
  const recorded = () => {
    const row = db.select().from(userGames).where(eq(userGames.gameId, gameId)).get();
    return { price: row?.pricePaid, at: row?.pricePaidAt, bought: row?.purchasedAt };
  };
  const replaceLink = () => {
    bulkUpdateGameItadIds([link(10, SECOND)]);
    expect(linkOf(gameId)).toBe(SECOND);
  };

  beforeEach(() => {
    gameId = linkedGame(10, FIRST);
    seedUserGame(db, gameId, { isOwned: true });
    seedPriceSnapshot(db, gameId, { priceCurrent: 5, fetchedItadId: FIRST });
    expect(capturePricePaidSuggestions([gameId], 'default')).toHaveLength(1);
    expect(pending()).toEqual([5]);
  });

  it('goes when the link is replaced, and a price of the new entry gives a new one', () => {
    replaceLink();

    expect(pending()).toEqual([]);
    expect(getEnrichedGameById(gameId, 'default')).toMatchObject({
      pricePaidSuggested: undefined, hasPricePaidSuggestion: false,
    });

    insertPriceSnapshot({
      gameId, store: 'steam', priceCurrent: 15, priceRegular: 20, discountPercent: 25, isHistoricalLow: false,
      fetchedItadId: SECOND,
    });
    capturePricePaidSuggestions([gameId], 'default');
    expect(pending()).toEqual([15]);
  });

  it.each<[string, number, () => void]>([
    ['typed', 12, () => void updateUserGame(gameId, { pricePaid: 12, purchasedAt: '2026-04-29' }, 'default')],
    ['of 0', 0, () => void updateUserGame(gameId, { pricePaid: 0, purchasedAt: '2026-04-29' }, 'default')],
    ['confirmed', 5, () => void bulkConfirmPricePaidSuggestions([{ gameId, purchasedAt: '2026-04-29' }], 'default')],
  ])('a price %s stays with its dates', (_name, amount, record) => {
    record();
    const before = recorded();
    expect(before).toEqual({ price: amount, at: expect.any(String), bought: '2026-04-29' });

    replaceLink();

    expect(recorded()).toEqual(before);
  });
});
