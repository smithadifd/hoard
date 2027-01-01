import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTestDb, seedGame, seedPriceAlert, seedPriceSnapshot, seedSetting, seedUserGame, type TestDb } from './test-helpers';
import { priceAlerts, priceSnapshots, settings, userGames } from './schema';
import { getActivePriceAlerts, getAutoAlertCandidates, getEnrichedGameById, getEnrichedGames, getPriceRecurrence, getScoringConfig, setPlaytimeSource } from './queries';
import { AUTO_ALERT_MIN_DEAL_SCORE, calculateDealScore, resolvePurchaseBasis } from '../scoring/engine';
import { evaluateAutoAlertCandidates, evaluateExplicitAlerts, type AlertEvaluationResult } from '../sync/alerts';

let db: TestDb;
vi.mock('./index', async () => ({ getDb: () => db, schema: await vi.importActual('./schema') }));
const now = new Date('2026-12-21T12:00:00.000Z');
const recent = '2026-12-21T11:00:00.000Z';
const day = (ago: number) => new Date(now.getTime() - ago * 86400000).toISOString().slice(0, 10);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  db = createTestDb();
  getScoringConfig({ fresh: true });
});
afterEach(() => { vi.useRealTimers(); });

function persisted() {
  return [db.select().from(userGames).all(), db.select().from(priceSnapshots).all(),
    db.select().from(settings).all(), db.select().from(priceAlerts).all()];
}

const defaults = { priceWeight: .3, reviewWeight: .25, valueWeight: .25, interestWeight: .2 };
const custom = { priceWeight: .1, reviewWeight: .2, valueWeight: .5, interestWeight: .2 };

it.each([false, true])('keeps stored order separate from live scoring, custom=%s', (override) => {
  if (override) {
    seedSetting(db, 'scoring_weights', JSON.stringify(custom));
    seedSetting(db, 'scoring_thresholds', '{"maxDollarsPerHour":{"veryPositive":1}}');
  }
  const config = getScoringConfig({ fresh: true });
  expect(config).toEqual({ weights: override ? custom : defaults, thresholds: { maxDollarsPerHour: {
    overwhelminglyPositive: 4, veryPositive: override ? 1 : 3, positive: 2, mixed: 1, negative: .5,
  } } });
  for (const [i, dealScore] of [12, 95, 36, 70].entries()) {
    const id = seedGame(db, { title: `Offer ${i}`, steamAppId: i + 1, reviewScore: i === 1 ? null : 90,
      isReleased: true, hltbMain: 6, steamPlaytimeMedian: 32, steamPlaytimeSampleSize: 200 });
    seedUserGame(db, id, { userId: 'a', isWishlisted: true, playtimeSource: 'auto', personalInterest: 5, interestRatedAt: recent });
    seedUserGame(db, id, { userId: 'b', isWishlisted: true });
    seedPriceSnapshot(db, id, { dealScore, priceCurrent: 24, priceRegular: 24, historicalLowPrice: 20,
      snapshotDate: day(0), observedAt: recent, discountPercent: 0 });
  }
  const before = persisted();
  function pages(requireCompleteData: boolean) {
    return [1, 2].map(page => {
      const result = getEnrichedGames({ view: 'wishlist', requireCompleteData, sortBy: 'dealScore', sortOrder: 'desc' }, page, 2, 'a');
      return [result.games.map(g => g.id), result.total, result.totalUnfiltered];
    });
  }
  expect(pages(false)).toStrictEqual([[[2, 4], 4, undefined], [[3, 1], 4, undefined]]);
  expect(pages(true)).toStrictEqual([[[4, 3], 3, 4], [[1], 3, 4]]);
  const game = getEnrichedGameById(1, 'a')!;
  const basis = resolvePurchaseBasis({
    playtimePreference: game.playtimeSource ?? null, hltbMain: game.hltbMain ?? null,
    hltbManual: game.hltbManual ?? null, steamPlaytimeMedian: game.steamPlaytimeMedian ?? null,
    steamPlaytimeSampleSize: game.steamPlaytimeSampleSize ?? null, isReleased: game.isReleased ?? null,
  });
  expect(basis).toMatchObject({ preference: 'auto', source: 'steam_reviews', hours: 32, sampleSize: 200 });
  const score = calculateDealScore({ currentPrice: 24, regularPrice: 24, historicalLow: 20, reviewPercent: 90,
    personalInterest: game.personalInterest, hltbMainHours: basis.hours }, config.weights, config.thresholds);
  expect([score.priceScore, score.reviewScore, score.valueScore, score.interestScore, score.rating, score.overall])
    .toEqual(override ? [0, 90, 75, 100, 'great', 76] : [0, 90, 100, 100, 'good', 68]);
  expect([game.dealScore, game.dealRating, game.dollarsPerHour, game.playtimeSourceChosenAt, game.valueTargetState,
    game.valueTargetHours, game.valueTargetHourlyRate]).toStrictEqual(override
    ? [76, 'great', .75, undefined, 'hours', 24, 1] : [68, 'good', .75, undefined, 'hours', 8, 3]);
  const stored = () => db.select().from(priceSnapshots).all().map(row => row.dealScore);
  expect(stored()).toEqual([12, 95, 36, 70]);
  expect(persisted()).toStrictEqual(before);
  expect(setPlaytimeSource(1, 'hltb', 'a')).toBe(true);
  const changed = getEnrichedGameById(1, 'a')!;
  expect([changed.playtimeSource, changed.playtimeSourceChosenAt, changed.dollarsPerHour, changed.dealScore])
    .toEqual(['hltb', '2026-12-21T12:00:00.000Z', 4, override ? 43 : 55]);
  expect(stored()).toEqual([override ? 43 : 55, 95, 36, 70]);
  expect(getEnrichedGameById(1, 'b')?.playtimeSourceChosenAt).toBeUndefined();
});

function classify<T extends { gameId: number }>(rows: T[]) {
  const map = getPriceRecurrence(rows.map(row => row.gameId), day(0));
  return rows.map(row => ({ ...row, priceRecurrence: map.get(row.gameId) ?? null })).sort((a, b) => a.gameId - b.gameId);
}

function decisions(result: AlertEvaluationResult) {
  return [result.throttled, result.insufficientHistory, result.shortHistory, ...result.notifications.map(n => {
    const payload = n.alertPayload ?? n.digestGame ?? n.shortHistoryGame;
    return [n.gameId, n.individualKind ?? n.type, payload?.currentPrice, payload?.regularPrice];
  })];
}

it('preserves eligibility, thresholds, price age and both delivery plans without dispatching', () => {
  for (let id = 1; id <= 21; id++) {
    const days = id === 7 || id === 19 ? 1 : id === 8 || id === 18 ? 18 : 3;
    const free = [3, 10, 16].includes(id);
    const manual = id >= 11 && id <= 20;
    const observed = id === 4 ? '2026-12-20T00:00:00.000Z' : [5, 20].includes(id) ? '2026-12-19T23:59:59.000Z' : recent;
    const offset = 21 - Number(observed.slice(8, 10));
    seedGame(db, { title: `Deal ${id}`, steamAppId: id, isReleased: id !== 6,
      releaseDate: [9, 17].includes(id) ? '2020-01-01' : day(offset + days - 1) });
    seedUserGame(db, id, { isWishlisted: true, isWatchlisted: manual || id === 2, autoAlertDisabled: id === 1,
      lastAutoAlertAt: id === 10 ? recent : null });
    if (manual || id === 2) seedPriceAlert(db, id, { isActive: id !== 2, notifyOnThreshold: id <= 14,
      notifyOnAllTimeLow: id > 14, targetPrice: id === 11 ? 9.99 : id === 13 ? 10.01 : 10,
      lastNotifiedAt: id === 14 ? recent : null });
    for (let i = days - 1; i >= 0; i--) {
      const price = i === 0 && free ? 0 : i === 0 || i === 17 || [2, 15].includes(id) ? 10 : 20;
      const observedAt = i === 0 ? observed : `${day(offset + i)}T00:00:00.000Z`;
      seedPriceSnapshot(db, id, { priceCurrent: price, priceRegular: 20, discountPercent: price === 20 ? 0 : 50,
        isHistoricalLow: true, historicalLowPrice: price, dealScore: free || id === 21 ? 54 : 55,
        snapshotDate: day(offset + i), observedAt, createdAt: observedAt });
    }
  }
  const before = persisted();
  const explicit = classify(getActivePriceAlerts('default', now));
  const auto = classify(getAutoAlertCandidates('default', AUTO_ALERT_MIN_DEAL_SCORE, now));
  expect(auto.map(r => [r.gameId, r.dealScore, r.lastAutoAlertAt, r.priceRecurrence?.kind])).toEqual([
    [2, 55, null, 'first-recorded'], [3, 54, null, 'none'], [4, 55, null, 'new'], [7, 55, null, 'unknown'],
    [8, 55, null, 'repeat'], [9, 55, null, 'unknown'], [10, 54, recent, 'none'],
  ]);
  expect(explicit.map(r => [r.gameId, r.targetPrice, r.notifyOnThreshold, r.notifyOnAllTimeLow, r.lastNotifiedAt])).toEqual([
    [11, 9.99, true, false, null], [12, 10, true, false, null], [13, 10.01, true, false, null], [14, 10, true, false, recent],
    [15, 10, false, true, null], [16, 10, false, true, null], [17, 10, false, true, null], [18, 10, false, true, null], [19, 10, false, true, null],
  ]);
  const free = getEnrichedGameById(3, 'default')!;
  expect([free.currentPrice, free.valueTargetState, free.valueTargetHours, free.valueTargetHourlyRate, free.dealScore, free.dollarsPerHour])
    .toStrictEqual([0, 'free', undefined, undefined, undefined, undefined]);
  for (const digest of [false, true]) {
    expect(decisions(evaluateExplicitAlerts(explicit, 3, now, 24, digest))).toEqual([1, 1, 1,
      [12, 'priority', 10, 20], [13, 'priority', 10, 20], ...(digest ? [[15, 'digest', 10, 20]] : []),
      [16, 'priority', 0, 20], ...(digest ? [[17, 'short-history', 10, 20], [18, 'digest', 10, 20]] : [])]);
    expect(decisions(evaluateAutoAlertCandidates(auto, 3, now, 24, digest, 'default'))).toEqual([1, 1, 1,
      ...(digest ? [[2, 'digest', 10, 20]] : []), [3, 'priority', 0, 20], [4, 'new-atl', 10, 20],
      ...(digest ? [[8, 'digest', 10, 20], [9, 'short-history', 10, 20]] : [])]);
  }
  expect(persisted()).toStrictEqual(before);
});
