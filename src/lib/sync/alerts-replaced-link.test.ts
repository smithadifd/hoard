import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, seedGame, seedPriceAlert, seedPriceSnapshot, seedSetting, seedUserGame } from '../db/test-helpers';
import type { TestDb } from '../db/test-helpers';
import { notifications, priceAlerts, settings, userGames } from '../db/schema';

// Alerts are read first and sent one after another. A link replaced meanwhile makes the
// queued prices those of another entry. Real queries, evaluation, dispatch and in-app
// rows on an in-memory database; only the config and the Discord client are faked.
let db: TestDb;
vi.mock('@/lib/db/index', async () => ({
  getDb: () => db,
  schema: await vi.importActual('@/lib/db/schema'),
}));
vi.mock('../config', () => ({
  getEffectiveConfig: () => ({ alertThrottleHours: 24, atlDigestHour: 0 }),
}));

/** Runs while a message is on its way, with the titles in it. */
let duringSend: (titles: string[]) => void;
const sent: string[][] = [];
const deliver = async (titles: string[]) => {
  sent.push(titles);
  await Promise.resolve();
  duringSend(titles);
  return true;
};
vi.mock('../discord/client', () => ({
  getDiscordClient: () => ({
    sendPriceAlert: ({ title }: { title: string }) => deliver([title]),
    sendAtlDigest: (games: Array<{ title: string }>) => deliver(games.map(({ title }) => title)),
  }),
}));
vi.mock('../onboarding/milestones', () => ({ milestones: { firstDeal: vi.fn() } }));

import {
  bulkInsertPriceSnapshots,
  bulkUpdateGameItadIds,
  insertPriceSnapshot,
  markPriceHistoryBackfilled,
  updateAlertLastNotified,
  updateAutoAlertLastNotified,
} from '../db/queries';
import { checkPriceAlerts, localDateKey } from './alerts';

const FIRST = 'First in the queue';
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

const KINDS = ['explicit', 'auto'] as const;
type Kind = (typeof KINDS)[number];
/** What an alert becomes: a message of its own, a line of the daily digest, or a short-history line. */
const TYPES = ['individual', 'digest', 'short-history'] as const;
type AlertType = (typeof TYPES)[number];

let nextAppId: number;
const appIds = new Map<string, number>();

function seedAlert(title: string, kind: Kind, type: AlertType, itadGameId: string | null = `${title} link`): number {
  const steamAppId = nextAppId++;
  appIds.set(title, steamAppId);
  const gameId = seedGame(db, {
    steamAppId, title, itadGameId, isReleased: true,
    releaseDate: type === 'short-history' ? 'Jan 1, 2020' : ago(40),
    priceHistoryBackfilledAt: new Date(),
  });
  seedUserGame(db, gameId, { isWishlisted: true, isWatchlisted: true });
  if (kind === 'explicit') seedPriceAlert(db, gameId, { targetPrice: null });

  const history = { store: 'A', priceRegular: 20, createdAt: '2020-01-01 00:00:00', fetchedItadId: itadGameId };
  seedPriceSnapshot(db, gameId, { ...history, snapshotDate: ago(40), priceCurrent: 10 });
  seedPriceSnapshot(db, gameId, { ...history, snapshotDate: ago(39), priceCurrent: 20, discountPercent: 0 });
  seedPriceSnapshot(db, gameId, {
    store: 'A', snapshotDate: ago(0), priceCurrent: type === 'digest' ? 10 : 9, priceRegular: 20,
    isHistoricalLow: true, dealScore: 90, observedAt: new Date().toISOString(), fetchedItadId: itadGameId,
  });
  return gameId;
}

/** A message that always goes out on its own, before every other one. */
function seedFirst(): void {
  const gameId = seedAlert(FIRST, 'explicit', 'digest');
  db.update(priceAlerts).set({ targetPrice: 50 }).where(eq(priceAlerts.gameId, gameId)).run();
}

const setLink = (title: string, itadGameId: string) => {
  const steamAppId = appIds.get(title);
  if (steamAppId === undefined) throw new Error(`No game ${title}`);
  bulkUpdateGameItadIds([{ steamAppId, itadGameId }]);
};
const replaceLink = (title: string) => setLink(title, 'another entry');

const announced = (gameId: number, kind: Kind) =>
  kind === 'explicit'
    ? db.select({ at: priceAlerts.lastNotifiedAt, price: priceAlerts.notifiedPrice })
      .from(priceAlerts).where(eq(priceAlerts.gameId, gameId)).get()
    : db.select({ at: userGames.lastAutoAlertAt, price: userGames.lastAutoAlertPrice })
      .from(userGames).where(eq(userGames.gameId, gameId)).get();
const NOTHING = { at: null, price: null };
const inApp = () => db.select({ title: notifications.title, metadata: notifications.metadata }).from(notifications).all();

beforeEach(() => {
  db = createTestDb();
  nextAppId = 1;
  appIds.clear();
  sent.length = 0;
  duringSend = () => {};
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => void vi.restoreAllMocks());

const CASES = KINDS.flatMap((kind) => TYPES.map((type) => [kind, type] as const));

describe('a link replaced while the alert waits for an earlier message', () => {
  it.each(CASES)('%s, %s: the alert is not sent, and nothing is stamped', async (kind, type) => {
    seedFirst();
    const gameId = seedAlert('Waiting', kind, type);
    duringSend = ([title]) => {
      if (title === FIRST) replaceLink('Waiting');
    };

    const { stats } = await checkPriceAlerts(undefined, 'default');

    expect(sent).toEqual([[FIRST]]);
    expect(inApp()).toHaveLength(1);
    expect(announced(gameId, kind)).toEqual(NOTHING);
    expect(stats).toEqual({ attempted: 2, succeeded: 1, failed: 0, skipped: 1 });
    // A digest that was not sent is still due.
    expect(db.select().from(settings).where(eq(settings.key, 'last_atl_digest_date')).all()).toEqual([]);
  });

  it.each(CASES)('%s, %s: the same alert is sent when the link stays', async (kind, type) => {
    seedFirst();
    const gameId = seedAlert('Waiting', kind, type);

    const { stats } = await checkPriceAlerts(undefined, 'default');

    expect(sent).toEqual([[FIRST], ['Waiting']]);
    expect(announced(gameId, kind)).toEqual({ at: expect.any(String), price: type === 'individual' ? 9 : null });
    expect(stats).toEqual({ attempted: 2, succeeded: 2, failed: 0, skipped: 0 });
  });

  it.each([
    ['the burst message', 'individual', 'New'],
    ['the daily digest', 'digest', 'Low'],
  ] as const)('is left out of %s, which goes out with the others', async (_name, type, prefix) => {
    seedSetting(db, 'atl_burst_threshold', '2');
    seedFirst();
    const ids = ['1', '2', '3'].map((n) => seedAlert(`${prefix} ${n}`, 'auto', type));
    duringSend = ([title]) => {
      if (title === FIRST) replaceLink(`${prefix} 2`);
    };

    await checkPriceAlerts(undefined, 'default');

    expect(sent).toEqual([[FIRST], [`${prefix} 1`, `${prefix} 3`]]);
    const summary = inApp()[1];
    expect(summary.title).toContain('2');
    expect(summary.metadata).not.toContain(`${prefix} 2`);
    expect(ids.map((id) => announced(id, 'auto')?.at)).toEqual([expect.any(String), null, expect.any(String)]);
  });

  it('no burst message goes out when every link in it was replaced', async () => {
    seedSetting(db, 'atl_burst_threshold', '2');
    seedFirst();
    for (const title of ['New 1', 'New 2']) seedAlert(title, 'auto', 'individual');
    duringSend = ([title]) => {
      if (title === FIRST) ['New 1', 'New 2'].forEach(replaceLink);
    };

    await checkPriceAlerts(undefined, 'default');

    expect(sent).toEqual([[FIRST]]);
    expect(inApp()).toHaveLength(1);
  });
});

describe('a link replaced while the message is on its way', () => {
  const BEFORE = { at: '2026-01-01T00:00:00.000Z', price: 7 };

  it.each(CASES)('%s, %s: the announced price and time are cleared and stay so', async (kind, type) => {
    const gameId = seedAlert('On its way', kind, type);
    db.update(priceAlerts).set({ lastNotifiedAt: BEFORE.at, notifiedPrice: 12 }).run();
    db.update(userGames).set({ lastAutoAlertAt: BEFORE.at, lastAutoAlertPrice: 12 }).run();
    duringSend = () => replaceLink('On its way');

    await checkPriceAlerts(undefined, 'default');

    expect(sent).toEqual([['On its way']]);
    expect(announced(gameId, kind)).toEqual(NOTHING);
  });

  it('in a burst: only the replaced game stays as it was', async () => {
    seedSetting(db, 'atl_burst_threshold', '2');
    const ids = ['New 1', 'New 2'].map((title) => seedAlert(title, 'auto', 'individual'));
    duringSend = () => replaceLink('New 2');

    await checkPriceAlerts(undefined, 'default');

    expect(sent).toEqual([['New 1', 'New 2']]);
    expect(ids.map((id) => announced(id, 'auto'))).toEqual([{ at: expect.any(String), price: 9 }, NOTHING]);
  });
});

describe('a low above the price announced last', () => {
  const TITLE = 'Announced before';

  /** A game with 2.00 announced, by the write that follows a real send, and no stored price. */
  function announceTwo(kind: Kind): number {
    const steamAppId = nextAppId++;
    appIds.set(TITLE, steamAppId);
    const gameId = seedGame(db, {
      steamAppId, title: TITLE, itadGameId: `${TITLE} link`, isReleased: true, releaseDate: ago(40),
    });
    seedUserGame(db, gameId, { isWishlisted: true, isWatchlisted: true });
    if (kind === 'explicit') updateAlertLastNotified(seedPriceAlert(db, gameId, { targetPrice: null }), 2);
    else updateAutoAlertLastNotified(gameId, 'default', 2);
    expect(announced(gameId, kind)).toEqual({ at: expect.any(String), price: 2 });
    // The daily digest repeats lows on purpose; here it went out already.
    seedSetting(db, 'last_atl_digest_date', localDateKey(new Date()));
    return gameId;
  }

  /** What a price check stores today for `link`: a low of 15.00. */
  const storeToday = (gameId: number, link: string) =>
    insertPriceSnapshot({
      gameId, store: 'A', priceCurrent: 15, priceRegular: 30, discountPercent: 50, isHistoricalLow: true,
      historicalLowPrice: 15, dealScore: 90, fetchedItadId: link,
    });

  /** The first history and price of `link`, all dearer than 2.00. Today's is a new low. */
  function storePrices(gameId: number, link: string): void {
    const past = { gameId, store: 'A', priceRegular: 30, discountPercent: 0 };
    expect(bulkInsertPriceSnapshots([
      { ...past, snapshotDate: ago(40), priceCurrent: 30 },
      { ...past, snapshotDate: ago(20), priceCurrent: 20 },
    ], link)).toEqual({ inserted: 2, skipped: 0 });
    markPriceHistoryBackfilled(gameId, link);
    expect(storeToday(gameId, link)).toBe('stored');
  }

  it.each(KINDS)('%s: is announced once when the link was replaced since', async (kind) => {
    const gameId = announceTwo(kind);
    replaceLink(TITLE);
    storePrices(gameId, 'another entry');

    await checkPriceAlerts(undefined, 'default');
    expect(sent).toEqual([[TITLE]]);
    expect(announced(gameId, kind)).toEqual({ at: expect.any(String), price: 15 });

    // The next price check of the day sees the same low.
    storeToday(gameId, 'another entry');
    await checkPriceAlerts(undefined, 'default');
    expect(sent).toEqual([[TITLE]]);
  });

  it.each(KINDS.flatMap((kind) => [
    [kind, 'the link stayed', () => {}] as const,
    [kind, 'the same link was saved again', () => setLink(TITLE, `${TITLE} link`)] as const,
    [kind, 'the link of another game was replaced', () => {
      const other = seedAlert('Other game', kind, 'digest');
      db.update(userGames).set({ autoAlertDisabled: true }).where(eq(userGames.gameId, other)).run();
      db.update(priceAlerts).set({ isActive: false }).where(eq(priceAlerts.gameId, other)).run();
      replaceLink('Other game');
    }] as const,
  ]))('%s: is not announced when %s', async (kind, _name, change) => {
    const gameId = announceTwo(kind);
    const before = announced(gameId, kind);
    change();
    storePrices(gameId, `${TITLE} link`);

    await checkPriceAlerts(undefined, 'default');

    expect(sent).toEqual([]);
    expect(announced(gameId, kind)).toEqual(before);
  });
});

it('a game without a link is announced and stamped as before', async () => {
  const gameId = seedAlert('No link', 'explicit', 'individual', null);

  await checkPriceAlerts(undefined, 'default');

  expect(sent).toEqual([['No link']]);
  expect(announced(gameId, 'explicit')).toEqual({ at: expect.any(String), price: 9 });
});
