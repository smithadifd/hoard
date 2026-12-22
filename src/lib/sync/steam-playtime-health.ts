import {
  getSteamPlaytimeCoverageRows, getSteamPlaytimeUserIds, getSetting, setSetting,
} from '../db/queries';
import { steamPlaytimeDueReason } from '../freshness';
import { STEAM_PLAYTIME_MIN_SAMPLE } from '../playtimeSource';
import { getTaskStatus } from '../scheduler';
import { getDiscordClient } from '../discord/client';
import { emitNotification } from '../notifications/dispatch';
import { ALERT_COOLDOWN_MS } from './health';
import type { SyncStats } from './types';
import {
  hasRecordedSteamRead, PLAYTIME_SCHEDULE_KEY, PLAYTIME_SCHEDULE_GRACE_MS, readPlaytimeObservation,
  readPlaytimeSchedule, type PlaytimeCollectionCoverage, type SteamPlaytimeHealth,
} from './steam-playtime-state';

/** Persist the expected cron occurrence, so restarts cannot move a missed deadline. */
export function initializeSteamPlaytimeSchedule(): void {
  if (readPlaytimeSchedule(getSetting(PLAYTIME_SCHEDULE_KEY))) return;
  const expectedAt = getTaskStatus().find(task => task.name === 'steam-playtime')?.nextRun?.toISOString();
  if (expectedAt) setSetting(PLAYTIME_SCHEDULE_KEY, JSON.stringify({ expectedAt, missedAt: null }));
}

/** Called only by the scheduled path, never by a page read or a manual refresh. */
export function recordSteamPlaytimeScheduledRun(stats: SyncStats): void {
  initializeSteamPlaytimeSchedule();
  const schedule = readPlaytimeSchedule(getSetting(PLAYTIME_SCHEDULE_KEY));
  const next = getTaskStatus().find(task => task.name === 'steam-playtime')?.nextRun?.toISOString();
  if (!schedule || !next) return;
  const now = Date.now();
  const missedAt = schedule.missedAt ?? (now > Date.parse(schedule.expectedAt) + PLAYTIME_SCHEDULE_GRACE_MS
    ? schedule.expectedAt : null);
  setSetting(PLAYTIME_SCHEDULE_KEY, JSON.stringify({
    expectedAt: stats.attempted > 0 ? next : schedule.expectedAt,
    missedAt,
  }));
}

export function getSteamPlaytimeHealth(userId: string, now: Date = new Date()): SteamPlaytimeHealth {
  const collections: PlaytimeCollectionCoverage[] = ['Wishlist', 'Library', 'Backlog', 'Watchlist'].map(collection => ({
    collection: collection as PlaytimeCollectionCoverage['collection'],
    eligible: 0, covered: 0, pending: 0, smallSamples: 0, fetchFailures: 0, due: 0, zeroYield: 0, lastSampleAt: null,
  }));
  const schedule = readPlaytimeSchedule(getSetting(PLAYTIME_SCHEDULE_KEY));
  let recovering = false;
  let affected = 0;
  const missed = schedule !== null && (schedule.missedAt !== null || now.getTime() > Date.parse(schedule.expectedAt) + PLAYTIME_SCHEDULE_GRACE_MS);
  for (const game of getSteamPlaytimeCoverageRows(userId)) {
    if (game.isReleased === false) continue;
    const observation = readPlaytimeObservation(game.observation);
    const covered = game.steamPlaytimeMedian !== null && game.steamPlaytimeMedian > 0 &&
      (game.steamPlaytimeSampleSize ?? 0) >= STEAM_PLAYTIME_MIN_SAMPLE;
    const sampledAt = observation?.sampledAt ?? (covered && !game.steamPlaytimeMissCount ? game.steamPlaytimeUpdatedAt : null);
    const due = steamPlaytimeDueReason(game, hasRecordedSteamRead(observation), now) !== null;
    const failure = observation?.failurePending ?? false;
    const zeroYield = covered && (game.steamPlaytimeMissCount ?? 0) >= 2;
    const small = observation?.outcome === 'small' || (game.steamPlaytimeMissCount ?? 0) > 0;
    const membership = [
      game.isWishlisted && !game.wishlistRemovedAt,
      game.isOwned,
      game.isBacklog,
      game.isWatchlisted,
    ];
    collections.forEach((collection, index) => {
      if (!membership[index]) return;
      collection.eligible++;
      if (covered) collection.covered++;
      else collection.pending++;
      if (small) collection.smallSamples++;
      if (failure) collection.fetchFailures++;
      if (due) collection.due++;
      if (zeroYield) collection.zeroYield++;
      if (sampledAt && (!collection.lastSampleAt || sampledAt > collection.lastSampleAt)) collection.lastSampleAt = sampledAt;
    });
    if (membership[0]) {
      const missedSample = missed && (due || (schedule?.missedAt && observation &&
        observation.outcome !== 'sample' && observation.attemptedAt >= schedule.missedAt));
      if (failure || zeroYield || missedSample) affected++;
      if (observation?.outcome === 'sample' && sampledAt && now.getTime() - Date.parse(sampledAt) < 24 * 60 * 60 * 1000) recovering = true;
    }
  }
  const wishlist = collections[0];
  const lastSampleAt = collections.reduce<string | null>((latest, collection) =>
    collection.lastSampleAt && (!latest || collection.lastSampleAt > latest) ? collection.lastSampleAt : latest, null);
  const warning = affected > 0 ? {
    affected,
    message: `${affected} wishlist game${affected === 1 ? '' : 's'} need a usable Steam playtime sample.`,
    nextStep: 'Check Steam Playtime in Settings → System, then use Refresh from Steam on an affected game. Cached hours are kept.',
  } : null;
  const state: SteamPlaytimeHealth['state'] = warning
    ? recovering ? 'recovering' : wishlist.fetchFailures > 0 ? 'failure' : 'stale'
    : wishlist.eligible === 0 ? 'no_eligible_work'
    : wishlist.smallSamples > 0 && wishlist.covered === 0 ? 'insufficient_reviews'
    : wishlist.due === 0 ? 'no_eligible_work'
    : wishlist.lastSampleAt ? 'active' : 'unknown';
  return { state, collections, lastSampleAt, warning };
}

const warningDeliveries = new Map<string, Promise<void>>();

/** Serialize the cooldown check, delivery and delivery-dependent stamp per recipient. */
async function deliverPlaytimeWarning(userId: string, warning: NonNullable<SteamPlaytimeHealth['warning']>): Promise<void> {
  const previous = warningDeliveries.get(userId) ?? Promise.resolve();
  const deliver = async () => {
    const key = `sync_health_alerted_at:steam_playtime_coverage:${userId}`;
    const stamp = getSetting(key);
    if (stamp && Date.now() - Date.parse(stamp) < ALERT_COOLDOWN_MS) return;
    const discord = getDiscordClient();
    const delivery = await emitNotification({
      category: 'system', userId,
      inApp: {
        title: 'Steam playtime sampling needs attention',
        body: `${warning.message} ${warning.nextStep}`,
        link: '/settings/system',
      },
      discord: () => discord.sendOperationalAlert({
        title: 'Steam playtime sampling needs attention',
        description: `${warning.message} ${warning.nextStep}`,
        color: 0xf59e0b,
      }),
    });
    if (delivery.inAppDelivered || delivery.discordDelivered) setSetting(key, new Date().toISOString());
  };
  const pending = previous.then(deliver, deliver);
  warningDeliveries.set(userId, pending);
  try {
    await pending;
  } finally {
    if (warningDeliveries.get(userId) === pending) warningDeliveries.delete(userId);
  }
}

/** Independent of sampling: a stopped sampler cannot suppress its own warning. */
export async function checkSteamPlaytimeHealth(): Promise<void> {
  if (process.env.DEMO_MODE === 'true') return;
  initializeSteamPlaytimeSchedule();
  let hasScheduledWork = false;
  let hasWarning = false;
  for (const userId of getSteamPlaytimeUserIds()) {
    const health = getSteamPlaytimeHealth(userId);
    const wishlist = health.collections[0];
    hasScheduledWork ||= wishlist.due > 0;
    hasWarning ||= health.warning !== null;
    if (!health.warning) continue;
    const schedule = readPlaytimeSchedule(getSetting(PLAYTIME_SCHEDULE_KEY));
    if (schedule && !schedule.missedAt && Date.now() > Date.parse(schedule.expectedAt) + PLAYTIME_SCHEDULE_GRACE_MS && wishlist.due > 0) {
      setSetting(PLAYTIME_SCHEDULE_KEY, JSON.stringify({ ...schedule, missedAt: schedule.expectedAt }));
    }
    await deliverPlaytimeWarning(userId, health.warning);
  }
  if (!hasScheduledWork && !hasWarning) {
    const expectedAt = getTaskStatus().find(task => task.name === 'steam-playtime')?.nextRun?.toISOString();
    if (expectedAt) setSetting(PLAYTIME_SCHEDULE_KEY, JSON.stringify({ expectedAt, missedAt: null }));
  }
}
