/**
 * Price Alert Checker
 *
 * Evaluates active price alerts against latest price snapshots.
 * Sends Discord notifications when alert conditions are met.
 * Designed to run after price sync completes.
 *
 * Notification tiers:
 * - Individual alerts: free games, threshold hits, and new lows. Only the shared
 *   price-recurrence classification (getPriceRecurrence for the run's date) may
 *   call a price a new low.
 * - Daily digest, "Today's low prices (N games)": games at their low, grouped as
 *   new lows, repeats, then history too short to judge (reduces noise)
 */

import { getEffectiveConfig } from '../config';
import { getDiscordClient } from '../discord/client';
import { AUTO_ALERT_MIN_DEAL_SCORE, purchaseBasisLabel, resolvePurchaseBasis } from '../scoring/engine';
import { assessHistoryReach, isHistoryShort } from './history-reach';
import { milestones } from '../onboarding/milestones';
import { emitNotification, type DispatchResult } from '../notifications/dispatch';
import type { NotificationPayload } from '../notifications/types';
import type { PriceRecurrence } from '../scoring/priceRecurrence';
import {
  formatRecurrenceLine,
  lowDigestDetail,
  lowDigestGroup,
  lowDigestHeading,
  orderLowDigest,
  recurrenceLineText,
  type LowDigestGroup,
} from '../scoring/recurrenceText';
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
  getPriceRecurrence,
  isStoredLink,
  writeWhileLinked,
} from '../db/queries';
import type { ActiveAlertRow, AutoAlertCandidate } from '../db/queries';
import type { SyncResult, ProgressCallback } from './types';

/**
 * An alert row with its price-recurrence classification for the run's date.
 * Null or absent means no classification: never a new low.
 */
export type WithRecurrence<T> = T & { priceRecurrence?: PriceRecurrence | null };

/**
 * Parse a timestamp that may be either ISO-8601 (`...Z`, from `toISOString()`) or
 * SQLite's `datetime('now')` form (`YYYY-MM-DD HH:MM:SS`, UTC, no zone). Returns ms,
 * or NaN if unparseable. The container runs in UTC, but normalizing explicitly keeps
 * the comparison correct in dev/test environments on other timezones.
 */
function parseTimestampMs(ts: string | null | undefined): number {
  if (!ts) return NaN;
  const iso = ts.includes('T') ? ts : `${ts.replace(' ', 'T')}Z`;
  return new Date(iso).getTime();
}

/**
 * True if we've already notified for the current (latest) snapshot — i.e. the last
 * notification happened at or after that snapshot was recorded. Snapshots are deduped
 * to one row per (game, store, day), so a second same-day price-check run re-evaluates
 * the *same* latest snapshot. Without this guard, a genuine-new-ATL run earlier in the
 * day re-fires on the next run because the classification still reads that price as new.
 * This lets the new-low throttle bypass fire once per snapshot, not once per run.
 */
export function alreadyNotifiedForSnapshot(
  lastNotifiedAt: string | null | undefined,
  latestSnapshotAt: string | null | undefined,
): boolean {
  const notified = parseTimestampMs(lastNotifiedAt);
  const snapshot = parseTimestampMs(latestSnapshotAt);
  if (Number.isNaN(notified) || Number.isNaN(snapshot)) return false;
  return notified >= snapshot;
}

/**
 * Already notified for this observed low, not for the whole day.
 *
 * A current price strictly below the low last announced is a new observation,
 * even on the same date. The same price, or a higher one, must not re-fire.
 * With no recorded notified price, fall back to snapshot-identity dedup so a
 * repeated identical snapshot still fires once.
 */
export function alreadyNotifiedForObservedLow(
  lastNotifiedAt: string | null | undefined,
  latestSnapshotAt: string | null | undefined,
  currentPrice: number | null | undefined,
  notifiedPrice: number | null | undefined,
): boolean {
  if (notifiedPrice != null && currentPrice != null && currentPrice < notifiedPrice) {
    return false;
  }
  if (notifiedPrice != null && currentPrice != null && currentPrice > notifiedPrice) {
    return true;
  }
  if (notifiedPrice != null && currentPrice != null && currentPrice === notifiedPrice) {
    return true;
  }
  return alreadyNotifiedForSnapshot(lastNotifiedAt, latestSnapshotAt);
}

const LAST_DIGEST_DATE_KEY = 'last_atl_digest_date';

/** Local YYYY-MM-DD for the server timezone — the dedup key for the once-daily digest. */
export function localDateKey(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Local YYYY-MM-DD for the calendar day before `now` (server timezone). */
export function previousLocalDateKey(now: Date): string {
  const prev = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  return localDateKey(prev);
}

/**
 * The digest occurrence this run belongs to.
 * On or after `digestHour`, today's local date; before it, yesterday's.
 * A digest hour later than the last price-check run is covered by the next run
 * instead of being skipped.
 */
export function digestOccurrenceKey(
  currentHour: number,
  digestHour: number,
  currentDateKey: string,
  previousDateKey: string,
): string {
  return currentHour >= digestHour ? currentDateKey : previousDateKey;
}

/**
 * Decide whether this run should send the once-daily "still at ATL" digest.
 *
 * Price checks run twice a day, so a digest hour later than the last run's local
 * hour is never seen as `currentHour >= digestHour`. The occurrence key is today's
 * local date when `currentHour >= digestHour`, otherwise yesterday's. Send only
 * when that key is strictly newer than the recorded `lastDigestDate` (ISO date
 * keys compare as strings). A later digest hour must not replay an older
 * occurrence or move the stored date backwards. A missing record still sends.
 * The caller stores the occurrence key (not always today's) after a send, so the
 * next run does not repeat it and a later hour is not skipped. Pure — the caller
 * supplies the hour and both date keys.
 */
export function shouldSendDigest(
  currentHour: number,
  currentDateKey: string,
  digestHour: number,
  lastDigestDate: string | null | undefined,
  previousDateKey: string,
): boolean {
  const occurrence = digestOccurrenceKey(currentHour, digestHour, currentDateKey, previousDateKey);
  if (lastDigestDate == null || lastDigestDate === '') return true;
  return occurrence > lastDigestDate;
}

export interface DigestGame {
  gameId: number;
  title: string;
  currentPrice: number;
  regularPrice: number;
  discountPercent: number;
  store: string;
  storeUrl: string;
  /** Daily digest group: new lows, repeats, then history too short to judge. */
  group?: LowDigestGroup;
  /** The line after the price ("New low · was $X.XX", "2nd time near this price, last in Nov 2025", ...). */
  detail?: string;
}

/**
 * A game at the provider's low whose stored history is too short of its launch to
 * back the claim. Surfaced as a short-history notice instead of an ATL alert.
 */
export interface ShortHistoryGame extends DigestGame {
  /** Earliest stored snapshot day (YYYY-MM-DD). */
  historySince: string;
  /** Launch as Steam reports it (free-text), for the notice. */
  launchLabel: string;
  shortfallDays: number;
}

export interface PendingNotification {
  type: 'individual' | 'digest' | 'short-history';
  // Internal games.id, so the in-app notification can deep-link to the detail page.
  gameId: number;
  // The link (IsThereAnyDeal id) the prices were read with. Null or absent: the game had
  // none, and a first link does not turn stored prices into those of an earlier one.
  itadGameId?: string | null;
  // For individual alerts
  alertPayload?: Parameters<ReturnType<typeof getDiscordClient>['sendPriceAlert']>[0];
  // Why an individual alert routed individually. New-ATL alerts are the burst-prone ones a
  // sale floods; free games and explicit threshold hits are rare, high-signal, and always
  // ping individually — never folded into the burst digest.
  individualKind?: 'new-atl' | 'priority';
  // For digest
  digestGame?: DigestGame;
  // For the short-history notice
  shortHistoryGame?: ShortHistoryGame;
  // Callback to mark as notified on success
  onSent: () => void;
}

/**
 * Whether the game still has the link this item's prices were read with. Sends are
 * awaited one after another, so another job can replace the link while an item waits;
 * its price then belongs to another entry.
 */
function hasSameLink(item: PendingNotification): boolean {
  return item.itadGameId == null || isStoredLink(item.gameId, item.itadGameId);
}

/**
 * Mark a delivered item as notified, unless its link was replaced during the send: a price
 * announced for the earlier link must not silence a low of the new one.
 */
function recordSent(item: PendingNotification): void {
  if (item.itadGameId == null) item.onSent();
  else writeWhileLinked(item.gameId, item.itadGameId, item.onSent);
}

/**
 * Build the short-history notice entry for a game at the provider's low whose
 * stored history does not reach its launch. Returns null when the history is
 * long enough (or the launch is unknown — nothing to judge against).
 */
function shortHistoryEntry(row: WithRecurrence<ActiveAlertRow | AutoAlertCandidate>): ShortHistoryGame | null {
  const reach = assessHistoryReach(row);
  if (!isHistoryShort(reach)) return null;
  const historySince = reach.earliestSnapshotDate ?? 'never';
  return {
    gameId: row.gameId,
    title: row.title,
    currentPrice: row.currentPrice,
    regularPrice: row.regularPrice,
    discountPercent: row.discountPercent,
    store: row.store,
    // Same fallback buildAlertPayload uses for the deal embeds.
    storeUrl: row.storeUrl ?? `https://store.steampowered.com/app/${row.steamAppId}`,
    historySince,
    launchLabel: reach.launchLabel ?? 'unknown',
    shortfallDays: reach.shortfallDays ?? 0,
    // A history short of launch is never judged: always the last digest group.
    group: 'too-short',
    detail: lowDigestDetail('too-short', row.priceRecurrence, reach.earliestSnapshotDate),
  };
}

/**
 * A digest entry for a game at its low, grouped by the shared classification.
 * Null for `none` and `regular-reduced`, which are not a sale low.
 */
function digestEntry(row: WithRecurrence<ActiveAlertRow | AutoAlertCandidate>, storeUrl: string): DigestGame | null {
  const group = lowDigestGroup(row.priceRecurrence);
  if (!group) return null;
  return {
    gameId: row.gameId,
    title: row.title,
    currentPrice: row.currentPrice,
    regularPrice: row.regularPrice,
    discountPercent: row.discountPercent,
    store: row.store,
    storeUrl,
    group,
    detail: lowDigestDetail(group, row.priceRecurrence, row.earliestSnapshotDate),
  };
}

function buildAlertPayload(alert: WithRecurrence<ActiveAlertRow | AutoAlertCandidate>, dealScore?: number) {
  const steamAppId = alert.steamAppId;
  // Same purchase basis as the deal score, so the $/hr and its source agree.
  const basis = resolvePurchaseBasis({
    playtimePreference: alert.playtimeSource,
    hltbMain: alert.hltbMain,
    hltbManual: alert.hltbManual,
    steamPlaytimeMedian: alert.steamPlaytimeMedian,
    steamPlaytimeSampleSize: alert.steamPlaytimeSampleSize,
    isReleased: alert.isReleased,
  });
  let dollarsPerHour: number | undefined;
  let dollarsPerHourBasis: string | undefined;
  if (basis.hours !== null && basis.hours > 0) {
    dollarsPerHour = alert.currentPrice / basis.hours;
    dollarsPerHourBasis = purchaseBasisLabel(basis);
  }

  return {
    title: alert.title,
    headerImageUrl: alert.headerImageUrl ?? undefined,
    currentPrice: alert.currentPrice,
    regularPrice: alert.regularPrice,
    historicalLow: alert.historicalLowPrice ?? alert.currentPrice,
    discountPercent: alert.discountPercent,
    store: alert.store,
    storeUrl: ('storeUrl' in alert ? alert.storeUrl : null) ?? `https://store.steampowered.com/app/${steamAppId}`,
    dollarsPerHour,
    dollarsPerHourBasis,
    reviewDescription: alert.reviewDescription ?? undefined,
    dealScore,
    recurrence: alert.priceRecurrence ?? null,
    // Auto candidates are read at their low; an explicit alert carries the flag.
    atLow: 'isHistoricalLow' in alert ? alert.isHistoricalLow : true,
  };
}

type DealPayload = NonNullable<PendingNotification['alertPayload']>;

/** Map a Discord deal payload to an in-app notification (one row per deal). */
function mapDealToInApp(payload: DealPayload, gameId: number): NotificationPayload {
  const isFree = payload.currentPrice === 0;
  const priceStr = `$${payload.currentPrice.toFixed(2)}`;
  const discountStr = payload.discountPercent > 0 ? ` (-${payload.discountPercent}%)` : '';
  // The shared line ("New low · was $X.XX", "Back at its low · ...") leads the body.
  const lowLine = isFree ? null : recurrenceLineText(formatRecurrenceLine(payload.recurrence, payload.atLow ?? false));
  const priceBody = `${priceStr} on ${payload.store}${discountStr}`;
  return {
    title: isFree ? `${payload.title} is now free` : `${payload.title} — ${priceStr}`,
    body: isFree ? `Free on ${payload.store}` : lowLine ? `${lowLine} — ${priceBody}` : priceBody,
    // Deep-link to the game detail page (price history, value, and store links live there)
    // rather than straight to the store; the store URL stays in metadata.
    link: `/games/${gameId}`,
    metadata: {
      store: payload.store,
      storeUrl: payload.storeUrl,
      currentPrice: payload.currentPrice,
      regularPrice: payload.regularPrice,
      discountPercent: payload.discountPercent,
      dealScore: payload.dealScore ?? null,
    },
  };
}

/**
 * Collapse a batch of games into a single summary notification (not one per game).
 * The bell's digest modal opens `metadata.games` under the notification's own title,
 * grouped by each game's `group` with its `detail` line.
 */
function buildDigestPayload(title: string, digestGames: DigestGame[]): NotificationPayload {
  const count = digestGames.length;
  const names = digestGames.slice(0, 3).map((g) => g.title);
  const remainder = count - names.length;
  const list = remainder > 0 ? `${names.join(', ')} and ${remainder} more` : names.join(', ');
  return {
    title,
    body: list,
    link: '/wishlist',
    metadata: {
      count,
      games: digestGames.map((g) => ({
        gameId: g.gameId,
        title: g.title,
        currentPrice: g.currentPrice,
        discountPercent: g.discountPercent,
        store: g.store,
        storeUrl: g.storeUrl,
        group: g.group ?? null,
        detail: g.detail ?? null,
      })),
    },
  };
}

/** A sale-day burst of immediate new lows, condensed into one notification. */
export function buildBurstInApp(burstGames: DigestGame[]): NotificationPayload {
  const count = burstGames.length;
  return buildDigestPayload(`${count} new low${count === 1 ? '' : 's'}`, burstGames);
}

/**
 * The once-daily digest: "Today's low prices (N games)", new lows first, then
 * repeats, then games whose history is too short to judge.
 */
export function buildDailyDigestInApp(games: DigestGame[]): NotificationPayload {
  const ordered = orderLowDigest(games);
  return buildDigestPayload(lowDigestHeading(ordered.length), ordered);
}

/** Aggregate result of evaluating one pass (explicit alerts or auto candidates). */
export interface AlertEvaluationResult {
  notifications: PendingNotification[];
  /** Skipped because a recent notification already consumed the throttle window. */
  throttled: number;
  /** Skipped because too few snapshots exist to trust an ATL claim. */
  insufficientHistory: number;
  /** ATL claims replaced by a short-history notice: the stored span falls short of launch. */
  shortHistory: number;
}

/**
 * Evaluate the explicit (user-created) price alerts pass: classify each active alert's
 * trigger conditions (free / threshold / genuine-new-ATL), apply the throttle and
 * insufficient-history gates, and route each firing alert to either the individual queue
 * or the once-daily still-at-ATL digest. Pure with respect to its inputs — no DB writes;
 * callers dispatch `onSent()` after a notification is actually delivered.
 */
export function evaluateExplicitAlerts(
  activeAlerts: WithRecurrence<ActiveAlertRow>[],
  minSnapshots: number,
  now: Date,
  alertThrottleHours: number,
  digestSend: boolean,
  onProgress?: ProgressCallback,
): AlertEvaluationResult {
  let throttled = 0;
  let insufficientHistory = 0;
  let shortHistory = 0;
  const pending: PendingNotification[] = [];

  for (const alert of activeAlerts) {
    onProgress?.(pending.length, activeAlerts.length);

    // Classify trigger conditions before throttle so we can let a genuine new ATL
    // break through even if a recent digest or alert consumed the throttle slot.
    const isFree = alert.currentPrice === 0;
    const triggeredByThreshold = !!(
      alert.notifyOnThreshold &&
      alert.targetPrice !== null &&
      alert.currentPrice <= alert.targetPrice
    );

    // Gate ATL trigger: need enough observed history before we can claim ATL.
    // Threshold and free triggers remain unguarded — those are explicit prices the user set.
    const atlGated = alert.notifyOnAllTimeLow && alert.isHistoricalLow && alert.snapshotCount < minSnapshots;
    if (atlGated) insufficientHistory++;
    // Second gate: the stored span must plausibly reach the game's launch. A history
    // that starts years after release cannot back an all-time-low claim, so the ATL
    // is withheld and a short-history notice goes out instead (digest cadence).
    const shortEntry =
      alert.notifyOnAllTimeLow && alert.isHistoricalLow && !atlGated
        ? shortHistoryEntry(alert)
        : null;
    if (shortEntry) shortHistory++;
    const atlTriggered = !!alert.notifyOnAllTimeLow && !!alert.isHistoricalLow && !atlGated && !shortEntry;
    // Only the shared classification's `new` is a new low: a repeat, an unknown,
    // a first-recorded or a regular-reduced price never fires the immediate alert.
    // A new low counts once per observed low. A later same-day row cheaper than
    // the low already announced is a new observation; the same price or a higher
    // one is not, even though its created_at is newer than lastNotifiedAt.
    // A repeated identical snapshot still dedups on created_at when no notified
    // price is recorded.
    const isNew =
      atlTriggered &&
      alert.priceRecurrence?.kind === 'new' &&
      !alreadyNotifiedForObservedLow(
        alert.lastNotifiedAt,
        alert.latestSnapshotAt,
        alert.currentPrice,
        alert.notifiedLowPrice,
      );

    const shouldNotify = isFree || triggeredByThreshold || atlTriggered;
    if (!shouldNotify) {
      // Nothing explicit fired; if the ATL was withheld for short history and this is
      // a real discount, say so once a day rather than staying silent about the low.
      if (shortEntry && digestSend && alert.discountPercent > 0) {
        pending.push({
          type: 'short-history',
          gameId: alert.gameId,
          itadGameId: alert.itadGameId,
          shortHistoryGame: shortEntry,
          onSent: () => updateAlertLastNotified(alert.id),
        });
      }
      continue;
    }

    const routeIndividual = isFree || triggeredByThreshold || isNew;

    if (routeIndividual) {
      // Throttle: skip if notified within the configured period.
      // A genuine new ATL bypasses the throttle — it's fresh news that should
      // ping immediately even if a still-at-ATL digest recently consumed the slot.
      if (!isNew && alert.lastNotifiedAt) {
        const lastNotified = new Date(alert.lastNotifiedAt);
        const hoursSince = (now.getTime() - lastNotified.getTime()) / (1000 * 60 * 60);
        if (hoursSince < alertThrottleHours) {
          throttled++;
          continue;
        }
      }

      pending.push({
        type: 'individual',
        gameId: alert.gameId,
        itadGameId: alert.itadGameId,
        alertPayload: buildAlertPayload(alert),
        // Free and explicit-threshold hits stay individual even in a burst; only a generic
        // new ATL is foldable into the sale digest.
        individualKind: isFree || triggeredByThreshold ? 'priority' : 'new-atl',
        onSent: () => updateAlertLastNotified(alert.id, alert.currentPrice),
      });
    } else if (alert.discountPercent > 0) {
      // At its low with a real discount — goes to the once-daily digest, grouped by the
      // classification. Frequency is controlled by the daily digest gate, not the 24h
      // throttle, so every game at its low appears in each day's complete list. Skip
      // entirely on non-digest runs.
      if (!digestSend) continue;
      const digestGame = digestEntry(alert, buildAlertPayload(alert).storeUrl);
      if (!digestGame) continue;
      pending.push({
        type: 'digest',
        gameId: alert.gameId,
        itadGameId: alert.itadGameId,
        digestGame,
        onSent: () => updateAlertLastNotified(alert.id),
      });
    }
    // else: at "ATL" because regular price never dropped — not a deal, skip silently
  }

  return { notifications: pending, throttled, insufficientHistory, shortHistory };
}

/**
 * Evaluate the auto (implicit, no user-created alert) ATL deal-candidate pass: gate on
 * minimum snapshot history, classify free/genuine-new-ATL triggers, and route each firing
 * candidate to the individual queue or the once-daily digest. Mirrors
 * `evaluateExplicitAlerts` but keyed by `AutoAlertCandidate` and the auto-alert
 * last-notified timestamp. Pure with respect to its inputs — no DB writes.
 */
export function evaluateAutoAlertCandidates(
  candidates: WithRecurrence<AutoAlertCandidate>[],
  minSnapshots: number,
  now: Date,
  alertThrottleHours: number,
  digestSend: boolean,
  effectiveUserId: string,
): AlertEvaluationResult {
  let throttled = 0;
  let insufficientHistory = 0;
  let shortHistory = 0;
  const pending: PendingNotification[] = [];

  for (const candidate of candidates) {
    // Auto alerts only ever fire on ATL — fully skip when history is too thin.
    if (candidate.snapshotCount < minSnapshots) {
      insufficientHistory++;
      continue;
    }

    const isFree = candidate.currentPrice === 0;

    // Second gate (see the explicit pass): a span that starts long after launch cannot
    // back the ATL; withhold it and queue a once-daily short-history notice instead.
    // Free stays unguarded — price 0 is not an all-time-low claim.
    if (!isFree) {
      const shortEntry = shortHistoryEntry(candidate);
      if (shortEntry) {
        shortHistory++;
        if (digestSend && candidate.discountPercent > 0) {
          pending.push({
            type: 'short-history',
            gameId: candidate.gameId,
            itadGameId: candidate.itadGameId,
            shortHistoryGame: shortEntry,
            onSent: () => updateAutoAlertLastNotified(candidate.gameId, effectiveUserId),
          });
        }
        continue;
      }
    }
    // See the explicit-alert path: only the classification's `new` is a new low,
    // and a lower same-day price is a new observation; the same price or a higher
    // one must not re-fire.
    const isNew =
      candidate.priceRecurrence?.kind === 'new' &&
      !alreadyNotifiedForObservedLow(
        candidate.lastAutoAlertAt,
        candidate.latestSnapshotAt,
        candidate.currentPrice,
        candidate.notifiedLowPrice,
      );

    if (isFree || isNew) {
      // Throttle: skip if recently notified. A genuine new ATL bypasses — a
      // "still at ATL" digest entry on day N must not silence a genuine new ATL
      // on day N+1 that lands inside the throttle window.
      if (!isNew && candidate.lastAutoAlertAt) {
        const lastNotified = new Date(candidate.lastAutoAlertAt);
        const hoursSince = (now.getTime() - lastNotified.getTime()) / (1000 * 60 * 60);
        if (hoursSince < alertThrottleHours) {
          throttled++;
          continue;
        }
      }

      pending.push({
        type: 'individual',
        gameId: candidate.gameId,
        itadGameId: candidate.itadGameId,
        alertPayload: buildAlertPayload(candidate, candidate.dealScore),
        // Auto alerts only ever fire free or new-ATL; free is high-signal and stays individual.
        individualKind: isFree ? 'priority' : 'new-atl',
        onSent: () => updateAutoAlertLastNotified(candidate.gameId, effectiveUserId, candidate.currentPrice),
      });
    } else if (candidate.discountPercent > 0) {
      // At its low with a discount — once-daily digest, gated like the explicit path.
      if (!digestSend) continue;
      const digestGame = digestEntry(candidate, buildAlertPayload(candidate, candidate.dealScore).storeUrl);
      if (!digestGame) continue;
      pending.push({
        type: 'digest',
        gameId: candidate.gameId,
        itadGameId: candidate.itadGameId,
        digestGame,
        onSent: () => updateAutoAlertLastNotified(candidate.gameId, effectiveUserId),
      });
    }
    // else: at "ATL" because regular price never dropped — not a deal, skip silently
  }

  return { notifications: pending, throttled, insufficientHistory, shortHistory };
}

/**
 * Log each channel whose attempted delivery failed for a burst, digest, or
 * short-history send. A channel switched off in preferences, or Discord paused
 * by quiet hours, is suppressed — not a failure. SyncResult has no details
 * field, so this log is the per-channel record. onSent stays either-channel:
 * retrying a Discord miss would duplicate the in-app row.
 */
function warnUndeliveredChannels(delivery: DispatchResult, gameCount: number): void {
  if (delivery.inAppStatus === 'failed') {
    console.warn(`[AlertCheck] in-app channel failed for ${gameCount} games`);
  }
  if (delivery.discordStatus === 'failed') {
    console.warn(`[AlertCheck] discord channel failed for ${gameCount} games`);
  }
}

export async function checkPriceAlerts(onProgress?: ProgressCallback, userId?: string): Promise<SyncResult> {
  const syncLogId = createSyncLog('alert_check');

  try {
    const config = getEffectiveConfig();
    const effectiveUserId = userId ?? getFirstUserId();
    const now = new Date();
    // Readers leave out any game whose latest price is stale at `now`.
    // New low vs repeat comes from the one shared classification, for the run's date.
    const asOf = now.toISOString().slice(0, 10);
    const withRecurrence = <T extends { gameId: number }>(rows: T[]): WithRecurrence<T>[] => {
      const recurrence = getPriceRecurrence(rows.map((r) => r.gameId), asOf);
      return rows.map((r) => ({ ...r, priceRecurrence: recurrence.get(r.gameId) ?? null }));
    };
    const activeAlerts = withRecurrence(getActivePriceAlerts(effectiveUserId, now));
    const discord = getDiscordClient();

    // The still-at-ATL digest is a once-daily reminder, decoupled from the 12h price-check
    // cadence. On non-digest runs we still queue individual (new-ATL/threshold/free) alerts,
    // but skip gathering digest entries entirely so we don't half-send or churn the throttle.
    // A digest hour later than the last run is yesterday's occurrence on the next run.
    const digestDateKey = localDateKey(now);
    const previousDigestDateKey = previousLocalDateKey(now);
    const digestOccurrence = digestOccurrenceKey(
      now.getHours(),
      config.atlDigestHour,
      digestDateKey,
      previousDigestDateKey,
    );
    const digestSend = shouldSendDigest(
      now.getHours(),
      digestDateKey,
      config.atlDigestHour,
      getSetting(LAST_DIGEST_DATE_KEY),
      previousDigestDateKey,
    );

    // Minimum snapshots required before any ATL alert fires for a game.
    // Guards against firing on the very first observation of a new wishlist game
    // when ITAD's reported historical low happens to equal the current price.
    const minSnapshotsRaw = getSetting('min_snapshots_for_atl_alert');
    const parsedMin = Number(minSnapshotsRaw ?? '3');
    const minSnapshots = Number.isFinite(parsedMin) && parsedMin >= 1 ? Math.floor(parsedMin) : 3;

    console.log(`[AlertCheck] ${activeAlerts.length} active alerts to evaluate (min snapshots for ATL: ${minSnapshots})`);

    // Evaluate explicit alerts
    const explicitResult = evaluateExplicitAlerts(
      activeAlerts,
      minSnapshots,
      now,
      config.alertThrottleHours,
      digestSend,
      onProgress,
    );
    const throttled = explicitResult.throttled;
    let insufficientHistory = explicitResult.insufficientHistory;
    let shortHistory = explicitResult.shortHistory;
    const pending: PendingNotification[] = [...explicitResult.notifications];

    // Auto ATL deal alerts
    let autoThrottled = 0;
    const autoAtlEnabled = getSetting('auto_atl_deal_alerts') !== 'false';
    if (autoAtlEnabled) {
      const candidates = withRecurrence(getAutoAlertCandidates(effectiveUserId, AUTO_ALERT_MIN_DEAL_SCORE, now));
      console.log(`[AlertCheck] ${candidates.length} auto ATL deal candidates`);

      const autoResult = evaluateAutoAlertCandidates(
        candidates,
        minSnapshots,
        now,
        config.alertThrottleHours,
        digestSend,
        effectiveUserId,
      );
      pending.push(...autoResult.notifications);
      autoThrottled = autoResult.throttled;
      insufficientHistory += autoResult.insufficientHistory;
      shortHistory += autoResult.shortHistory;
    }

    // Send individual alerts
    let notifiedCount = 0;
    let firstDealFiredThisRun = false;
    const individualAlerts = pending.filter((p) => p.type === 'individual');
    const digestAlerts = pending.filter((p) => p.type === 'digest');
    const shortHistoryAlerts = pending.filter((p) => p.type === 'short-history');

    // Partition: only generic new-ATL alerts are burst-foldable. Free games and explicit
    // threshold hits are rare and high-signal, so they always ping individually — never buried.
    const newAtlAlerts = individualAlerts.filter((p) => p.individualKind === 'new-atl');
    const priorityAlerts = individualAlerts.filter((p) => p.individualKind !== 'new-atl');

    // Burst gate: when one run produces this many genuinely-new ATLs, it's a sale — N correlated
    // events, not N independent ones. Collapse them into a single summary instead of flooding the
    // bell (which caps at 20) and Discord. Tunable via the `atl_burst_threshold` setting; default 8.
    const burstRaw = getSetting('atl_burst_threshold');
    const parsedBurst = Number(burstRaw ?? '8');
    const burstThreshold = Number.isFinite(parsedBurst) && parsedBurst >= 2 ? Math.floor(parsedBurst) : 8;
    const burst = newAtlAlerts.length >= burstThreshold;

    // Items whose link was replaced while they waited, checked just before each send.
    let relinkedCount = 0;
    const keepSameLink = (items: PendingNotification[]): PendingNotification[] => {
      const kept = items.filter(hasSameLink);
      relinkedCount += items.length - kept.length;
      return kept;
    };

    const sendIndividual = async (item: PendingNotification) => {
      const payload = item.alertPayload!;
      const { inAppDelivered, discordDelivered } = await emitNotification({
        category: 'deal-individual',
        userId: effectiveUserId,
        inApp: mapDealToInApp(payload, item.gameId),
        discord: () => discord.sendPriceAlert(payload),
      });
      // Consume the throttle slot if the deal reached the user on any channel.
      if (inAppDelivered || discordDelivered) {
        recordSent(item);
        notifiedCount++;
        if (!firstDealFiredThisRun) {
          firstDealFiredThisRun = true;
          // Idempotent across runs via the milestones ledger.
          void milestones.firstDeal(effectiveUserId, payload.title);
        }
        console.log(`[AlertCheck] Notified: ${payload.title} at $${payload.currentPrice.toFixed(2)}`);
      }
    };

    // Below the burst threshold, every individual alert pings on its own (the normal case).
    // At/above it, only the priority (free/threshold) alerts do; the new-ATL flood is condensed.
    for (const queued of burst ? priorityAlerts : individualAlerts) {
      for (const item of keepSameLink([queued])) await sendIndividual(item);
    }

    // Burst digest — collapse the new-ATL flood into one summary on both channels (in-app + Discord),
    // mirroring the still-at-ATL digest below but framed as games that *just* hit a new low.
    const burstAlerts = burst ? keepSameLink(newAtlAlerts) : [];
    if (burstAlerts.length > 0) {
      const burstGames: DigestGame[] = burstAlerts.map((item) => {
        const p = item.alertPayload!;
        return {
          gameId: item.gameId,
          title: p.title,
          currentPrice: p.currentPrice,
          regularPrice: p.regularPrice,
          discountPercent: p.discountPercent,
          store: p.store,
          storeUrl: p.storeUrl,
          group: 'new',
          detail: lowDigestDetail('new', p.recurrence),
        };
      });
      const delivery = await emitNotification({
        // Route under 'deal-individual', not 'deal-digest': these are individual new-ATL deals
        // condensed only for *presentation*. They must honor the user's individual-deal channel
        // toggle, so disabling the (lower-signal) still-at-ATL digest never silences a sale's new
        // lows. Both categories map to the same in-app type and quiet-hours set, so only routing
        // changes — the digest rendering (modal + embed via metadata.games) is unaffected.
        category: 'deal-individual',
        userId: effectiveUserId,
        inApp: buildBurstInApp(burstGames),
        discord: () => discord.sendAtlDigest(burstGames, 'new'),
      });
      warnUndeliveredChannels(delivery, burstGames.length);
      if (delivery.inAppDelivered || delivery.discordDelivered) {
        for (const item of burstAlerts) recordSent(item);
        notifiedCount += burstAlerts.length;
        if (!firstDealFiredThisRun) {
          firstDealFiredThisRun = true;
          void milestones.firstDeal(effectiveUserId, burstGames[0].title);
        }
        console.log(`[AlertCheck] Burst-condensed ${burstAlerts.length} new-ATL alerts into one digest`);
      }
    }

    // Daily digest — "Today's low prices (N games)": one fan-out for the whole batch (Discord
    // messages plus one in-app summary). New lows first, then repeats, then games whose
    // history is too short to judge (including those whose stored span falls short of launch).
    let dailyDigestSent = false;
    const dailyAlerts = keepSameLink([...digestAlerts, ...shortHistoryAlerts]);
    if (dailyAlerts.length > 0) {
      const dailyGames = orderLowDigest(
        dailyAlerts.map((d) => (d.type === 'short-history' ? d.shortHistoryGame! : d.digestGame!)),
      );
      const delivery = await emitNotification({
        category: 'deal-digest',
        userId: effectiveUserId,
        inApp: buildDailyDigestInApp(dailyGames),
        discord: () => discord.sendAtlDigest(dailyGames, 'daily'),
      });
      warnUndeliveredChannels(delivery, dailyGames.length);
      if (delivery.inAppDelivered || delivery.discordDelivered) {
        for (const item of dailyAlerts) {
          recordSent(item);
        }
        dailyDigestSent = true;
        notifiedCount += dailyAlerts.length;
        console.log(
          `[AlertCheck] Daily digest sent: ${dailyGames.length} games (${dailyAlerts.filter((d) => d.type === 'short-history').length} short of launch)`,
        );
      }
    }

    // Record the occurrence key (today on or after the digest hour, otherwise yesterday)
    // so a later run does not repeat the daily digest, and a missed hour is not skipped.
    if (dailyDigestSent) {
      setSetting(LAST_DIGEST_DATE_KEY, digestOccurrence, 'Last digest occurrence (server-local date) recorded after a send');
    }

    const totalThrottled = throttled + autoThrottled;
    // A dropped item is already in `pending`, so it counts as skipped but not as attempted again.
    const gatedCount = totalThrottled + insufficientHistory;
    const totalSkipped = gatedCount + relinkedCount;
    const totalAttempted = pending.length + gatedCount;
    if (relinkedCount > 0) {
      console.log(`[AlertCheck] Dropped ${relinkedCount} alerts: the price link of the game was replaced before the send`);
    }
    console.log(
      `[AlertCheck] Sent ${notifiedCount} notifications (${digestAlerts.length} in digest, ${shortHistoryAlerts.length} short-history), ${totalThrottled} throttled, ${insufficientHistory} skipped for insufficient history, ${shortHistory} ATL claims withheld for short history`,
    );
    completeSyncLog(syncLogId, 'success', notifiedCount, undefined, totalAttempted, 0);
    return { stats: { attempted: totalAttempted, succeeded: notifiedCount, failed: 0, skipped: totalSkipped }, syncLogId };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('[AlertCheck] Failed:', error);
    completeSyncLog(syncLogId, 'error', 0, message);
    throw error;
  }
}
