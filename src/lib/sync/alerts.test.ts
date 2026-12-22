import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../config', () => ({
  getEffectiveConfig: vi.fn(),
}));

vi.mock('../discord/client', () => ({
  getDiscordClient: vi.fn(),
}));

vi.mock('../db/queries', () => ({
  getActivePriceAlerts: vi.fn(),
  updateAlertLastNotified: vi.fn(),
  getAutoAlertCandidates: vi.fn(),
  updateAutoAlertLastNotified: vi.fn(),
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  createSyncLog: vi.fn(),
  completeSyncLog: vi.fn(),
  getFirstUserId: vi.fn(),
  getNotificationPreferences: vi.fn(),
  getPriceRecurrence: vi.fn(),
}));

vi.mock('../notifications/create', () => ({
  createNotification: vi.fn(() => null),
}));

import {
  checkPriceAlerts,
  alreadyNotifiedForSnapshot,
  shouldSendDigest,
  localDateKey,
  previousLocalDateKey,
  evaluateExplicitAlerts,
  evaluateAutoAlertCandidates,
  buildDailyDigestInApp,
  buildBurstInApp,
} from './alerts';
import type { PriceRecurrence, PriceRecurrenceKind } from '../scoring/priceRecurrence';
import { createNotification } from '../notifications/create';
import type { PendingNotification } from './alerts';
import { getEffectiveConfig } from '../config';
import { getDiscordClient } from '../discord/client';
import { DEFAULT_PREFERENCES } from '../notifications/preferences';
import {
  getActivePriceAlerts,
  updateAlertLastNotified,
  getAutoAlertCandidates,
  updateAutoAlertLastNotified,
  getSetting,
  setSetting,
  createSyncLog,
  completeSyncLog,
  getFirstUserId,
  getNotificationPreferences,
  getPriceRecurrence,
} from '../db/queries';

const mockGetConfig = vi.mocked(getEffectiveConfig);
const mockGetDiscordClient = vi.mocked(getDiscordClient);
const mockGetAlerts = vi.mocked(getActivePriceAlerts);
const mockUpdateNotified = vi.mocked(updateAlertLastNotified);
const mockCreateSyncLog = vi.mocked(createSyncLog);
const mockCompleteSyncLog = vi.mocked(completeSyncLog);
const mockGetFirstUserId = vi.mocked(getFirstUserId);
const mockGetAutoAlertCandidates = vi.mocked(getAutoAlertCandidates);
const mockGetSetting = vi.mocked(getSetting);
const mockSetSetting = vi.mocked(setSetting);
const mockGetNotificationPreferences = vi.mocked(getNotificationPreferences);
const _mockUpdateAutoNotified = vi.mocked(updateAutoAlertLastNotified);
const mockCreateNotification = vi.mocked(createNotification);
const mockGetPriceRecurrence = vi.mocked(getPriceRecurrence);

/** A price-recurrence classification for a test row. */
function rec(kind: PriceRecurrenceKind, extra: Partial<PriceRecurrence> = {}): PriceRecurrence {
  return { kind, priorEpisodes: 0, lastSeen: null, previousLow: null, trackingSince: '2025-03-14', ...extra };
}

/**
 * The fixtures' default classification. The suites below were written when a drop in the
 * provider's historical low meant a new low; a fixture that models that drop defaults to
 * `new`, anything else to a `repeat`. Tests about the classification set it explicitly.
 */
function legacyRecurrence(row: { prevHistoricalLowPrice?: unknown; historicalLowPrice?: unknown }): PriceRecurrence {
  const prev = row.prevHistoricalLowPrice;
  const low = row.historicalLowPrice;
  if (typeof prev === 'number' && typeof low === 'number' && low < prev) {
    return rec('new', { previousLow: prev });
  }
  return rec('repeat', { priorEpisodes: 1, lastSeen: '2025-11-20', previousLow: typeof low === 'number' ? low : null });
}

/** The last value a mocked reader returned, as rows. */
function lastRows(mock: { mock: { results: Array<{ type: string; value: unknown }> } }): Array<Record<string, unknown>> {
  const last = mock.mock.results[mock.mock.results.length - 1];
  return last && last.type === 'return' && Array.isArray(last.value) ? (last.value as Array<Record<string, unknown>>) : [];
}

/** getPriceRecurrence stand-in: each requested game's classification, read off the mocked rows. */
function recurrenceForMockedRows(gameIds: number[]): Map<number, PriceRecurrence> {
  const result = new Map<number, PriceRecurrence>();
  for (const row of [...lastRows(mockGetAlerts), ...lastRows(mockGetAutoAlertCandidates)]) {
    const gameId = row.gameId as number;
    if (!gameIds.includes(gameId)) continue;
    result.set(gameId, (row.priceRecurrence as PriceRecurrence | undefined) ?? legacyRecurrence(row));
  }
  return result;
}

function makeAlert(overrides: Record<string, unknown> = {}) {
  const row = makeAlertRow(overrides);
  return { priceRecurrence: legacyRecurrence(row) as PriceRecurrence | null, ...row };
}

function makeAlertRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    // ActiveAlertRow extends PriceAlertRow, so these three are part of the real row
    // shape. The fixture omitted them; tests that care about gameId already override
    // it, and the rest previously read `undefined` off it.
    gameId: 1,
    isActive: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    title: 'Test Game',
    steamAppId: 440,
    headerImageUrl: 'https://cdn.steam/440/header.jpg',
    currentPrice: 9.99,
    regularPrice: 19.99,
    historicalLowPrice: 4.99,
    discountPercent: 50,
    store: 'Steam',
    storeUrl: 'https://store.steam/app/440',
    reviewDescription: 'Very Positive',
    hltbMain: 10,
    hltbManual: null as boolean | null,
    steamPlaytimeMedian: null as number | null,
    steamPlaytimeSampleSize: null as number | null,
    playtimeSource: 'hltb' as string | null,
    isReleased: true as boolean | null,
    targetPrice: 10.00,
    notifyOnThreshold: true,
    notifyOnAllTimeLow: true,
    isHistoricalLow: false,
    lastNotifiedAt: null as string | null,
    prevHistoricalLowPrice: null as number | null,
    // Default to plenty of history so existing tests bypass the min-snapshot gate
    snapshotCount: 10,
    // Default null = "unknown snapshot age", which never suppresses the new-ATL bypass.
    latestSnapshotAt: null as string | null,
    notifiedLowPrice: null as number | null,
    // Default null = launch unknown, so the short-history check never fires unless a test sets both.
    releaseDate: null as string | null,
    earliestSnapshotDate: null as string | null,
    ...overrides,
  };
}

function makeMockDiscord(overrides: Record<string, unknown> = {}) {
  return {
    sendPriceAlert: vi.fn().mockResolvedValue(true),
    sendAtlDigest: vi.fn().mockResolvedValue(true),
    ...overrides,
  } as unknown as ReturnType<typeof getDiscordClient>;
}

describe('alreadyNotifiedForSnapshot', () => {
  it('returns false when either timestamp is missing', () => {
    expect(alreadyNotifiedForSnapshot(null, '2026-05-30 00:00:04')).toBe(false);
    expect(alreadyNotifiedForSnapshot('2026-05-30T00:00:05.000Z', null)).toBe(false);
    expect(alreadyNotifiedForSnapshot(null, null)).toBe(false);
  });

  it('returns true when notified at/after the snapshot was recorded (already announced)', () => {
    // ISO 'Z' notification vs SQLite space-form snapshot, both UTC — the real prod shapes.
    expect(alreadyNotifiedForSnapshot('2026-05-30T00:00:05.000Z', '2026-05-30 00:00:04')).toBe(true);
    expect(alreadyNotifiedForSnapshot('2026-05-30 00:00:04', '2026-05-30 00:00:04')).toBe(true);
  });

  it('returns false when the snapshot is newer than the last notification (fresh ATL)', () => {
    expect(alreadyNotifiedForSnapshot('2026-05-29T12:00:00.000Z', '2026-05-30 00:00:04')).toBe(false);
  });

  it('treats the SQLite space-form timestamp as UTC, not local time', () => {
    // If the space form were parsed as local time, a +/- offset would flip the comparison.
    const a = alreadyNotifiedForSnapshot('2026-05-30T00:00:00.000Z', '2026-05-30 00:00:00');
    expect(a).toBe(true);
  });
});

describe('shouldSendDigest', () => {
  const hour = 12; // the configured digest hour (server-local)
  const today = '2026-06-03';
  const yesterday = '2026-06-02';

  it('sends on or after the digest hour when today is not yet recorded', () => {
    expect(shouldSendDigest(12, today, hour, null, yesterday)).toBe(true);
    expect(shouldSendDigest(20, today, hour, null, yesterday)).toBe(true);
  });

  it('sends before the digest hour when yesterday is not yet recorded', () => {
    // A run before the hour covers yesterday's occurrence, so a digest hour
    // the twice-daily checks never land on is not skipped.
    expect(shouldSendDigest(0, today, hour, null, yesterday)).toBe(true);
    expect(shouldSendDigest(11, today, hour, null, yesterday)).toBe(true);
  });

  it('does not re-send an occurrence that is already recorded', () => {
    expect(shouldSendDigest(14, today, hour, today, yesterday)).toBe(false);
    expect(shouldSendDigest(0, today, hour, yesterday, yesterday)).toBe(false);
  });

  it('sends again on a new date even if yesterday was sent', () => {
    expect(shouldSendDigest(12, '2026-06-04', hour, '2026-06-03', '2026-06-03')).toBe(true);
  });

  function shiftDateKey(key: string, days: number): string {
    const [y, m, d] = key.split('-').map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));
    date.setUTCDate(date.getUTCDate() + days);
    const yy = date.getUTCFullYear();
    const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(date.getUTCDate()).padStart(2, '0');
    return `${yy}-${mm}-${dd}`;
  }

  it('sends exactly once per day after the first day for every digest hour, including hours after the last run', () => {
    // Default price check is `0 */12 * * *`: local hours 0 and 12.
    const runHours = [0, 12];
    const start = '2026-06-03';
    for (let digestHour = 0; digestHour <= 23; digestHour++) {
      let last: string | null = null;
      const sendsByDay = [0, 0, 0];
      for (let day = 0; day < 3; day++) {
        const dayKey = shiftDateKey(start, day);
        const previousKey = shiftDateKey(start, day - 1);
        for (const runHour of runHours) {
          if (shouldSendDigest(runHour, dayKey, digestHour, last, previousKey)) {
            sendsByDay[day] += 1;
            // Spec formula, not the production helper: today on/after the hour, else yesterday.
            last = runHour >= digestHour ? dayKey : previousKey;
          }
        }
      }
      expect(sendsByDay[1], `digestHour ${digestHour} day 2`).toBe(1);
      expect(sendsByDay[2], `digestHour ${digestHour} day 3`).toBe(1);
    }
  });

  it('does not replay or regress the stored date when the digest hour moves later after a same-day send, and the next day sends once', () => {
    const yesterday = '2026-06-02';
    const today = '2026-06-03';
    const tomorrow = '2026-06-04';

    // Delivered today at hour 12, digest hour 8. The caller stores today's occurrence.
    expect(shouldSendDigest(12, today, 8, null, yesterday)).toBe(true);
    let stored = today;

    // Operator moves the digest hour later than this run. The occurrence steps
    // back to yesterday. Sending would replay that day and store the older key.
    const laterHour = 20;
    const replayed = shouldSendDigest(12, today, laterHour, stored, yesterday);
    expect(replayed).toBe(false);
    if (replayed) stored = yesterday;
    expect(stored).toBe(today);

    // Next day: a run before the new hour must not repeat today (the repeat a
    // regressed store caused). The run at the new hour sends once; a later run does not.
    let nextDaySends = 0;
    for (const runHour of [0, laterHour, 22]) {
      if (shouldSendDigest(runHour, tomorrow, laterHour, stored, today)) {
        nextDaySends += 1;
        stored = runHour >= laterHour ? tomorrow : today;
      }
    }
    expect(nextDaySends).toBe(1);
    expect(stored).toBe(tomorrow);
  });
});

describe('localDateKey', () => {
  it('formats the server-local date as zero-padded YYYY-MM-DD', () => {
    // TZ is pinned to UTC in vitest.config, so these are stable.
    expect(localDateKey(new Date('2026-06-03T23:30:00Z'))).toBe('2026-06-03');
    expect(localDateKey(new Date('2026-01-09T00:00:00Z'))).toBe('2026-01-09');
  });

  it('steps back one calendar day, including month and year boundaries', () => {
    expect(previousLocalDateKey(new Date('2026-06-03T00:00:00Z'))).toBe('2026-06-02');
    expect(previousLocalDateKey(new Date('2026-03-01T12:00:00Z'))).toBe('2026-02-28');
    expect(previousLocalDateKey(new Date('2026-01-01T00:30:00Z'))).toBe('2025-12-31');
  });
});

describe('checkPriceAlerts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Fake only Date so the once-daily digest gate is deterministic. Default to a
    // morning time (>= atlDigestHour, server-local) with no prior send today, so digests are
    // allowed; tests that exercise the gate override the system time. setTimeout etc.
    // stay real, so emitNotification's async path is unaffected.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-03T12:00:00Z'));
    mockCreateSyncLog.mockReturnValue(42);
    mockGetFirstUserId.mockReturnValue('user-1');
    mockGetConfig.mockReturnValue({
      alertThrottleHours: 24,
      atlDigestHour: 12,
    } as ReturnType<typeof getEffectiveConfig>);
    mockGetAlerts.mockReturnValue([]);
    mockGetAutoAlertCandidates.mockReturnValue([]);
    mockGetSetting.mockReturnValue(null);
    // Dispatch reads delivery prefs; default to all-channels-on (matches the fallback used
    // when prefs are unreadable), so existing tests behave as before. Routing tests override.
    mockGetNotificationPreferences.mockReturnValue(DEFAULT_PREFERENCES);
    mockCreateNotification.mockReset();
    mockCreateNotification.mockReturnValue(null);
    mockGetPriceRecurrence.mockImplementation(recurrenceForMockedRows);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns early with zero stats when no active alerts exist', async () => {
    mockGetAlerts.mockReturnValue([]);

    const result = await checkPriceAlerts();

    expect(result.stats).toEqual({ attempted: 0, succeeded: 0, failed: 0, skipped: 0 });
    expect(mockCompleteSyncLog).toHaveBeenCalledWith(42, 'success', 0, undefined, 0, 0);
  });

  it('sends individual notification when price is at or below target', async () => {
    const alert = makeAlert({ currentPrice: 9.99, targetPrice: 10.00 });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Test Game',
        currentPrice: 9.99,
        regularPrice: 19.99,
      })
    );
    expect(mockUpdateNotified).toHaveBeenCalledWith(1, 9.99);
    expect(result.stats.succeeded).toBe(1);
  });

  it('sends individual notification for free games (price = 0)', async () => {
    const alert = makeAlert({
      currentPrice: 0,
      notifyOnThreshold: false,
      notifyOnAllTimeLow: false,
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).toHaveBeenCalled();
    expect(mockDiscord.sendAtlDigest).not.toHaveBeenCalled();
    expect(result.stats.succeeded).toBe(1);
  });

  it('sends individual notification for genuinely new ATL', async () => {
    const alert = makeAlert({
      currentPrice: 3.99,
      targetPrice: null,
      notifyOnThreshold: false,
      notifyOnAllTimeLow: true,
      isHistoricalLow: true,
      historicalLowPrice: 3.99,
      prevHistoricalLowPrice: 4.99, // Was 4.99, now 3.99 = new ATL
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).toHaveBeenCalled();
    expect(mockDiscord.sendAtlDigest).not.toHaveBeenCalled();
    expect(result.stats.succeeded).toBe(1);
  });

  // A history short of launch is never a price alert: the game goes in the daily digest's
  // last group. Repro game: launched Apr 15, 2021, history since 2026-02-06.
  it('puts the repro game in the daily digest under too-short history, never a price alert', async () => {
    mockGetAutoAlertCandidates.mockReturnValue([
      makeCandidate({
        gameId: 795420,
        title: 'The Darkside Detective: A Fumble in the Dark',
        currentPrice: 3.99, regularPrice: 12.99, discountPercent: 69,
        historicalLowPrice: 3.99, prevHistoricalLowPrice: 4.54,
        releaseDate: 'Apr 15, 2021', earliestSnapshotDate: '2026-02-06',
      }),
    ]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).not.toHaveBeenCalled();
    expect(mockDiscord.sendAtlDigest).toHaveBeenCalledTimes(1);
    expect(mockDiscord.sendAtlDigest).toHaveBeenCalledWith(
      [expect.objectContaining({
        title: 'The Darkside Detective: A Fumble in the Dark',
        currentPrice: 3.99,
        historySince: '2026-02-06',
        launchLabel: 'Apr 15, 2021',
        group: 'too-short',
      })],
      'daily',
    );
    // Consumes the auto-alert slot like a digest entry, and marks today's digest as sent
    // so a second run later today does not repeat the notice.
    expect(_mockUpdateAutoNotified).toHaveBeenCalledWith(795420, 'user-1');
    expect(mockSetSetting).toHaveBeenCalledWith('last_atl_digest_date', '2026-06-03', expect.any(String));
    expect(result.stats.succeeded).toBe(1);
  });

  it('buildDailyDigestInApp heads the digest "Today\'s low prices (N games)" and orders new, repeat, too-short', () => {
    const base = { currentPrice: 3.99, regularPrice: 12.99, discountPercent: 69, store: 'Steam', storeUrl: 'https://store/x' };
    const payload = buildDailyDigestInApp([
      { ...base, gameId: 3, title: 'Short', group: 'too-short', detail: 'tracking since Feb 2026' },
      { ...base, gameId: 2, title: 'Repeat', group: 'repeat', detail: '2nd time near this price, last in Nov 2025' },
      { ...base, gameId: 1, title: 'Fresh', group: 'new', detail: 'New low · was $4.54' },
    ]);
    expect(payload.title).toBe("Today's low prices (3 games)");
    expect(payload.link).toBe('/wishlist');
    const games = (payload.metadata as { games: Array<{ gameId: number; group: string; detail: string }> }).games;
    expect(games.map((g) => g.group)).toEqual(['new', 'repeat', 'too-short']);
    expect(games.map((g) => g.gameId)).toEqual([1, 2, 3]);
    expect(games[1].detail).toBe('2nd time near this price, last in Nov 2025');
    expect(buildDailyDigestInApp([{ ...base, gameId: 9, title: 'One', group: 'repeat' }]).title).toBe(
      "Today's low prices (1 game)",
    );
  });

  it('buildBurstInApp titles a sale-day burst as new lows, never "all-time low"', () => {
    const base = { currentPrice: 3.99, regularPrice: 12.99, discountPercent: 69, store: 'Steam', storeUrl: 'https://store/x' };
    const payload = buildBurstInApp([
      { ...base, gameId: 1, title: 'A', group: 'new', detail: 'New low · was $4.54' },
      { ...base, gameId: 2, title: 'B', group: 'new', detail: 'New low · was $5.00' },
    ]);
    expect(payload.title).toBe('2 new lows');
    expect(payload.title).not.toMatch(/all-time/i);
  });

  it('sends digest for still-at-ATL (same historicalLowPrice as previous)', async () => {
    const alert = makeAlert({
      currentPrice: 4.99,
      targetPrice: null,
      notifyOnThreshold: false,
      notifyOnAllTimeLow: true,
      isHistoricalLow: true,
      historicalLowPrice: 4.99,
      prevHistoricalLowPrice: 4.99, // Same as before = still at ATL
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).not.toHaveBeenCalled();
    expect(mockDiscord.sendAtlDigest).toHaveBeenCalledWith([
      expect.objectContaining({ title: 'Test Game', currentPrice: 4.99 }),
    ], 'daily');
    expect(mockUpdateNotified).toHaveBeenCalledWith(1);
    expect(result.stats.succeeded).toBe(1);
  });

  it('sends digest (not individual) for first-ever ATL once history threshold is met', async () => {
    // No prior historical low recorded, but we have enough snapshots to trust the ATL flag.
    // isNewAtl returns false (no baseline), so this becomes a still-at-ATL digest entry.
    const alert = makeAlert({
      currentPrice: 4.99,
      targetPrice: null,
      notifyOnThreshold: false,
      notifyOnAllTimeLow: true,
      isHistoricalLow: true,
      historicalLowPrice: 4.99,
      prevHistoricalLowPrice: null,
      snapshotCount: 10,
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).not.toHaveBeenCalled();
    expect(mockDiscord.sendAtlDigest).toHaveBeenCalledWith([
      expect.objectContaining({ title: 'Test Game' }),
    ], 'daily');
    expect(result.stats.succeeded).toBe(1);
  });

  it('skips still-at-ATL when discount is 0% (regular price never dropped)', async () => {
    // ITAD reports historical low equal to regular price — game has never been on sale.
    // Should not appear in the digest; this is not a deal.
    const alert = makeAlert({
      currentPrice: 19.99,
      regularPrice: 19.99,
      discountPercent: 0,
      targetPrice: null,
      notifyOnThreshold: false,
      notifyOnAllTimeLow: true,
      isHistoricalLow: true,
      historicalLowPrice: 19.99,
      prevHistoricalLowPrice: 19.99,
      snapshotCount: 10,
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).not.toHaveBeenCalled();
    expect(mockDiscord.sendAtlDigest).not.toHaveBeenCalled();
    expect(mockUpdateNotified).not.toHaveBeenCalled();
    expect(result.stats.succeeded).toBe(0);
  });

  it('does not fire ATL alert (individual or digest) when snapshotCount < minSnapshots', async () => {
    // Brand-new wishlist add: first snapshot, equals ITAD historical low.
    // Should be fully skipped.
    const alert = makeAlert({
      currentPrice: 4.99,
      targetPrice: null,
      notifyOnThreshold: false,
      notifyOnAllTimeLow: true,
      isHistoricalLow: true,
      historicalLowPrice: 4.99,
      prevHistoricalLowPrice: null,
      snapshotCount: 1,
    });
    mockGetAlerts.mockReturnValue([alert]);
    mockGetSetting.mockReturnValue('3');
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).not.toHaveBeenCalled();
    expect(mockDiscord.sendAtlDigest).not.toHaveBeenCalled();
    expect(result.stats.succeeded).toBe(0);
  });

  it('still fires threshold alert even when snapshotCount is below ATL threshold', async () => {
    // Even with thin history, an explicit user threshold trigger is honored.
    const alert = makeAlert({
      currentPrice: 4.99,
      targetPrice: 5.00,
      notifyOnThreshold: true,
      notifyOnAllTimeLow: true,
      isHistoricalLow: true,
      historicalLowPrice: 4.99,
      prevHistoricalLowPrice: null,
      snapshotCount: 1,
    });
    mockGetAlerts.mockReturnValue([alert]);
    mockGetSetting.mockReturnValue('3');
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).toHaveBeenCalled();
    expect(result.stats.succeeded).toBe(1);
  });

  it('skips auto-alert candidate entirely when snapshotCount < minSnapshots', async () => {
    mockGetAutoAlertCandidates.mockReturnValue([
      {
        gameId: 99,
        title: 'New Wishlist Game',
        headerImageUrl: null,
        steamAppId: 999,
        reviewDescription: 'Very Positive',
        hltbMain: 10,
        hltbManual: null as boolean | null,
        steamPlaytimeMedian: null as number | null,
        steamPlaytimeSampleSize: null as number | null,
        playtimeSource: 'hltb' as string | null,
        isReleased: true as boolean | null,
        currentPrice: 4.99,
        regularPrice: 9.99,
        discountPercent: 50,
        historicalLowPrice: 4.99,
        dealScore: 80,
        store: 'Steam',
        storeUrl: 'https://store.steam/app/999',
        lastAutoAlertAt: null,
        prevHistoricalLowPrice: null,
        snapshotCount: 1,
        // null = unknown snapshot age; alerts.ts:64 treats null and undefined alike.
        latestSnapshotAt: null as string | null,
        notifiedLowPrice: null,
        releaseDate: null,
        earliestSnapshotDate: null,
      },
    ]);
    mockGetSetting.mockImplementation((key) =>
      key === 'min_snapshots_for_atl_alert' ? '3' : null,
    );
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).not.toHaveBeenCalled();
    expect(mockDiscord.sendAtlDigest).not.toHaveBeenCalled();
    expect(result.stats.succeeded).toBe(0);
  });

  it('sends individual for threshold even if also still-at-ATL', async () => {
    const alert = makeAlert({
      currentPrice: 4.99,
      targetPrice: 5.00,
      notifyOnThreshold: true,
      notifyOnAllTimeLow: true,
      isHistoricalLow: true,
      historicalLowPrice: 4.99,
      prevHistoricalLowPrice: 4.99, // Would be digest if only ATL
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    // Threshold takes priority — individual alert
    expect(mockDiscord.sendPriceAlert).toHaveBeenCalled();
    expect(mockDiscord.sendAtlDigest).not.toHaveBeenCalled();
    expect(result.stats.succeeded).toBe(1);
  });

  it('does not send digest when no still-at-ATL games', async () => {
    const alert = makeAlert({ currentPrice: 9.99, targetPrice: 10.00 });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    await checkPriceAlerts();

    expect(mockDiscord.sendAtlDigest).not.toHaveBeenCalled();
  });

  it('does not notify when price is above target and not at ATL', async () => {
    const alert = makeAlert({
      currentPrice: 15.00,
      targetPrice: 10.00,
      isHistoricalLow: false,
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).not.toHaveBeenCalled();
    expect(result.stats.succeeded).toBe(0);
  });

  it('throttles notifications within the configured period', async () => {
    const recentlyNotified = new Date(Date.now() - 1 * 60 * 60 * 1000).toISOString(); // 1h ago
    const alert = makeAlert({
      currentPrice: 5.00,
      targetPrice: 10.00,
      lastNotifiedAt: recentlyNotified,
    });
    mockGetAlerts.mockReturnValue([alert]);
    mockGetConfig.mockReturnValue({
      alertThrottleHours: 24,
      atlDigestHour: 12,
    } as ReturnType<typeof getEffectiveConfig>);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).not.toHaveBeenCalled();
    expect(result.stats.skipped).toBe(1);
  });

  it('lets a genuine new ATL break through the throttle (Atomfall regression)', async () => {
    // Repro: digest entry on day N consumed the 24h throttle. On day N+1 a
    // genuine new ATL landed inside the throttle window and was silenced.
    // After the fix, isNew ATLs bypass the throttle entirely.
    const recent = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString(); // 12h ago
    const alert = makeAlert({
      currentPrice: 21.49,
      targetPrice: null,
      notifyOnThreshold: false,
      notifyOnAllTimeLow: true,
      isHistoricalLow: true,
      historicalLowPrice: 21.49,
      prevHistoricalLowPrice: 22.49, // Real drop = new ATL
      lastNotifiedAt: recent,
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).toHaveBeenCalledWith(
      expect.objectContaining({ currentPrice: 21.49 })
    );
    expect(mockDiscord.sendAtlDigest).not.toHaveBeenCalled();
    expect(result.stats.succeeded).toBe(1);
  });

  it('does not re-fire a new ATL on a second same-day run (Story of Seasons regression)', async () => {
    // Repro: cron runs every 12h (00:00 + 12:00 UTC) but snapshots dedup to one row
    // per day. A genuine new ATL fires on the 00:00 run and stamps lastNotifiedAt.
    // The 12:00 run sees the *same* (unadvanced) snapshot, so isNewAtl still reads the
    // previous-day baseline and the new-ATL throttle bypass re-fired the identical alert.
    // Fix: the bypass only applies once per snapshot — if we already notified at/after
    // the latest snapshot was recorded, it no longer re-fires as an individual alert.
    // (On this morning digest run the game still correctly joins the once-daily digest,
    // since it's genuinely still at its ATL — just without a duplicate 🏆 ping.)
    const snapshotAt = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString(); // recorded 12h ago
    const notifiedAt = new Date(Date.now() - 12 * 60 * 60 * 1000 + 1000).toISOString(); // fired 1s later
    const alert = makeAlert({
      currentPrice: 33.45,
      targetPrice: 30, // above current, so threshold never triggers
      notifyOnThreshold: true,
      notifyOnAllTimeLow: true,
      isHistoricalLow: true,
      historicalLowPrice: 33.45,
      prevHistoricalLowPrice: 33.49, // previous-day baseline, looks like a "new" ATL
      lastNotifiedAt: notifiedAt,
      latestSnapshotAt: snapshotAt,
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    // The key regression: no duplicate individual 🏆 alert on the second same-day run.
    expect(mockDiscord.sendPriceAlert).not.toHaveBeenCalled();
    // It does belong in the morning still-at-ATL digest, though.
    expect(mockDiscord.sendAtlDigest).toHaveBeenCalledWith([
      expect.objectContaining({ title: 'Test Game', currentPrice: 33.45 }),
    ], 'daily');
    expect(result.stats.succeeded).toBe(1);
  });

  it('does not re-fire when lastNotifiedAt equals the already-notified snapshot', async () => {
    const at = '2026-12-20T18:00:00.000Z';
    mockGetAlerts.mockReturnValue([
      makeAlert({
        currentPrice: 12,
        regularPrice: 19.99,
        discountPercent: 40,
        targetPrice: null,
        notifyOnThreshold: false,
        notifyOnAllTimeLow: true,
        isHistoricalLow: true,
        historicalLowPrice: 9.99,
        prevHistoricalLowPrice: 20,
        lastNotifiedAt: at,
        latestSnapshotAt: at,
        snapshotCount: 4,
        store: 'gog',
      }),
    ]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).not.toHaveBeenCalled();
    expect(mockDiscord.sendAtlDigest).toHaveBeenCalledTimes(1);
    expect(mockDiscord.sendAtlDigest).toHaveBeenCalledWith([
      expect.objectContaining({ title: 'Test Game', currentPrice: 12 }),
    ], 'daily');
    expect(result.stats.succeeded).toBe(1);
  });

  it('still fires a genuine new ATL recorded after the last notification', async () => {
    // Complement to the regression above: when the latest snapshot was recorded *after*
    // the last notification (a real new low landed this run), the bypass must still fire
    // even inside the 24h throttle window — this is the Atomfall day-N+1 case.
    const notifiedAt = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString(); // 12h ago
    const snapshotAt = new Date(Date.now() - 60 * 1000).toISOString(); // recorded 1 min ago
    const alert = makeAlert({
      currentPrice: 19.99,
      targetPrice: null,
      notifyOnThreshold: false,
      notifyOnAllTimeLow: true,
      isHistoricalLow: true,
      historicalLowPrice: 19.99,
      prevHistoricalLowPrice: 22.49, // real drop = new ATL
      lastNotifiedAt: notifiedAt,
      latestSnapshotAt: snapshotAt,
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).toHaveBeenCalledWith(
      expect.objectContaining({ currentPrice: 19.99 })
    );
    expect(result.stats.succeeded).toBe(1);
  });

  it('includes a still-at-ATL game in the daily digest even when recently notified', async () => {
    // The digest is a once-daily reminder gated by the digest window, not the 24h
    // throttle. A game notified an hour ago must still appear in today's complete list
    // (otherwise the list would be missing games that are genuinely still at ATL).
    const recent = new Date(Date.now() - 1 * 60 * 60 * 1000).toISOString();
    const alert = makeAlert({
      currentPrice: 4.99,
      targetPrice: null,
      notifyOnThreshold: false,
      notifyOnAllTimeLow: true,
      isHistoricalLow: true,
      historicalLowPrice: 4.99,
      prevHistoricalLowPrice: 4.99,
      lastNotifiedAt: recent,
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendAtlDigest).toHaveBeenCalledWith([
      expect.objectContaining({ title: 'Test Game', currentPrice: 4.99 }),
    ], 'daily');
    expect(result.stats.succeeded).toBe(1);
  });

  it('does not repeat an occurrence already recorded before the digest hour (new-ATL alerts still fire)', async () => {
    // 00:00 is before atlDigestHour 12, so this run's occurrence is yesterday.
    // That occurrence is already recorded, so the still-at-ATL list is not sent again.
    // A genuine new ATL on the same run must still ping immediately.
    vi.setSystemTime(new Date('2026-06-03T00:00:00Z'));
    mockGetSetting.mockImplementation((key) =>
      key === 'last_atl_digest_date' ? '2026-06-02' : null,
    );
    const stillAtl = makeAlert({
      id: 1,
      title: 'Still ATL',
      currentPrice: 4.99,
      targetPrice: null,
      notifyOnThreshold: false,
      notifyOnAllTimeLow: true,
      isHistoricalLow: true,
      historicalLowPrice: 4.99,
      prevHistoricalLowPrice: 4.99,
    });
    const newAtl = makeAlert({
      id: 2,
      gameId: 2,
      title: 'New ATL',
      currentPrice: 3.99,
      targetPrice: null,
      notifyOnThreshold: false,
      notifyOnAllTimeLow: true,
      isHistoricalLow: true,
      historicalLowPrice: 3.99,
      prevHistoricalLowPrice: 4.99,
    });
    mockGetAlerts.mockReturnValue([stillAtl, newAtl]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendAtlDigest).not.toHaveBeenCalled();
    expect(mockDiscord.sendPriceAlert).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'New ATL' }),
    );
    expect(result.stats.succeeded).toBe(1);
  });

  it('sends a missed digest occurrence before the digest hour and stores that occurrence key', async () => {
    // 00:00 never observes digest hour 12 as currentHour >= digestHour. The
    // occurrence is yesterday. Nothing is recorded, so this run sends and stores
    // yesterday — not today — or a digest hour after the last price check never sends.
    vi.setSystemTime(new Date('2026-06-03T00:00:00Z'));
    const alert = makeAlert({
      currentPrice: 4.99,
      targetPrice: null,
      notifyOnThreshold: false,
      notifyOnAllTimeLow: true,
      isHistoricalLow: true,
      historicalLowPrice: 4.99,
      prevHistoricalLowPrice: 4.99,
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    await checkPriceAlerts();

    expect(mockDiscord.sendAtlDigest).toHaveBeenCalledWith([
      expect.objectContaining({ title: 'Test Game', currentPrice: 4.99 }),
    ], 'daily');
    expect(mockSetSetting).toHaveBeenCalledWith(
      'last_atl_digest_date',
      '2026-06-02',
      expect.any(String),
    );
  });

  it('does not re-send the digest when it already sent earlier today', async () => {
    // Off-cycle run later the same UTC day: the date dedup blocks a second digest.
    mockGetSetting.mockImplementation((key) =>
      key === 'last_atl_digest_date' ? '2026-06-03' : null,
    );
    const alert = makeAlert({
      currentPrice: 4.99,
      targetPrice: null,
      notifyOnThreshold: false,
      notifyOnAllTimeLow: true,
      isHistoricalLow: true,
      historicalLowPrice: 4.99,
      prevHistoricalLowPrice: 4.99,
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendAtlDigest).not.toHaveBeenCalled();
    expect(result.stats.succeeded).toBe(0);
  });

  it('records the digest date after a successful send', async () => {
    const alert = makeAlert({
      currentPrice: 4.99,
      targetPrice: null,
      notifyOnThreshold: false,
      notifyOnAllTimeLow: true,
      isHistoricalLow: true,
      historicalLowPrice: 4.99,
      prevHistoricalLowPrice: 4.99,
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    await checkPriceAlerts();

    expect(mockSetSetting).toHaveBeenCalledWith(
      'last_atl_digest_date',
      '2026-06-03',
      expect.any(String),
    );
  });

  it('auto-alert: new ATL fires individually, still-at-ATL goes to the daily digest', async () => {
    mockGetAutoAlertCandidates.mockReturnValue([
      {
        gameId: 100,
        title: 'Atomfall',
        headerImageUrl: null,
        steamAppId: 100,
        reviewDescription: 'Very Positive',
        hltbMain: 10,
        hltbManual: null as boolean | null,
        steamPlaytimeMedian: null as number | null,
        steamPlaytimeSampleSize: null as number | null,
        playtimeSource: 'hltb' as string | null,
        isReleased: true as boolean | null,
        currentPrice: 21.49,
        regularPrice: 49.99,
        discountPercent: 57,
        historicalLowPrice: 21.49,
        dealScore: 67,
        store: 'Fanatical',
        storeUrl: 'https://fanatical.com/atomfall',
        // Digest from yesterday burned the throttle, but this run is a real new ATL.
        lastAutoAlertAt: new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString(),
        prevHistoricalLowPrice: 22.49,
        snapshotCount: 200,
        // null = unknown snapshot age; alerts.ts:64 treats null and undefined alike.
        latestSnapshotAt: null as string | null,
        notifiedLowPrice: null,
        releaseDate: null,
        earliestSnapshotDate: null,
      },
      {
        gameId: 101,
        title: 'Steady Sale',
        headerImageUrl: null,
        steamAppId: 101,
        reviewDescription: 'Very Positive',
        hltbMain: 10,
        hltbManual: null as boolean | null,
        steamPlaytimeMedian: null as number | null,
        steamPlaytimeSampleSize: null as number | null,
        playtimeSource: 'hltb' as string | null,
        isReleased: true as boolean | null,
        currentPrice: 4.99,
        regularPrice: 9.99,
        discountPercent: 50,
        historicalLowPrice: 4.99,
        dealScore: 80,
        store: 'Steam',
        storeUrl: 'https://store.steampowered.com/app/101',
        lastAutoAlertAt: new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString(),
        prevHistoricalLowPrice: 4.99, // Same as before — still at ATL
        snapshotCount: 200,
        // null = unknown snapshot age; alerts.ts:64 treats null and undefined alike.
        latestSnapshotAt: null as string | null,
        notifiedLowPrice: null,
        releaseDate: null,
        earliestSnapshotDate: null,
      },
    ]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    // Atomfall (new ATL) fires individually; Steady Sale (still ATL) joins the daily digest
    // regardless of its recent notification — the daily gate, not the 24h throttle, governs it.
    expect(mockDiscord.sendPriceAlert).toHaveBeenCalledTimes(1);
    expect(mockDiscord.sendPriceAlert).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Atomfall', currentPrice: 21.49 })
    );
    expect(mockDiscord.sendAtlDigest).toHaveBeenCalledWith([
      expect.objectContaining({ title: 'Steady Sale', currentPrice: 4.99 }),
    ], 'daily');
    expect(result.stats.succeeded).toBe(2);
  });

  describe('new-ATL burst condensing', () => {
    // A genuinely-new-ATL alert with plenty of history, distinct per index so each marks
    // its own throttle slot. Mirrors a Steam-sale flood where many wishlist games hit a
    // fresh low in the same price-check run.
    function makeNewAtlAlert(i: number) {
      return makeAlert({
        id: i,
        gameId: i,
        title: `Sale Game ${i}`,
        targetPrice: null,
        notifyOnThreshold: false,
        notifyOnAllTimeLow: true,
        isHistoricalLow: true,
        currentPrice: 5 + i,
        historicalLowPrice: 5 + i,
        prevHistoricalLowPrice: 12 + i, // strictly higher than current = genuine new ATL
      });
    }

    // Low threshold so a handful of alerts trips the burst gate without building 8 fixtures.
    function withBurstThreshold(n: number) {
      mockGetSetting.mockImplementation((key: string) => (key === 'atl_burst_threshold' ? String(n) : null));
    }

    it('collapses a flood of new ATLs into one digest on both channels, not N pings', async () => {
      withBurstThreshold(3);
      mockGetAlerts.mockReturnValue([1, 2, 3, 4].map(makeNewAtlAlert));
      const mockDiscord = makeMockDiscord();
      mockGetDiscordClient.mockReturnValue(mockDiscord);

      const result = await checkPriceAlerts();

      // No individual pings — the whole flood condenses into a single 'new' digest.
      expect(mockDiscord.sendPriceAlert).not.toHaveBeenCalled();
      expect(mockDiscord.sendAtlDigest).toHaveBeenCalledTimes(1);
      expect(mockDiscord.sendAtlDigest).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ title: 'Sale Game 1' }),
          expect.objectContaining({ title: 'Sale Game 4' }),
        ]),
        'new',
      );
      // Every condensed alert still marks its own throttle slot, preserving per-game dedup.
      expect(mockUpdateNotified).toHaveBeenCalledTimes(4);
      expect(result.stats.succeeded).toBe(4);
    });

    it('keeps new ATLs individual below the burst threshold', async () => {
      withBurstThreshold(3);
      mockGetAlerts.mockReturnValue([1, 2].map(makeNewAtlAlert));
      const mockDiscord = makeMockDiscord();
      mockGetDiscordClient.mockReturnValue(mockDiscord);

      const result = await checkPriceAlerts();

      expect(mockDiscord.sendPriceAlert).toHaveBeenCalledTimes(2);
      expect(mockDiscord.sendAtlDigest).not.toHaveBeenCalled();
      expect(result.stats.succeeded).toBe(2);
    });

    it('never buries free games or explicit threshold hits in the burst digest', async () => {
      withBurstThreshold(3);
      const freeGame = makeAlert({
        id: 90,
        gameId: 90,
        title: 'Free Game',
        currentPrice: 0,
        notifyOnThreshold: false,
        notifyOnAllTimeLow: false,
      });
      const thresholdHit = makeAlert({
        id: 91,
        gameId: 91,
        title: 'Target Hit',
        currentPrice: 8,
        targetPrice: 10,
        notifyOnThreshold: true,
        notifyOnAllTimeLow: false,
      });
      mockGetAlerts.mockReturnValue([...[1, 2, 3].map(makeNewAtlAlert), freeGame, thresholdHit]);
      const mockDiscord = makeMockDiscord();
      mockGetDiscordClient.mockReturnValue(mockDiscord);

      const result = await checkPriceAlerts();

      // The 3 new ATLs condense; the free game and the user's explicit target still ping individually.
      const burstCall = vi.mocked(mockDiscord.sendAtlDigest).mock.calls[0];
      expect(burstCall[1]).toBe('new');
      expect(burstCall[0]).toHaveLength(3);
      expect(burstCall[0].map((g) => g.title)).not.toContain('Free Game');
      expect(mockDiscord.sendPriceAlert).toHaveBeenCalledTimes(2);
      const pingedTitles = vi.mocked(mockDiscord.sendPriceAlert).mock.calls.map((c) => c[0].title);
      expect(pingedTitles).toEqual(expect.arrayContaining(['Free Game', 'Target Hit']));
      expect(result.stats.succeeded).toBe(5);
    });

    it('routes the burst under the individual-deal category, not the digest toggle', async () => {
      // A user who silenced the lower-signal still-at-ATL digest but kept individual deals on
      // must still hear about a sale's genuinely-new lows. Disable deal-digest, keep deal-individual.
      withBurstThreshold(3);
      mockGetNotificationPreferences.mockReturnValue({
        ...DEFAULT_PREFERENCES,
        categories: {
          ...DEFAULT_PREFERENCES.categories,
          'deal-individual': { inApp: true, discord: true },
          'deal-digest': { inApp: false, discord: false },
        },
      });
      mockGetAlerts.mockReturnValue([1, 2, 3, 4].map(makeNewAtlAlert));
      const mockDiscord = makeMockDiscord();
      mockGetDiscordClient.mockReturnValue(mockDiscord);

      const result = await checkPriceAlerts();

      // Burst still delivers on Discord because it follows the (enabled) individual-deal routing.
      expect(mockDiscord.sendAtlDigest).toHaveBeenCalledWith(expect.any(Array), 'new');
      expect(result.stats.succeeded).toBe(4);
    });

    it('still suppresses the once-daily still-at-ATL digest when the digest category is off', async () => {
      // Counterpart to the above: the genuine roundup digest *should* honor the deal-digest toggle.
      mockGetNotificationPreferences.mockReturnValue({
        ...DEFAULT_PREFERENCES,
        categories: {
          ...DEFAULT_PREFERENCES.categories,
          'deal-digest': { inApp: false, discord: false },
        },
      });
      mockGetAlerts.mockReturnValue([
        makeAlert({
          currentPrice: 4.99,
          targetPrice: null,
          notifyOnThreshold: false,
          notifyOnAllTimeLow: true,
          isHistoricalLow: true,
          historicalLowPrice: 4.99,
          prevHistoricalLowPrice: 4.99, // still at ATL → daily digest path
        }),
      ]);
      const mockDiscord = makeMockDiscord();
      mockGetDiscordClient.mockReturnValue(mockDiscord);

      await checkPriceAlerts();

      // createNotification is mocked to return null (in-app not delivered) and Discord
      // routing is off, so the still-at-ATL digest reaches no channel.
      expect(mockDiscord.sendAtlDigest).not.toHaveBeenCalled();
    });

    it('uses a default threshold of 8 when the setting is unset', async () => {
      // beforeEach leaves getSetting → null, so the default (8) applies. 8 new ATLs condense.
      mockGetAlerts.mockReturnValue([1, 2, 3, 4, 5, 6, 7, 8].map(makeNewAtlAlert));
      const mockDiscord = makeMockDiscord();
      mockGetDiscordClient.mockReturnValue(mockDiscord);

      await checkPriceAlerts();

      expect(mockDiscord.sendPriceAlert).not.toHaveBeenCalled();
      expect(mockDiscord.sendAtlDigest).toHaveBeenCalledWith(expect.any(Array), 'new');
    });

    it('logs a failed discord channel for a burst and still marks each game sent when in-app delivered', async () => {
      withBurstThreshold(3);
      mockCreateNotification.mockReturnValue(7);
      mockGetAlerts.mockReturnValue([1, 2, 3].map(makeNewAtlAlert));
      const mockDiscord = makeMockDiscord({
        sendAtlDigest: vi.fn().mockResolvedValue(false),
      });
      mockGetDiscordClient.mockReturnValue(mockDiscord);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await checkPriceAlerts();

        expect(mockUpdateNotified).toHaveBeenCalledTimes(3);
        const logged = warn.mock.calls.map((call) => String(call[0])).join('\n');
        expect(logged).toContain('discord channel failed for 3 games');
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('allows notification when throttle period has expired', async () => {
    const oldNotification = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(); // 48h ago
    const alert = makeAlert({
      currentPrice: 5.00,
      targetPrice: 10.00,
      lastNotifiedAt: oldNotification,
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).toHaveBeenCalled();
    expect(result.stats.succeeded).toBe(1);
  });

  it('does not update lastNotified when Discord send fails', async () => {
    const alert = makeAlert({ currentPrice: 5.00, targetPrice: 10.00 });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord({
      sendPriceAlert: vi.fn().mockResolvedValue(false),
    });
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockUpdateNotified).not.toHaveBeenCalled();
    expect(result.stats.succeeded).toBe(0);
  });

  it('does not update lastNotified when digest send fails', async () => {
    const alert = makeAlert({
      currentPrice: 4.99,
      targetPrice: null,
      notifyOnThreshold: false,
      notifyOnAllTimeLow: true,
      isHistoricalLow: true,
      historicalLowPrice: 4.99,
      prevHistoricalLowPrice: 4.99,
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord({
      sendAtlDigest: vi.fn().mockResolvedValue(false),
    });
    mockGetDiscordClient.mockReturnValue(mockDiscord);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await checkPriceAlerts();

      expect(mockUpdateNotified).not.toHaveBeenCalled();
      expect(result.stats.succeeded).toBe(0);
      const logged = warn.mock.calls.map((call) => String(call[0])).join('\n');
      expect(logged).toContain('in-app channel failed for 1 games');
      expect(logged).toContain('discord channel failed for 1 games');
    } finally {
      warn.mockRestore();
    }
  });

  it('marks the digest sent when only in-app delivered, and logs the failed discord channel', async () => {
    mockCreateNotification.mockReturnValue(7);
    const alert = makeAlert({
      currentPrice: 4.99,
      targetPrice: null,
      notifyOnThreshold: false,
      notifyOnAllTimeLow: true,
      isHistoricalLow: true,
      historicalLowPrice: 4.99,
      prevHistoricalLowPrice: 4.99,
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord({
      sendAtlDigest: vi.fn().mockResolvedValue(false),
    });
    mockGetDiscordClient.mockReturnValue(mockDiscord);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await checkPriceAlerts();

      // Either channel delivered: do not retry, or the in-app row would duplicate.
      expect(mockUpdateNotified).toHaveBeenCalledWith(1);
      const logged = warn.mock.calls.map((call) => String(call[0])).join('\n');
      expect(logged).toContain('discord channel failed for 1 games');
      expect(logged).not.toContain('in-app channel failed');
    } finally {
      warn.mockRestore();
    }
  });

  it('logs a failed in-app channel and still marks the digest sent when discord delivered', async () => {
    const alert = makeAlert({
      currentPrice: 4.99,
      targetPrice: null,
      notifyOnThreshold: false,
      notifyOnAllTimeLow: true,
      isHistoricalLow: true,
      historicalLowPrice: 4.99,
      prevHistoricalLowPrice: 4.99,
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await checkPriceAlerts();

      expect(mockUpdateNotified).toHaveBeenCalledWith(1);
      const logged = warn.mock.calls.map((call) => String(call[0])).join('\n');
      expect(logged).toContain('in-app channel failed for 1 games');
      expect(logged).not.toContain('discord channel failed');
    } finally {
      warn.mockRestore();
    }
  });

  it('logs a failed discord channel for a short-history notice and still marks it sent when in-app delivered', async () => {
    mockCreateNotification.mockReturnValue(7);
    mockGetAutoAlertCandidates.mockReturnValue([
      makeCandidate({
        gameId: 795420,
        title: 'The Darkside Detective: A Fumble in the Dark',
        currentPrice: 3.99,
        regularPrice: 12.99,
        discountPercent: 69,
        historicalLowPrice: 3.99,
        prevHistoricalLowPrice: 4.54,
        releaseDate: 'Apr 15, 2021',
        earliestSnapshotDate: '2026-02-06',
      }),
    ]);
    const mockDiscord = makeMockDiscord({
      sendAtlDigest: vi.fn().mockResolvedValue(false),
    });
    mockGetDiscordClient.mockReturnValue(mockDiscord);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await checkPriceAlerts();

      expect(_mockUpdateAutoNotified).toHaveBeenCalledWith(795420, 'user-1');
      const logged = warn.mock.calls.map((call) => String(call[0])).join('\n');
      expect(logged).toContain('discord channel failed for 1 games');
    } finally {
      warn.mockRestore();
    }
  });

  function stillAtAtlAlert() {
    return makeAlert({
      currentPrice: 4.99,
      targetPrice: null,
      notifyOnThreshold: false,
      notifyOnAllTimeLow: true,
      isHistoricalLow: true,
      historicalLowPrice: 4.99,
      prevHistoricalLowPrice: 4.99,
    });
  }

  it('does not log a delivery failure when a channel is switched off', async () => {
    mockCreateNotification.mockReturnValue(7);
    mockGetNotificationPreferences.mockReturnValue({
      ...DEFAULT_PREFERENCES,
      categories: {
        ...DEFAULT_PREFERENCES.categories,
        'deal-digest': { inApp: false, discord: false },
      },
    });
    mockGetAlerts.mockReturnValue([stillAtAtlAlert()]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await checkPriceAlerts();

      expect(mockDiscord.sendAtlDigest).not.toHaveBeenCalled();
      expect(mockCreateNotification).not.toHaveBeenCalled();
      expect(mockUpdateNotified).not.toHaveBeenCalled();
      const logged = warn.mock.calls.map((call) => String(call[0])).join('\n');
      expect(logged).not.toContain('channel failed');
    } finally {
      warn.mockRestore();
    }
  });

  it('does not log a delivery failure when quiet hours suppress Discord', async () => {
    // System time is 12:00 UTC, inside 0→23. In-app still records; Discord is not attempted.
    mockCreateNotification.mockReturnValue(7);
    mockGetNotificationPreferences.mockReturnValue({
      ...DEFAULT_PREFERENCES,
      quietHours: { enabled: true, start: 0, end: 23 },
    });
    mockGetAlerts.mockReturnValue([stillAtAtlAlert()]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await checkPriceAlerts();

      expect(mockDiscord.sendAtlDigest).not.toHaveBeenCalled();
      expect(mockUpdateNotified).toHaveBeenCalledWith(1);
      const logged = warn.mock.calls.map((call) => String(call[0])).join('\n');
      expect(logged).not.toContain('channel failed');
    } finally {
      warn.mockRestore();
    }
  });

  it('logs a failed discord channel when an attempted digest send is rejected', async () => {
    mockCreateNotification.mockReturnValue(7);
    mockGetAlerts.mockReturnValue([stillAtAtlAlert()]);
    const mockDiscord = makeMockDiscord({
      sendAtlDigest: vi.fn().mockResolvedValue(false),
    });
    mockGetDiscordClient.mockReturnValue(mockDiscord);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await checkPriceAlerts();

      expect(mockDiscord.sendAtlDigest).toHaveBeenCalledTimes(1);
      expect(mockUpdateNotified).toHaveBeenCalledWith(1);
      const logged = warn.mock.calls.map((call) => String(call[0])).join('\n');
      expect(logged).toContain('discord channel failed for 1 games');
      expect(logged).not.toContain('in-app channel failed');
    } finally {
      warn.mockRestore();
    }
  });

  it('computes $/hr when hltbMain is available', async () => {
    const alert = makeAlert({
      currentPrice: 10.00,
      targetPrice: 15.00,
      hltbMain: 5,
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).toHaveBeenCalledWith(
      expect.objectContaining({ dollarsPerHour: 2 })
    );
  });

  it('Y4: an automatic row\'s $/hr uses the reviewers\' median, as its score does, and names it', async () => {
    const alert = makeAlert({
      currentPrice: 30.00,
      targetPrice: 40.00,
      hltbMain: 20,
      steamPlaytimeMedian: 50,
      steamPlaytimeSampleSize: 120,
      playtimeSource: 'auto',
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).toHaveBeenCalledWith(expect.objectContaining({
      dollarsPerHour: 0.6,
      dollarsPerHourBasis: "Automatic: ~50h reviewers' median playtime (from 120 reviews)",
    }));
  });

  it('Y5: a legacy row\'s $/hr stays on its story hours', async () => {
    const alert = makeAlert({
      currentPrice: 30.00,
      targetPrice: 40.00,
      hltbMain: 20,
      steamPlaytimeMedian: 50,
      steamPlaytimeSampleSize: 120,
      playtimeSource: 'hltb',
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).toHaveBeenCalledWith(expect.objectContaining({
      dollarsPerHour: 1.5,
      dollarsPerHourBasis: '20h main story (HowLongToBeat, cached)',
    }));
  });

  it('an auto candidate with no story hours and a stored \'hltb\' preference prices $/hr on the median', async () => {
    mockGetAutoAlertCandidates.mockReturnValue([makeCandidate({
      currentPrice: 10.00,
      historicalLowPrice: 10.00,
      hltbMain: null,
      steamPlaytimeMedian: 25,
      playtimeSource: 'hltb',
      isReleased: true,
      priceRecurrence: rec('new'),
    })]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).toHaveBeenCalledWith(
      expect.objectContaining({ dollarsPerHour: 10.00 / 25 })
    );
  });

  it('omits $/hr when hltbMain is null', async () => {
    const alert = makeAlert({
      currentPrice: 10.00,
      targetPrice: 15.00,
      hltbMain: null,
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).toHaveBeenCalledWith(
      expect.objectContaining({ dollarsPerHour: undefined })
    );
  });

  it('omits $/hr when hltbMain is 0', async () => {
    const alert = makeAlert({
      currentPrice: 10.00,
      targetPrice: 15.00,
      hltbMain: 0,
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).toHaveBeenCalledWith(
      expect.objectContaining({ dollarsPerHour: undefined })
    );
  });

  it('processes multiple alerts: individual + digest + skip', async () => {
    const alerts = [
      makeAlert({ id: 1, title: 'Game A', currentPrice: 5.00, targetPrice: 10.00 }),
      makeAlert({ id: 2, title: 'Game B', currentPrice: 30.00, targetPrice: 10.00, isHistoricalLow: false }),
      makeAlert({ id: 3, title: 'Game C', currentPrice: 0, notifyOnThreshold: false, notifyOnAllTimeLow: false }),
    ];
    mockGetAlerts.mockReturnValue(alerts);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    // Game A (below target) and Game C (free) should notify individually; Game B should not
    expect(mockDiscord.sendPriceAlert).toHaveBeenCalledTimes(2);
    expect(result.stats.succeeded).toBe(2);
  });

  it('mixes individual and digest alerts correctly', async () => {
    const alerts = [
      // New ATL = individual
      makeAlert({ id: 1, title: 'New ATL Game', currentPrice: 3.99, targetPrice: null, notifyOnThreshold: false, notifyOnAllTimeLow: true, isHistoricalLow: true, historicalLowPrice: 3.99, prevHistoricalLowPrice: 4.99 }),
      // Still at ATL = digest
      makeAlert({ id: 2, gameId: 2, title: 'Still ATL Game', currentPrice: 4.99, targetPrice: null, notifyOnThreshold: false, notifyOnAllTimeLow: true, isHistoricalLow: true, historicalLowPrice: 4.99, prevHistoricalLowPrice: 4.99 }),
    ];
    mockGetAlerts.mockReturnValue(alerts);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).toHaveBeenCalledTimes(1);
    expect(mockDiscord.sendPriceAlert).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'New ATL Game' })
    );
    expect(mockDiscord.sendAtlDigest).toHaveBeenCalledWith([
      expect.objectContaining({ title: 'Still ATL Game' }),
    ], 'daily');
    expect(result.stats.succeeded).toBe(2);
  });

  it('uses provided userId instead of getFirstUserId', async () => {
    mockGetAlerts.mockReturnValue([]);

    await checkPriceAlerts(undefined, 'custom-user');

    expect(mockGetAlerts).toHaveBeenCalledWith('custom-user', expect.any(Date));
    expect(mockGetFirstUserId).not.toHaveBeenCalled();
  });

  it('calls onProgress during processing', async () => {
    const alerts = [
      makeAlert({ id: 1, currentPrice: 5.00, targetPrice: 10.00 }),
      makeAlert({ id: 2, currentPrice: 5.00, targetPrice: 10.00 }),
    ];
    mockGetAlerts.mockReturnValue(alerts);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const onProgress = vi.fn();
    await checkPriceAlerts(onProgress);

    expect(onProgress).toHaveBeenCalledWith(0, 2);
  });

  it('uses Steam store URL as fallback when storeUrl is null', async () => {
    const alert = makeAlert({
      currentPrice: 5.00,
      targetPrice: 10.00,
      storeUrl: null,
      steamAppId: 440,
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        storeUrl: 'https://store.steampowered.com/app/440',
      })
    );
  });

  it('propagates errors and logs sync failure', async () => {
    mockGetAlerts.mockImplementation(() => { throw new Error('DB read failed'); });

    await expect(checkPriceAlerts()).rejects.toThrow('DB read failed');
    expect(mockCompleteSyncLog).toHaveBeenCalledWith(42, 'error', 0, 'DB read failed');
  });

  it('does not notify when notifyOnThreshold is false and price is below target', async () => {
    const alert = makeAlert({
      currentPrice: 5.00,
      targetPrice: 10.00,
      notifyOnThreshold: false,
      notifyOnAllTimeLow: false,
      isHistoricalLow: false,
    });
    mockGetAlerts.mockReturnValue([alert]);
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    const result = await checkPriceAlerts();

    expect(mockDiscord.sendPriceAlert).not.toHaveBeenCalled();
    expect(result.stats.succeeded).toBe(0);
  });
});

// ============================================================================
// Extraction fidelity: evaluateExplicitAlerts / evaluateAutoAlertCandidates
//
// Plan 29 §Phase 4: checkPriceAlerts's two sequential evaluation loops were
// extracted verbatim into these two functions. The `describe('checkPriceAlerts', ...)`
// suite above already proves the full pipeline (evaluate + dispatch) is unchanged.
// This block adds two more layers of evidence specifically requested for behavior
// identity: (1) frozen, independently re-derived "reference" implementations of the
// pre-extraction control flow (routing/throttle/count decisions — payload construction
// via buildAlertPayload is an unmodified shared helper, not part of what moved, so it's
// intentionally excluded from the diff), asserted identical to the real extracted
// functions' output for a representative multi-item batch; and (2) direct, table-driven
// unit tests of each extracted function's branches/edge cases in isolation.
// ============================================================================

/** Frozen pre-extraction reference for the explicit-alert loop's routing decisions. */
function referenceExplicitDecisions(
  activeAlerts: ActiveAlertRowLike[],
  minSnapshots: number,
  now: Date,
  alertThrottleHours: number,
  digestSend: boolean,
): { decisions: Decision[]; throttled: number; insufficientHistory: number } {
  let throttled = 0;
  let insufficientHistory = 0;
  const decisions: Decision[] = [];

  for (const alert of activeAlerts) {
    const isFree = alert.currentPrice === 0;
    const triggeredByThreshold = !!(
      alert.notifyOnThreshold &&
      alert.targetPrice !== null &&
      alert.currentPrice <= alert.targetPrice
    );
    const atlGated = alert.notifyOnAllTimeLow && alert.isHistoricalLow && alert.snapshotCount < minSnapshots;
    if (atlGated) insufficientHistory++;
    const atlTriggered = !!alert.notifyOnAllTimeLow && !!alert.isHistoricalLow && !atlGated;
    const isNew =
      atlTriggered &&
      alert.priceRecurrence?.kind === 'new' &&
      !alreadyNotifiedForSnapshot(alert.lastNotifiedAt, alert.latestSnapshotAt);

    const shouldNotify = isFree || triggeredByThreshold || atlTriggered;
    if (!shouldNotify) continue;

    const routeIndividual = isFree || triggeredByThreshold || isNew;

    if (routeIndividual) {
      if (!isNew && alert.lastNotifiedAt) {
        const lastNotified = new Date(alert.lastNotifiedAt);
        const hoursSince = (now.getTime() - lastNotified.getTime()) / (1000 * 60 * 60);
        if (hoursSince < alertThrottleHours) {
          throttled++;
          continue;
        }
      }
      decisions.push({
        type: 'individual',
        gameId: alert.gameId,
        individualKind: isFree || triggeredByThreshold ? 'priority' : 'new-atl',
      });
    } else if (alert.discountPercent > 0) {
      if (!digestSend) continue;
      decisions.push({ type: 'digest', gameId: alert.gameId });
    }
    // else: at "ATL" because regular price never dropped — not a deal, skip silently
  }

  return { decisions, throttled, insufficientHistory };
}

/** Frozen pre-extraction reference for the auto-alert-candidate loop's routing decisions. */
function referenceAutoDecisions(
  candidates: AutoAlertCandidateLike[],
  minSnapshots: number,
  now: Date,
  alertThrottleHours: number,
  digestSend: boolean,
): { decisions: Decision[]; throttled: number; insufficientHistory: number } {
  let throttled = 0;
  let insufficientHistory = 0;
  const decisions: Decision[] = [];

  for (const candidate of candidates) {
    if (candidate.snapshotCount < minSnapshots) {
      insufficientHistory++;
      continue;
    }

    const isFree = candidate.currentPrice === 0;
    const isNew =
      candidate.priceRecurrence?.kind === 'new' &&
      !alreadyNotifiedForSnapshot(candidate.lastAutoAlertAt, candidate.latestSnapshotAt);

    if (isFree || isNew) {
      if (!isNew && candidate.lastAutoAlertAt) {
        const lastNotified = new Date(candidate.lastAutoAlertAt);
        const hoursSince = (now.getTime() - lastNotified.getTime()) / (1000 * 60 * 60);
        if (hoursSince < alertThrottleHours) {
          throttled++;
          continue;
        }
      }
      decisions.push({ type: 'individual', gameId: candidate.gameId, individualKind: isFree ? 'priority' : 'new-atl' });
    } else if (candidate.discountPercent > 0) {
      if (!digestSend) continue;
      decisions.push({ type: 'digest', gameId: candidate.gameId });
    }
    // else: at "ATL" because regular price never dropped — not a deal, skip silently
  }

  return { decisions, throttled, insufficientHistory };
}

interface Decision {
  type: 'individual' | 'digest' | 'short-history';
  gameId: number;
  individualKind?: 'new-atl' | 'priority';
}

type ActiveAlertRowLike = ReturnType<typeof makeAlert>;
type AutoAlertCandidateLike = ReturnType<typeof makeCandidate>;

function makeCandidate(overrides: Record<string, unknown> = {}) {
  const row = makeCandidateRow(overrides);
  return { priceRecurrence: legacyRecurrence(row) as PriceRecurrence | null, ...row };
}

function makeCandidateRow(overrides: Record<string, unknown> = {}) {
  return {
    gameId: 1,
    title: 'Auto Candidate',
    headerImageUrl: null,
    steamAppId: 500,
    reviewDescription: 'Very Positive',
    hltbMain: 10,
    hltbManual: null as boolean | null,
    steamPlaytimeMedian: null as number | null,
    steamPlaytimeSampleSize: null as number | null,
    playtimeSource: 'hltb' as string | null,
    isReleased: true as boolean | null,
    currentPrice: 9.99,
    regularPrice: 19.99,
    discountPercent: 50,
    historicalLowPrice: 9.99,
    dealScore: 80,
    store: 'Steam',
    storeUrl: 'https://store.steam/app/500',
    lastAutoAlertAt: null as string | null,
    prevHistoricalLowPrice: null as number | null,
    snapshotCount: 10,
    latestSnapshotAt: null as string | null,
    notifiedLowPrice: null as number | null,
    releaseDate: null as string | null,
    earliestSnapshotDate: null as string | null,
    ...overrides,
  };
}

/** Extract just the comparable routing fields from a real PendingNotification[]. */
function toDecisions(notifications: PendingNotification[]): Decision[] {
  return notifications.map((n) => ({
    type: n.type,
    gameId: n.gameId,
    individualKind: n.individualKind,
  }));
}

describe('evaluateExplicitAlerts (extraction fidelity)', () => {
  const now = new Date('2026-06-03T12:00:00Z');
  const minSnapshots = 3;
  const alertThrottleHours = 24;

  it('matches the frozen pre-extraction reference across a representative batch (free, threshold, new-ATL, still-at-ATL digest, non-deal skip, insufficient-history, throttled)', () => {
    const alerts = [
      makeAlert({ id: 1, gameId: 1, currentPrice: 0, notifyOnThreshold: false, notifyOnAllTimeLow: false }),
      makeAlert({ id: 2, gameId: 2, currentPrice: 9.99, targetPrice: 10, notifyOnThreshold: true, notifyOnAllTimeLow: false }),
      makeAlert({
        id: 3, gameId: 3, currentPrice: 3.99, targetPrice: null, notifyOnThreshold: false,
        notifyOnAllTimeLow: true, isHistoricalLow: true, historicalLowPrice: 3.99, prevHistoricalLowPrice: 4.99,
      }),
      makeAlert({
        id: 4, gameId: 4, currentPrice: 4.99, targetPrice: null, notifyOnThreshold: false,
        notifyOnAllTimeLow: true, isHistoricalLow: true, historicalLowPrice: 4.99, prevHistoricalLowPrice: 4.99, discountPercent: 50,
      }),
      makeAlert({
        id: 5, gameId: 5, currentPrice: 19.99, regularPrice: 19.99, discountPercent: 0, targetPrice: null,
        notifyOnThreshold: false, notifyOnAllTimeLow: true, isHistoricalLow: true, historicalLowPrice: 19.99, prevHistoricalLowPrice: 19.99,
      }),
      makeAlert({
        id: 6, gameId: 6, currentPrice: 4.99, targetPrice: null, notifyOnThreshold: false,
        notifyOnAllTimeLow: true, isHistoricalLow: true, historicalLowPrice: 4.99, prevHistoricalLowPrice: null, snapshotCount: 1,
      }),
      makeAlert({
        id: 7, gameId: 7, currentPrice: 8.00, targetPrice: 8.00, notifyOnThreshold: true, notifyOnAllTimeLow: false,
        lastNotifiedAt: '2026-06-03T02:00:00Z', // 10h ago, inside the 24h throttle
      }),
    ];

    const reference = referenceExplicitDecisions(alerts, minSnapshots, now, alertThrottleHours, true);
    const real = evaluateExplicitAlerts(alerts, minSnapshots, now, alertThrottleHours, true);

    expect(toDecisions(real.notifications)).toEqual(reference.decisions);
    expect(real.throttled).toBe(reference.throttled);
    expect(real.insufficientHistory).toBe(reference.insufficientHistory);
    // Pin the expected shape explicitly too, not just reference-equality:
    expect(toDecisions(real.notifications)).toEqual([
      { type: 'individual', gameId: 1, individualKind: 'priority' }, // free
      { type: 'individual', gameId: 2, individualKind: 'priority' }, // threshold
      { type: 'individual', gameId: 3, individualKind: 'new-atl' },  // genuine new ATL
      { type: 'digest', gameId: 4, individualKind: undefined },     // still-at-ATL, discounted
      // gameId 5 skipped: non-deal (discount 0%)
      // gameId 6 skipped: insufficient history
      // gameId 7 skipped: throttled
    ]);
    expect(real.throttled).toBe(1);
    expect(real.insufficientHistory).toBe(1);
  });

  it('a genuine new-ATL bypasses the throttle even with a recent lastNotifiedAt', () => {
    const alerts = [
      makeAlert({
        gameId: 10, currentPrice: 3.99, targetPrice: null, notifyOnThreshold: false,
        notifyOnAllTimeLow: true, isHistoricalLow: true, historicalLowPrice: 3.99, prevHistoricalLowPrice: 4.99,
        lastNotifiedAt: '2026-06-03T11:00:00Z', // 1h ago — would throttle a non-new-ATL trigger
        latestSnapshotAt: '2026-06-03T11:30:00Z', // recorded AFTER the last notification — this snapshot is unnotified
      }),
    ];
    const real = evaluateExplicitAlerts(alerts, minSnapshots, now, alertThrottleHours, true);
    expect(toDecisions(real.notifications)).toEqual([{ type: 'individual', gameId: 10, individualKind: 'new-atl' }]);
    expect(real.throttled).toBe(0);
  });

  it('suppresses still-at-ATL digest entries when digestSend is false, without affecting individual alerts', () => {
    const alerts = [
      makeAlert({
        gameId: 20, currentPrice: 4.99, targetPrice: null, notifyOnThreshold: false,
        notifyOnAllTimeLow: true, isHistoricalLow: true, historicalLowPrice: 4.99, prevHistoricalLowPrice: 4.99, discountPercent: 50,
      }),
      makeAlert({ gameId: 21, currentPrice: 0, notifyOnThreshold: false, notifyOnAllTimeLow: false }),
    ];
    const real = evaluateExplicitAlerts(alerts, minSnapshots, now, alertThrottleHours, false);
    expect(toDecisions(real.notifications)).toEqual([{ type: 'individual', gameId: 21, individualKind: 'priority' }]);
  });

  it('calls onProgress once per alert, with the accumulated pending count at that point', () => {
    const alerts = [
      makeAlert({ gameId: 30, currentPrice: 0, notifyOnThreshold: false, notifyOnAllTimeLow: false }), // pushes
      makeAlert({ gameId: 31, currentPrice: 5, targetPrice: 10, notifyOnThreshold: false, notifyOnAllTimeLow: false }), // no-op
      makeAlert({ gameId: 32, currentPrice: 0, notifyOnThreshold: false, notifyOnAllTimeLow: false }), // pushes
    ];
    const onProgress = vi.fn();
    evaluateExplicitAlerts(alerts, minSnapshots, now, alertThrottleHours, true, onProgress);
    expect(onProgress.mock.calls).toEqual([
      [0, 3], // before alert 30 — nothing pending yet
      [1, 3], // before alert 31 — alert 30 already pushed
      [1, 3], // before alert 32 — alert 31 was a no-op, count unchanged
    ]);
  });

  it('handles an empty alert list (no notifications, zero counts)', () => {
    const real = evaluateExplicitAlerts([], minSnapshots, now, alertThrottleHours, true);
    expect(real).toEqual({ notifications: [], throttled: 0, insufficientHistory: 0, shortHistory: 0 });
  });
});

describe('evaluateAutoAlertCandidates (extraction fidelity)', () => {
  const now = new Date('2026-06-03T12:00:00Z');
  const minSnapshots = 3;
  const alertThrottleHours = 24;
  const effectiveUserId = 'user-1';

  it('matches the frozen pre-extraction reference across a representative batch (free, new-ATL, still-at-ATL digest, non-deal skip, insufficient-history, throttled)', () => {
    const candidates = [
      makeCandidate({ gameId: 1, currentPrice: 0 }),
      makeCandidate({ gameId: 2, currentPrice: 3.99, historicalLowPrice: 3.99, prevHistoricalLowPrice: 4.99 }),
      makeCandidate({ gameId: 3, currentPrice: 4.99, historicalLowPrice: 4.99, prevHistoricalLowPrice: 4.99, discountPercent: 50 }),
      makeCandidate({ gameId: 4, currentPrice: 19.99, regularPrice: 19.99, discountPercent: 0, historicalLowPrice: 19.99, prevHistoricalLowPrice: 19.99 }),
      makeCandidate({ gameId: 5, snapshotCount: 1 }),
      makeCandidate({
        gameId: 6, currentPrice: 8.0, historicalLowPrice: 8.0, prevHistoricalLowPrice: 8.0, discountPercent: 0,
        lastAutoAlertAt: null,
      }),
      makeCandidate({
        // Free, but a non-new-ATL free game is still throttle-checked (only a genuine
        // new ATL bypasses); 10h ago is inside the 24h throttle window, so this is skipped.
        gameId: 7, currentPrice: 0, lastAutoAlertAt: '2026-06-03T02:00:00Z',
      }),
    ];

    const reference = referenceAutoDecisions(candidates, minSnapshots, now, alertThrottleHours, true);
    const real = evaluateAutoAlertCandidates(candidates, minSnapshots, now, alertThrottleHours, true, effectiveUserId);

    expect(toDecisions(real.notifications)).toEqual(reference.decisions);
    expect(real.throttled).toBe(reference.throttled);
    expect(real.insufficientHistory).toBe(reference.insufficientHistory);
    expect(toDecisions(real.notifications)).toEqual([
      { type: 'individual', gameId: 1, individualKind: 'priority' }, // free
      { type: 'individual', gameId: 2, individualKind: 'new-atl' },  // genuine new ATL
      { type: 'digest', gameId: 3, individualKind: undefined },      // still-at-ATL, discounted
      // gameId 4 skipped: non-deal (discount 0%)
      // gameId 5 skipped: insufficient history
      // gameId 6 skipped: non-deal (discount 0%, not free, not new)
      // gameId 7 skipped: free but throttled (recent lastAutoAlertAt, not a new-ATL bypass)
    ]);
    expect(real.throttled).toBe(1);
    expect(real.insufficientHistory).toBe(1);
  });

  it('a free auto-candidate is throttled by a recent lastAutoAlertAt (not a new-ATL bypass)', () => {
    const candidates = [
      makeCandidate({ gameId: 40, currentPrice: 0, lastAutoAlertAt: '2026-06-03T02:00:00Z' }), // 10h ago, inside 24h throttle
    ];
    const real = evaluateAutoAlertCandidates(candidates, minSnapshots, now, alertThrottleHours, true, effectiveUserId);
    expect(real.notifications).toEqual([]);
    expect(real.throttled).toBe(1);
  });

  it('a genuine new-ATL auto-candidate bypasses the throttle despite a recent lastAutoAlertAt', () => {
    const candidates = [
      makeCandidate({
        gameId: 41, currentPrice: 3.99, historicalLowPrice: 3.99, prevHistoricalLowPrice: 4.99,
        lastAutoAlertAt: '2026-06-03T11:00:00Z', // 1h ago
        latestSnapshotAt: '2026-06-03T11:30:00Z', // recorded AFTER the last auto-alert — this snapshot is unnotified
      }),
    ];
    const real = evaluateAutoAlertCandidates(candidates, minSnapshots, now, alertThrottleHours, true, effectiveUserId);
    expect(toDecisions(real.notifications)).toEqual([{ type: 'individual', gameId: 41, individualKind: 'new-atl' }]);
    expect(real.throttled).toBe(0);
  });

  it('suppresses still-at-ATL digest entries when digestSend is false', () => {
    const candidates = [
      makeCandidate({ gameId: 50, currentPrice: 4.99, historicalLowPrice: 4.99, prevHistoricalLowPrice: 4.99, discountPercent: 50 }),
    ];
    const real = evaluateAutoAlertCandidates(candidates, minSnapshots, now, alertThrottleHours, false, effectiveUserId);
    expect(real.notifications).toEqual([]);
  });

  it('handles an empty candidate list (no notifications, zero counts)', () => {
    const real = evaluateAutoAlertCandidates([], minSnapshots, now, alertThrottleHours, true, effectiveUserId);
    expect(real).toEqual({ notifications: [], throttled: 0, insufficientHistory: 0, shortHistory: 0 });
  });

  it('onSent callbacks route to updateAutoAlertLastNotified (not updateAlertLastNotified) for the effective user', () => {
    const candidates = [makeCandidate({ gameId: 60, currentPrice: 0 })];
    const real = evaluateAutoAlertCandidates(candidates, minSnapshots, now, alertThrottleHours, true, effectiveUserId);
    real.notifications[0].onSent();
    expect(_mockUpdateAutoNotified).toHaveBeenCalledWith(60, effectiveUserId, 0);
  });
});

// ============================================================================
// Short-history check replaces an ATL the stored history cannot back.
// Repro case: "The Darkside Detective: A Fumble in the Dark",
// released Apr 15, 2021; Hoard's snapshots begin 2026-02-06 (1758 days later).
// ============================================================================
describe('short-history check (S6)', () => {
  const now = new Date('2026-09-11T12:00:00Z');
  const minSnapshots = 3;
  const alertThrottleHours = 24;
  const effectiveUserId = 'user-1';
  const REPRO = { releaseDate: 'Apr 15, 2021', earliestSnapshotDate: '2026-02-06', launchDay: '2021-04-15' };

  describe('evaluateAutoAlertCandidates', () => {
    const atLow = {
      gameId: 795420,
      title: 'The Darkside Detective: A Fumble in the Dark',
      currentPrice: 3.99,
      historicalLowPrice: 3.99,
      prevHistoricalLowPrice: 4.54, // provider low dropped → would be a "new ATL"
      discountPercent: 69,
      regularPrice: 12.99,
      snapshotCount: 10, // well past the min-snapshot gate; span, not count, is the problem
    };

    it('replaces the new-ATL alert with one short-history notice when history starts 2026-02-06 for an Apr 15, 2021 launch', () => {
      const real = evaluateAutoAlertCandidates(
        [makeCandidate({ ...atLow, ...REPRO })],
        minSnapshots, now, alertThrottleHours, true, effectiveUserId,
      );
      expect(real.notifications.filter((n) => n.type === 'individual' || n.type === 'digest')).toEqual([]);
      expect(real.shortHistory).toBe(1);
      expect(real.insufficientHistory).toBe(0);
      expect(real.notifications).toHaveLength(1);
      const [notice] = real.notifications;
      expect(notice.type).toBe('short-history');
      expect(notice.gameId).toBe(795420);
      expect(notice.shortHistoryGame).toMatchObject({
        gameId: 795420,
        title: 'The Darkside Detective: A Fumble in the Dark',
        currentPrice: 3.99,
        discountPercent: 69,
        historySince: '2026-02-06',
        launchLabel: 'Apr 15, 2021',
        shortfallDays: 1758,
      });
    });

    it('lets the same game through as a new ATL once its history reaches the launch day', () => {
      const real = evaluateAutoAlertCandidates(
        [makeCandidate({ ...atLow, releaseDate: REPRO.releaseDate, earliestSnapshotDate: REPRO.launchDay })],
        minSnapshots, now, alertThrottleHours, true, effectiveUserId,
      );
      expect(toDecisions(real.notifications)).toEqual([{ type: 'individual', gameId: 795420, individualKind: 'new-atl' }]);
      expect(real.shortHistory).toBe(0);
    });

    it('also keeps a short-history game out of the still-at-ATL digest', () => {
      const real = evaluateAutoAlertCandidates(
        [makeCandidate({ ...atLow, prevHistoricalLowPrice: 3.99, ...REPRO })],
        minSnapshots, now, alertThrottleHours, true, effectiveUserId,
      );
      expect(real.notifications.map((n) => n.type)).toEqual(['short-history']);
    });

    it('holds the notice for the daily digest run (none on a non-digest run) and still counts it', () => {
      const real = evaluateAutoAlertCandidates(
        [makeCandidate({ ...atLow, ...REPRO })],
        minSnapshots, now, alertThrottleHours, false, effectiveUserId,
      );
      expect(real.notifications).toEqual([]);
      expect(real.shortHistory).toBe(1);
    });

    it('a free game is still announced — price 0 is not an all-time-low claim', () => {
      const real = evaluateAutoAlertCandidates(
        [makeCandidate({ ...atLow, currentPrice: 0, ...REPRO })],
        minSnapshots, now, alertThrottleHours, true, effectiveUserId,
      );
      expect(toDecisions(real.notifications)).toEqual([{ type: 'individual', gameId: 795420, individualKind: 'priority' }]);
    });

    it('onSent for the notice consumes the auto-alert throttle slot like a digest entry', () => {
      const real = evaluateAutoAlertCandidates(
        [makeCandidate({ ...atLow, ...REPRO })],
        minSnapshots, now, alertThrottleHours, true, effectiveUserId,
      );
      real.notifications[0].onSent();
      expect(_mockUpdateAutoNotified).toHaveBeenCalledWith(795420, effectiveUserId);
    });
  });

  describe('evaluateExplicitAlerts', () => {
    const atLow = {
      id: 9, gameId: 795420, title: 'The Darkside Detective: A Fumble in the Dark',
      currentPrice: 3.99, historicalLowPrice: 3.99, prevHistoricalLowPrice: 4.54, isHistoricalLow: true,
      discountPercent: 69, regularPrice: 12.99, targetPrice: null, notifyOnThreshold: false, notifyOnAllTimeLow: true,
      snapshotCount: 10,
    };

    it('replaces the ATL alert with a short-history notice for the repro game', () => {
      const real = evaluateExplicitAlerts([makeAlert({ ...atLow, ...REPRO })], minSnapshots, now, alertThrottleHours, true);
      expect(real.notifications.map((n) => n.type)).toEqual(['short-history']);
      expect(real.shortHistory).toBe(1);
      expect(real.notifications[0].shortHistoryGame).toMatchObject({ historySince: '2026-02-06', launchLabel: 'Apr 15, 2021' });
      real.notifications[0].onSent();
      expect(mockUpdateNotified).toHaveBeenCalledWith(9);
    });

    it('fires the ATL alert as before once history reaches launch', () => {
      const real = evaluateExplicitAlerts(
        [makeAlert({ ...atLow, releaseDate: REPRO.releaseDate, earliestSnapshotDate: REPRO.launchDay })],
        minSnapshots, now, alertThrottleHours, true,
      );
      expect(toDecisions(real.notifications)).toEqual([{ type: 'individual', gameId: 795420, individualKind: 'new-atl' }]);
    });

    it('an explicit target-price hit still pings — the user set that price, it is not an ATL claim', () => {
      const real = evaluateExplicitAlerts(
        [makeAlert({ ...atLow, targetPrice: 5, notifyOnThreshold: true, ...REPRO })],
        minSnapshots, now, alertThrottleHours, true,
      );
      expect(toDecisions(real.notifications)).toEqual([{ type: 'individual', gameId: 795420, individualKind: 'priority' }]);
    });
  });
});

// ============================================================================
// New low or repeat: the shared price-recurrence classification, not the
// provider's historical-low drop, decides the immediate alert and the digest
// group. Every row below models a provider-low drop (4.99 -> 3.99), which the
// old comparison called a new all-time low.
// ============================================================================
describe('price recurrence decides new low vs repeat', () => {
  const now = new Date('2026-06-03T12:00:00Z');
  const minSnapshots = 3;
  const alertThrottleHours = 24;
  const effectiveUserId = 'user-1';
  const providerDrop = {
    currentPrice: 3.99, regularPrice: 19.99, discountPercent: 80,
    historicalLowPrice: 3.99, prevHistoricalLowPrice: 4.99,
  };
  const watching = { targetPrice: null, notifyOnThreshold: false, notifyOnAllTimeLow: true, isHistoricalLow: true };

  it('fires the immediate new-low alert for kind new (explicit and auto)', () => {
    const explicit = evaluateExplicitAlerts(
      [makeAlert({ gameId: 70, ...providerDrop, ...watching, priceRecurrence: rec('new', { previousLow: 4.99 }) })],
      minSnapshots, now, alertThrottleHours, true,
    );
    expect(toDecisions(explicit.notifications)).toEqual([{ type: 'individual', gameId: 70, individualKind: 'new-atl' }]);
    const auto = evaluateAutoAlertCandidates(
      [makeCandidate({ gameId: 71, ...providerDrop, priceRecurrence: rec('new', { previousLow: 4.99 }) })],
      minSnapshots, now, alertThrottleHours, true, effectiveUserId,
    );
    expect(toDecisions(auto.notifications)).toEqual([{ type: 'individual', gameId: 71, individualKind: 'new-atl' }]);
  });

  it.each([
    ['repeat', rec('repeat', { priorEpisodes: 2, lastSeen: '2025-11-20', previousLow: 3.99 }), 'repeat'],
    ['unknown', rec('unknown'), 'too-short'],
    ['first-recorded', rec('first-recorded'), 'too-short'],
    ['no classification', null, 'too-short'],
  ] as const)('a %s price never fires the immediate alert; it joins the daily digest', (_label, recurrence, group) => {
    const explicit = evaluateExplicitAlerts(
      [makeAlert({ gameId: 72, ...providerDrop, ...watching, priceRecurrence: recurrence })],
      minSnapshots, now, alertThrottleHours, true,
    );
    expect(explicit.notifications.map((n) => n.type)).toEqual(['digest']);
    expect(explicit.notifications[0].digestGame?.group).toBe(group);
    const auto = evaluateAutoAlertCandidates(
      [makeCandidate({ gameId: 73, ...providerDrop, priceRecurrence: recurrence })],
      minSnapshots, now, alertThrottleHours, true, effectiveUserId,
    );
    expect(auto.notifications.map((n) => n.type)).toEqual(['digest']);
    expect(auto.notifications[0].digestGame?.group).toBe(group);
  });

  it('on a non-digest run a repeat produces nothing at all', () => {
    const real = evaluateExplicitAlerts(
      [makeAlert({ gameId: 74, ...providerDrop, ...watching, priceRecurrence: rec('repeat', { priorEpisodes: 1 }) })],
      minSnapshots, now, alertThrottleHours, false,
    );
    expect(real.notifications).toEqual([]);
  });

  describe('checkPriceAlerts', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(now);
      mockCreateSyncLog.mockReturnValue(42);
      mockGetFirstUserId.mockReturnValue('user-1');
      mockGetConfig.mockReturnValue({ alertThrottleHours: 24, atlDigestHour: 12 } as ReturnType<typeof getEffectiveConfig>);
      mockGetAlerts.mockReturnValue([]);
      mockGetAutoAlertCandidates.mockReturnValue([]);
      mockGetSetting.mockReturnValue(null);
      mockGetNotificationPreferences.mockReturnValue(DEFAULT_PREFERENCES);
      mockCreateNotification.mockReset();
      mockCreateNotification.mockReturnValue(null);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('classifies with getPriceRecurrence for the run\'s date', async () => {
      mockGetAlerts.mockReturnValue([makeAlert({ gameId: 80, ...providerDrop, ...watching })]);
      mockGetPriceRecurrence.mockReturnValue(new Map([[80, rec('new', { previousLow: 4.99 })]]));
      mockGetDiscordClient.mockReturnValue(makeMockDiscord());

      await checkPriceAlerts();

      expect(mockGetPriceRecurrence).toHaveBeenCalledWith([80], '2026-06-03');
    });

    it('the new-low alert carries "New low" and the previous low on both channels', async () => {
      mockGetAlerts.mockReturnValue([makeAlert({ gameId: 81, title: 'Fresh Low', ...providerDrop, ...watching })]);
      mockGetPriceRecurrence.mockReturnValue(new Map([[81, rec('new', { previousLow: 4.99 })]]));
      const mockDiscord = makeMockDiscord();
      mockGetDiscordClient.mockReturnValue(mockDiscord);

      await checkPriceAlerts();

      expect(mockDiscord.sendPriceAlert).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Fresh Low', recurrence: expect.objectContaining({ kind: 'new', previousLow: 4.99 }) }),
      );
      const inApp = mockCreateNotification.mock.calls.filter((c) => c[1] === 'deal-alert').map((c) => c[2]);
      expect(inApp).toHaveLength(1);
      expect(inApp[0].body).toBe('New low · was $4.99 — $3.99 on Steam (-80%)');
      expect(mockDiscord.sendAtlDigest).not.toHaveBeenCalled();
    });

    it('a repeat never fires the immediate alert even though the provider low dropped', async () => {
      mockGetAlerts.mockReturnValue([makeAlert({ gameId: 82, title: 'Again', ...providerDrop, ...watching })]);
      mockGetPriceRecurrence.mockReturnValue(
        new Map([[82, rec('repeat', { priorEpisodes: 2, lastSeen: '2025-11-20', previousLow: 3.99 })]]),
      );
      const mockDiscord = makeMockDiscord();
      mockGetDiscordClient.mockReturnValue(mockDiscord);

      await checkPriceAlerts();

      expect(mockDiscord.sendPriceAlert).not.toHaveBeenCalled();
      expect(mockDiscord.sendAtlDigest).toHaveBeenCalledWith(
        [expect.objectContaining({ title: 'Again', group: 'repeat', detail: '3rd time near this price, last in Nov 2025' })],
        'daily',
      );
      const titles = mockCreateNotification.mock.calls.map((c) => c[2].title);
      expect(titles).toEqual(["Today's low prices (1 game)"]);
    });

    it('the daily digest is headed with the count and runs new lows, repeats, then too-short history', async () => {
      mockGetAlerts.mockReturnValue([
        // Listed in reverse of the digest order on purpose.
        makeAlert({ id: 1, gameId: 91, title: 'Short', ...providerDrop, ...watching }),
        makeAlert({ id: 2, gameId: 92, title: 'Repeat', ...providerDrop, ...watching }),
        // A new low already announced at this price stays out of the immediate path.
        makeAlert({ id: 3, gameId: 93, title: 'Still New', ...providerDrop, ...watching, notifiedLowPrice: 3.99 }),
      ]);
      mockGetPriceRecurrence.mockReturnValue(new Map([
        [91, rec('unknown', { trackingSince: '2026-02-06' })],
        [92, rec('repeat', { priorEpisodes: 1, lastSeen: '2025-11-20', previousLow: 3.99 })],
        [93, rec('new', { previousLow: 4.99 })],
      ]));
      const mockDiscord = makeMockDiscord();
      mockGetDiscordClient.mockReturnValue(mockDiscord);

      await checkPriceAlerts();

      expect(mockDiscord.sendPriceAlert).not.toHaveBeenCalled();
      expect(mockDiscord.sendAtlDigest).toHaveBeenCalledTimes(1);
      const [games, kind] = vi.mocked(mockDiscord.sendAtlDigest).mock.calls[0];
      expect(kind).toBe('daily');
      expect(games.map((g) => [g.title, g.group, g.detail])).toEqual([
        ['Still New', 'new', 'New low · was $4.99'],
        ['Repeat', 'repeat', '2nd time near this price, last in Nov 2025'],
        ['Short', 'too-short', 'tracking since Feb 2026'],
      ]);
      const [inApp] = mockCreateNotification.mock.calls.map((c) => c[2]);
      expect(inApp.title).toBe("Today's low prices (3 games)");
      const inAppGames = (inApp.metadata as { games: Array<{ title: string; group: string }> }).games;
      expect(inAppGames.map((g) => g.group)).toEqual(['new', 'repeat', 'too-short']);
    });

    it('a game whose history is short of launch joins the same digest, last', async () => {
      mockGetAutoAlertCandidates.mockReturnValue([
        makeCandidate({
          gameId: 95, title: 'Short Span', ...providerDrop,
          releaseDate: 'Apr 15, 2021', earliestSnapshotDate: '2026-02-06',
        }),
        makeCandidate({ gameId: 96, title: 'Repeat', ...providerDrop }),
      ]);
      mockGetPriceRecurrence.mockReturnValue(new Map([
        [95, rec('unknown', { trackingSince: '2026-02-06' })],
        [96, rec('repeat', { priorEpisodes: 3, lastSeen: '2024-12-01', previousLow: 3.99 })],
      ]));
      const mockDiscord = makeMockDiscord();
      mockGetDiscordClient.mockReturnValue(mockDiscord);

      await checkPriceAlerts();

      expect(mockDiscord.sendAtlDigest).toHaveBeenCalledTimes(1);
      const [games] = vi.mocked(mockDiscord.sendAtlDigest).mock.calls[0];
      expect(games.map((g) => [g.title, g.group, g.detail])).toEqual([
        ['Repeat', 'repeat', '4th time near this price, last in Dec 2024'],
        ['Short Span', 'too-short', 'tracking since Feb 2026'],
      ]);
      expect(mockCreateNotification).toHaveBeenCalledTimes(1);
      expect(mockSetSetting).toHaveBeenCalledWith('last_atl_digest_date', '2026-06-03', expect.any(String));
    });
  });
});
