/**
 * Sync Health Evaluation
 *
 * Monitors sync success rates and sends alerts when they drop
 * below expected thresholds. Also provides a weekly health summary.
 */

import type { SyncStats } from './types';
import { getRecentSyncStats, getSyncRunsBefore, getSyncLogsSince, getSetting, setSetting, getSteamPlaytimeUserIds } from '../db/queries';
import { getDiscordClient } from '../discord/client';
import { emitNotification } from '../notifications/dispatch';

import { getSteamPlaytimeHealth } from './steam-playtime-health';
export const SUCCESS_RATE_THRESHOLDS: Record<string, number> = {
  reviews: 0.50,                     // Two API calls/game, some rate-limiting normal
  itad_prices: 0.50,                 // Batch API, partial failures rare
  'price-history-backfill': 0.50,    // Most failures = transient ITAD blips; <50% means systemic
  metadata_refresh: 0.50,            // Two Steam calls/game; same regime as reviews
  steam_playtime: 0.30,              // Sample-based; niche/unreleased games miss the 20-review bar
};

// price-history-backfill is a retry-backoff stream: once the queue drains to bad
// itadGameIds, small batches always look 0% — not a real health signal. Require
// enough attempts before alerting.
export const MIN_ATTEMPTS_FOR_ALERT: Record<string, number> = {
  'price-history-backfill': 10,
};

// One failed IsThereAnyDeal lookup is no outage. A run of these sources with fewer
// attempts alerts only when it and the run before it got no answer.
const MIN_ATTEMPTS_FOR_ONE_RUN: Record<string, number> = {
  itad_prices: 3,
  'price-history-backfill': 3,
};

// How many earlier runs are read to find the run before: 25 days of the price check
// (every 12 hours by default), 50 nights of the history job.
export const LOOK_BACK_RUNS = 50;

// Sources where a skipped item is an expected outcome, not a failure: a wishlist
// game with too few reviews has no playtime sample to take, and that says
// nothing about whether Steam is reachable. Only failed items count against
// these sources' rate.
const SKIPPED_IS_NOT_A_FAILURE = new Set(['steam_playtime']);

// A source that stays broken fails its threshold on every run (daily for most),
// which would repeat the same alert every day. One alert per source per window
// is enough: the weekly summary keeps showing the standing state.
export const ALERT_COOLDOWN_MS = 6 * 24 * 60 * 60 * 1000;
const alertStampKey = (source: string) => `sync_health_alerted_at:${source}`;

function inAlertCooldown(source: string, now: number): boolean {
  try {
    const stamp = getSetting(alertStampKey(source));
    const last = stamp ? Date.parse(stamp) : NaN;
    return Number.isFinite(last) && now - last < ALERT_COOLDOWN_MS;
  } catch {
    return false;
  }
}

// Summary-only sources that borrow another source's threshold.
const SUMMARY_THRESHOLD_ALIASES: Record<string, number> = {
  itad_history: SUCCESS_RATE_THRESHOLDS['price-history-backfill'],
};

/** Share of attempted items that went as expected, for threshold checks. */
export function syncSuccessRate(source: string, stats: Pick<SyncStats, 'attempted' | 'succeeded' | 'skipped'>): number {
  if (stats.attempted === 0) return 1;
  const ok = SKIPPED_IS_NOT_A_FAILURE.has(source) ? stats.succeeded + stats.skipped : stats.succeeded;
  return ok / stats.attempted;
}

/** Whether the counts of a run show that the source answered at least once. */
function sourceAnswered(attempted: number, processed: number, failed: number): boolean {
  return processed > 0 || attempted > failed;
}

/**
 * Whether the last earlier run that says anything about the source failed. A completed run
 * without attempts says nothing, nor does one still under way, which has no counts yet. A
 * run in which the source answered ends a row of failures, whatever its status.
 */
function runBeforeFailed(source: string, syncLogId: number): boolean {
  for (const run of getSyncRunsBefore(source, syncLogId, LOOK_BACK_RUNS)) {
    const attempted = run.itemsAttempted ?? 0;
    if (sourceAnswered(attempted, run.itemsProcessed ?? 0, run.itemsFailed ?? 0)) return false;
    if (attempted > 0 || run.status === 'error') return true;
  }
  return false;
}

/**
 * Evaluate sync health after a completed run.
 * If success rate is below threshold, send an amber Discord ops alert.
 * `syncLogId` is the run's own row; the runs before it are found relative to it.
 */
export async function evaluateSyncHealth(source: string, stats: SyncStats, syncLogId?: number): Promise<void> {
  const threshold = SUCCESS_RATE_THRESHOLDS[source];
  if (threshold === undefined || stats.attempted === 0) return;

  // The floor keeps a drained queue's unmatched tail (skipped items) quiet.
  // Failed items are a real signal at any batch size, e.g. a run that stops
  // early because the provider is down.
  const minAttempts = MIN_ATTEMPTS_FOR_ALERT[source] ?? 0;
  if (stats.attempted < minAttempts && stats.failed === 0) return;

  const rate = syncSuccessRate(source, stats);
  if (rate >= threshold) return;
  const okCount = Math.round(rate * stats.attempted);

  const minForOneRun = MIN_ATTEMPTS_FOR_ONE_RUN[source] ?? 0;
  if (stats.attempted < minForOneRun) {
    let noAlertBecause: string | null = null;
    try {
      if (sourceAnswered(stats.attempted, stats.succeeded, stats.failed)) noAlertBecause = 'the source answered';
      else if (syncLogId === undefined) throw new Error('No sync_log id');
      else if (!runBeforeFailed(source, syncLogId)) noAlertBecause = 'no failed run before it';
    } catch {
      noAlertBecause = 'the runs before it could not be read';
    }
    if (noAlertBecause) {
      console.log(
        `[SyncHealth] ${source}: ${okCount}/${stats.attempted} succeeded, no alert: fewer than ${minForOneRun} attempts and ${noAlertBecause}`,
      );
      return;
    }
  }

  const now = Date.now();
  if (inAlertCooldown(source, now)) return;

  // Fetch recent runs for context
  const recentRuns = getRecentSyncStats(source, 5);
  const recentSummary = recentRuns
    .filter(r => (r.status === 'success' || r.status === 'partial') && r.itemsAttempted && r.itemsAttempted > 0)
    .map(r => `${r.itemsProcessed}/${r.itemsAttempted}`)
    .join(', ');

  const discord = getDiscordClient();
  // Unified dispatch: Discord ops embed + in-app mirror, gated by the user's
  // `system` category routing. The recipient resolves to the primary user
  // inside the dispatcher (Hoard is single-user in practice).
  const delivery = await emitNotification({
    category: 'system',
    inApp: {
      title: `${source} sync below threshold`,
      body: `${okCount}/${stats.attempted} succeeded (${Math.round(rate * 100)}%, threshold ${Math.round(threshold * 100)}%).`,
      link: '/settings/system',
      metadata: { source, rate, attempted: stats.attempted, failed: stats.failed },
    },
    discord: () =>
      discord.sendOperationalAlert({
        title: `Low Success Rate: ${source}`,
        description: `${okCount}/${stats.attempted} succeeded (${Math.round(rate * 100)}%) — threshold is ${Math.round(threshold * 100)}%`,
        color: 0xf59e0b, // Amber
        fields: [
          { name: 'Failed', value: String(stats.failed), inline: true },
          { name: 'Skipped', value: String(stats.skipped), inline: true },
          ...(recentSummary ? [{ name: 'Recent Runs', value: recentSummary, inline: false }] : []),
        ],
      }),
  });

  // Start the cooldown only once a channel actually delivered, so a failed
  // send is retried on the next run instead of silenced for the whole window.
  if (delivery?.inAppDelivered || delivery?.discordDelivered) {
    try {
      setSetting(alertStampKey(source), new Date(now).toISOString());
    } catch {
      // A failed stamp must not turn a delivered alert into an error.
    }
  }
}

/**
 * Build and send a weekly health summary covering all sync sources.
 */
export async function sendWeeklyHealthSummary(): Promise<void> {
  const weekAgo = new Date();
  weekAgo.setDate(weekAgo.getDate() - 7);
  const sinceDate = weekAgo.toISOString();

  const sources = ['steam_library', 'steam_wishlist', 'reviews', 'steam_playtime', 'itad_prices', 'price-history-backfill', 'itad_history', 'metadata_refresh', 'alert_check', 'release_check', 'backup'];
  // Sources that must run at least once per week — "No runs" is unhealthy
  const requiredSources = new Set(['steam_library', 'steam_wishlist', 'itad_prices', 'price-history-backfill', 'backup']);
  const fields: Array<{ name: string; value: string; inline: boolean }> = [];
  let allHealthy = true;

  for (const source of sources) {
    const logs = getSyncLogsSince(source, sinceDate);
    if (source === 'steam_playtime') {
      const userId = getSteamPlaytimeUserIds()[0];
      const coverage = userId ? getSteamPlaytimeHealth(userId) : null;
      if (coverage?.warning) allHealthy = false;
      const totalAttempted = logs.reduce((sum, log) => sum + (log.itemsAttempted ?? 0), 0);
      const totalSamples = logs.reduce((sum, log) => sum + (log.itemsProcessed ?? 0), 0);
      const totalFailed = logs.reduce((sum, log) => sum + (log.itemsFailed ?? 0), 0);
      if (logs.some(log => log.status === 'error') ||
          (totalAttempted > 0 && (totalAttempted - totalFailed) / totalAttempted < SUCCESS_RATE_THRESHOLDS.steam_playtime)) allHealthy = false;
      fields.push({
        name: source,
        value: [
          `Sampling: ${coverage?.state ?? 'unknown'}; ${totalSamples} usable samples / ${totalAttempted} attempts; ${totalFailed} fetch failures`,
          ...(coverage ? [
            ...coverage.collections.map(collection => `${collection.collection}: ${collection.covered}/${collection.eligible} covered, ${collection.pending} pending, ${collection.smallSamples} small, ${collection.fetchFailures} fetch failures`),
            `Last real sample: ${coverage.lastSampleAt ?? 'unknown'}`,
            ...(coverage.warning ? [coverage.warning.message, coverage.warning.nextStep] : []),
          ] : []),
        ].join(' | '),
        inline: false,
      });
      continue;
    }
    if (logs.length === 0) {
      if (requiredSources.has(source)) {
        allHealthy = false;
        fields.push({ name: source, value: 'No runs (expected weekly)', inline: true });
      } else {
        fields.push({ name: source, value: 'No runs', inline: true });
      }
      continue;
    }

    const successRuns = logs.filter(l => l.status === 'success');
    const partialRuns = logs.filter(l => l.status === 'partial');
    const errorRuns = logs.filter(l => l.status === 'error');
    const totalProcessed = logs.reduce((sum, l) => sum + (l.itemsProcessed ?? 0), 0);
    const totalAttempted = logs.reduce((sum, l) => sum + (l.itemsAttempted ?? 0), 0);
    const totalFailed = logs.reduce((sum, l) => sum + (l.itemsFailed ?? 0), 0);
    // itad_history logs one row per game, and a row's item counts are events and
    // inserts, not attempts, so its rate is the share of runs that succeeded.
    const perRunSource = source === 'itad_history';
    const avgRate = perRunSource
      ? successRuns.length / logs.length
      : totalAttempted > 0
        ? (SKIPPED_IS_NOT_A_FAILURE.has(source) ? totalAttempted - totalFailed : totalProcessed) / totalAttempted
        : 1;

    // Judge a thresholded source by its rate, so the handful of permanently
    // failing items (delisted apps) that make a run "partial" every week do not
    // colour the summary. Sources without a threshold keep the strict reading.
    const threshold = SUCCESS_RATE_THRESHOLDS[source] ?? SUMMARY_THRESHOLD_ALIASES[source];
    if (threshold !== undefined && avgRate < threshold) {
      allHealthy = false;
    }
    if (!perRunSource && errorRuns.length > 0) {
      allHealthy = false;
    }
    if (threshold === undefined && partialRuns.length > 0) {
      allHealthy = false;
    }

    const lastRun = logs[0];
    const parts: string[] = [];
    if (partialRuns.length > 0) {
      parts.push(`${successRuns.length}/${logs.length} runs OK, ${partialRuns.length} partial`);
    } else {
      parts.push(`${successRuns.length}/${logs.length} runs OK`);
    }
    if (totalAttempted > 0) {
      parts.push(`${totalProcessed}/${totalAttempted} items (${Math.round(avgRate * 100)}%)`);
    }
    if (totalFailed > 0) {
      parts.push(`${totalFailed} failed`);
    }
    if (lastRun?.completedAt) {
      const ago = Math.round((Date.now() - new Date(lastRun.completedAt).getTime()) / (1000 * 60 * 60));
      parts.push(`last: ${ago}h ago`);
    }

    fields.push({ name: source, value: parts.join(' | '), inline: false });
  }

  const discord = getDiscordClient();
  await discord.sendOperationalAlert({
    title: 'Weekly Sync Health Summary',
    description: allHealthy
      ? 'All sync sources operating normally.'
      : 'Some sync sources are below expected thresholds.',
    color: allHealthy ? 0x22c55e : 0xf59e0b, // Green or amber
    fields,
  });
}
