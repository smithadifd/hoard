/**
 * Data access layer — all database queries in one place.
 *
 * Server Components and API routes import from here.
 * Pure functions that use the Drizzle ORM query builder.
 */

import { eq, and, or, like, sql, desc, asc, inArray, isNull, lt } from 'drizzle-orm';
import type { SQL, SQLWrapper } from 'drizzle-orm';
import { getDb } from './index';
import { STALE_PRICE_HOURS, priceAgeHours, isStalePrice } from './price-age';
import {
  games,
  userGames,
  tags,
  gameTags,
  priceSnapshots,
  playtimeSnapshots,
  priceAlerts,
  settings,
  syncLog,
  user,
  recommendationEvents,
} from './schema';
import type { EnrichedGame, GameFilters } from '@/types';
import {
  AUTO_ALERT_MIN_DEAL_SCORE,
  calculateDealScore,
  getEffectivePlaytimeHours,
  resolveEffectivePlaytime,
  resolvePurchaseBasis,
} from '@/lib/scoring/engine';
import {
  buildBasisRow,
  compareBasisRows,
  isBasisCandidate,
  liveBasisScore,
  rankBasisRow,
  type BasisMembership,
  type BasisPreview,
} from '@/lib/scoring/basisPreview';
import {
  applyCompletionTransition,
  canTransition,
  isCompletionStatus,
  isBacklogState,
  type CompletionStatus,
  type BacklogState,
  type LifecycleState,
} from '@/lib/backlog/lifecycle';
import {
  buildUpNextQueue,
  MEANINGFUL_MINUTES,
  type Momentum,
  type UpNextBucket,
  type UpNextCandidate,
} from '@/lib/backlog/upNext';
import { scoreCandidate, genreAffinityForTags, type RankingSignals } from '@/lib/backlog/ranking';
import {
  selectShelf,
  toSnapshotPairs,
  SHELF_BUCKETS,
  SHELF_SKIP_DAYS,
  type Shelf,
  type ShelfBucket,
  type ShelfCandidate,
  type ShelfEvent,
  type ShelfInputs,
  type ShelfReason,
} from '@/lib/backlog/shelf';
import {
  NEW_MEMBERSHIP_PLAYTIME_PREFERENCE,
  STEAM_PLAYTIME_GIVE_UP_MISSES,
  STEAM_PLAYTIME_MIN_SAMPLE,
  normalizePlaytimePreference,
  storyHours,
  type PlaytimePreference,
} from '@/lib/playtimeSource';
import {
  prioritizeMetadataRefresh,
  planSteamPlaytimeBatch,
  STEAM_PLAYTIME_BATCH_SIZE,
  type SteamPlaytimeDueReason,
} from '@/lib/freshness';
import {
  PLAYTIME_OBSERVATION_PREFIX,
  hasRecordedSteamRead,
  readPlaytimeObservation,
  type PlaytimeObservation,
} from '@/lib/sync/steam-playtime-state';

// Re-exported so existing server callers can keep importing from '@/lib/db/queries'.
export { STEAM_PLAYTIME_GIVE_UP_MISSES };
import { calculateValueReceived, type ValueReceivedTier } from '@/lib/scoring/valueReceived';
import { hoursToMeetValueTarget } from '@/lib/scoring/valueTargetHours';
import type { DealOutcomeInput } from '@/lib/scoring/dealOutcomes';
import type { PurchaseOutcomeInputs } from '@/lib/scoring/purchaseOutcomes';
import { buildDphTargetSql } from '@/lib/scoring/reviewTierLadder';
import {
  computePriceRecurrence,
  historyHasContinuity,
  isTemporaryFree,
  parseMinSnapshots,
  type PriceRecurrence,
  type PriceRecurrenceInput,
  type RecurrenceRow,
} from '@/lib/scoring/priceRecurrence';
import { assessHistoryReach } from '@/lib/sync/history-reach';
import type { ScoringWeights, ScoringThresholds } from '@/lib/scoring/types';
import { DEFAULT_WEIGHTS, DEFAULT_THRESHOLDS } from '@/lib/scoring/types';
import type { NotificationPreferences, ChannelRouting, NotificationCategory } from '@/lib/notifications/preferences';
import { DEFAULT_PREFERENCES, NOTIFICATION_CATEGORIES } from '@/lib/notifications/preferences';
import { curateDisplayTags } from '@/lib/utils/tags';
import { SECRET_SETTING_KEYS } from '@/lib/validations';
import { encryptSecret, decryptSecret } from '@/lib/settings/secrets';

// Secret-valued setting keys are encrypted at rest (field-level, versioned —
// see src/lib/settings/secrets.ts). Non-secret keys (scoring weights, etc.) are
// stored/read verbatim. Encryption is gated on the key membership so reads and
// writes of every other setting are untouched.
const SECRET_KEY_SET: ReadonlySet<string> = new Set(SECRET_SETTING_KEYS);
function isSecretSettingKey(key: string): boolean {
  return SECRET_KEY_SET.has(key);
}

// ============================================
// Auth Helpers
// ============================================

/** The first (and typically only) user's ID, or null before setup. */
export function findFirstUserId(): string | null {
  const db = getDb();
  const row = db.select({ id: user.id }).from(user).get();
  return row?.id ?? null;
}

/**
 * Get the first (and typically only) user's ID.
 * Used by scheduler/sync tasks that run without a request context.
 */
export function getFirstUserId(): string {
  const id = findFirstUserId();
  if (id === null) throw new Error('No users found — run setup first');
  return id;
}

// ============================================
// Settings
// ============================================

export function getSetting(key: string): string | null {
  const db = getDb();
  const row = db.select({ value: settings.value }).from(settings).where(eq(settings.key, key)).get();
  const raw = row?.value ?? null;
  if (raw === null) return null;
  // Secret keys are decrypted transparently (legacy plaintext reads verbatim).
  return isSecretSettingKey(key) ? decryptSecret(raw) : raw;
}

export function setSetting(key: string, value: string, description?: string): void {
  const db = getDb();
  const now = new Date().toISOString();
  // Secret keys are encrypted at rest; everything else stored verbatim.
  const storedValue = isSecretSettingKey(key) ? encryptSecret(value) : value;
  db.insert(settings)
    .values({ key, value: storedValue, description, updatedAt: now })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: storedValue, updatedAt: now, ...(description !== undefined && { description }) },
    })
    .run();
  // Drop the cached scoring configuration so a recompute right after a save
  // reads the saved values. After the write, so a failed one keeps the copy.
  if (key === 'scoring_weights' || key === 'scoring_thresholds') scoringConfigCache = null;
}

export function getAllSettings(): Record<string, string> {
  const db = getDb();
  const rows = db.select({ key: settings.key, value: settings.value }).from(settings).all();
  const result: Record<string, string> = {};
  for (const row of rows) {
    // Decrypt secret keys transparently; legacy plaintext reads verbatim.
    result[row.key] = isSecretSettingKey(row.key) ? decryptSecret(row.value) : row.value;
  }
  return result;
}

// ============================================
// Scoring Configuration (cached)
// ============================================

let scoringConfigCache: {
  weights: ScoringWeights;
  thresholds: ScoringThresholds;
  loadedAt: number;
} | null = null;

const SCORING_CACHE_TTL_MS = 60_000; // 1 minute

/**
 * The saved scoring weights and thresholds, cached for a minute. `fresh` skips
 * the cached copy and replaces it, for a caller whose answer must match what is
 * saved right now.
 */
export function getScoringConfig(
  options: { fresh?: boolean } = {},
): { weights: ScoringWeights; thresholds: ScoringThresholds } {
  const now = Date.now();
  if (!options.fresh && scoringConfigCache && (now - scoringConfigCache.loadedAt) < SCORING_CACHE_TTL_MS) {
    return scoringConfigCache;
  }

  let weights: ScoringWeights = DEFAULT_WEIGHTS;
  let thresholds: ScoringThresholds = DEFAULT_THRESHOLDS;

  try {
    const weightsJson = getSetting('scoring_weights');
    if (weightsJson) {
      weights = { ...DEFAULT_WEIGHTS, ...JSON.parse(weightsJson) };
    }
    const thresholdsJson = getSetting('scoring_thresholds');
    if (thresholdsJson) {
      const parsed = JSON.parse(thresholdsJson);
      const merged: typeof DEFAULT_THRESHOLDS.maxDollarsPerHour = {
        ...DEFAULT_THRESHOLDS.maxDollarsPerHour,
        ...parsed.maxDollarsPerHour,
      };
      // Belt-and-suspenders: clamp any persisted zero/negative/non-finite
      // threshold to a safe floor so the value-received engine never divides by
      // zero even for rows written before validation existed.
      const DPH_FLOOR = 0.01;
      for (const key of Object.keys(merged) as Array<keyof typeof merged>) {
        const v = merged[key];
        if (!isFinite(v) || v <= 0) {
          merged[key] = DPH_FLOOR;
        }
      }
      thresholds = { maxDollarsPerHour: merged };
    }
  } catch {
    // Malformed JSON — use defaults
  }

  scoringConfigCache = { weights, thresholds, loadedAt: now };
  return { weights, thresholds };
}

// ============================================
// Notification Preferences (cached)
// ============================================

let notificationPrefsCache: { prefs: NotificationPreferences; loadedAt: number } | null = null;
const NOTIFICATION_PREFS_CACHE_TTL_MS = 60_000; // 1 minute

/**
 * Load notification delivery preferences, deep-merged over DEFAULT_PREFERENCES
 * so a partial stored blob never drops newly-added fields. Cached for 60s,
 * mirroring getScoringConfig.
 *
 * Back-compat: when the stored blob doesn't carry a per-game throttle, the
 * legacy `alert_throttle_hours` setting seeds it (then the built-in default).
 */
export function getNotificationPreferences(): NotificationPreferences {
  const now = Date.now();
  if (notificationPrefsCache && now - notificationPrefsCache.loadedAt < NOTIFICATION_PREFS_CACHE_TTL_MS) {
    return notificationPrefsCache.prefs;
  }

  // Build fresh from defaults (deep-cloned) so we never mutate the shared const.
  const prefs: NotificationPreferences = {
    categories: {} as Record<NotificationCategory, ChannelRouting>,
    frequency: { ...DEFAULT_PREFERENCES.frequency },
    quietHours: { ...DEFAULT_PREFERENCES.quietHours },
  };
  for (const cat of NOTIFICATION_CATEGORIES) {
    prefs.categories[cat] = { ...DEFAULT_PREFERENCES.categories[cat] };
  }

  let blobHadThrottle = false;
  let blobHadDigestHour = false;
  try {
    const json = getSetting('notification_preferences');
    if (json) {
      const parsed = JSON.parse(json) as Partial<NotificationPreferences>;
      if (parsed.categories) {
        for (const cat of NOTIFICATION_CATEGORIES) {
          const stored = parsed.categories[cat];
          if (stored) {
            prefs.categories[cat] = {
              inApp: typeof stored.inApp === 'boolean' ? stored.inApp : prefs.categories[cat].inApp,
              discord: typeof stored.discord === 'boolean' ? stored.discord : prefs.categories[cat].discord,
            };
          }
        }
      }
      if (parsed.frequency && typeof parsed.frequency.throttleHours === 'number') {
        prefs.frequency.throttleHours = parsed.frequency.throttleHours;
        blobHadThrottle = true;
      }
      if (parsed.frequency && typeof parsed.frequency.digestHour === 'number') {
        prefs.frequency.digestHour = clampDigestHour(parsed.frequency.digestHour, prefs.frequency.digestHour);
        blobHadDigestHour = true;
      }
      if (parsed.quietHours) {
        const q = parsed.quietHours;
        prefs.quietHours = {
          enabled: typeof q.enabled === 'boolean' ? q.enabled : prefs.quietHours.enabled,
          start: typeof q.start === 'number' ? q.start : prefs.quietHours.start,
          end: typeof q.end === 'number' ? q.end : prefs.quietHours.end,
        };
      }
    }
  } catch {
    // Malformed JSON — fall back to defaults
  }

  // Back-compat: when the blob omits a throttle, seed from the legacy
  // `alert_throttle_hours` setting, then the ALERT_THROTTLE_HOURS env var, then
  // the built-in default. This keeps the getter the single source of throttle
  // truth so both the settings UI and getEffectiveConfig() agree.
  if (!blobHadThrottle) {
    let seed: string | null | undefined;
    try {
      seed = getSetting('alert_throttle_hours');
    } catch {
      seed = null;
    }
    if (!seed) seed = process.env.ALERT_THROTTLE_HOURS;
    if (seed) {
      const parsed = parseInt(seed, 10);
      if (Number.isFinite(parsed) && parsed >= 1) prefs.frequency.throttleHours = parsed;
    }
  }

  // Digest hour: when the blob omits it, seed from the ATL_DIGEST_HOUR env var, then
  // the built-in default — same single-source-of-truth pattern as the throttle above.
  if (!blobHadDigestHour && process.env.ATL_DIGEST_HOUR) {
    const parsed = parseInt(process.env.ATL_DIGEST_HOUR, 10);
    prefs.frequency.digestHour = clampDigestHour(parsed, prefs.frequency.digestHour);
  }

  notificationPrefsCache = { prefs, loadedAt: now };
  return prefs;
}

/** Coerce a digest hour to a valid 0–23 integer, falling back on out-of-range/NaN input. */
function clampDigestHour(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value < 0 || value > 23) return fallback;
  return Math.floor(value);
}

// Default: games with < 10% of HLTB completed count as "barely played"
const DEFAULT_BACKLOG_THRESHOLD_PERCENT = 10;
// Absolute fallback for games without HLTB data (minutes)
const BACKLOG_FALLBACK_MINUTES = 15;

// Play Again defaults
const DEFAULT_PLAY_AGAIN_COMPLETION_PCT = 50;
const DEFAULT_PLAY_AGAIN_DORMANT_MONTHS = 24;
// Absolute hours fallback when HLTB is unavailable
const PLAY_AGAIN_FALLBACK_HOURS = 10;

function readBacklogThreshold(): number {
  try {
    const val = getSetting('backlog_threshold_percent');
    if (val) {
      const parsed = parseInt(val, 10);
      if (parsed >= 1 && parsed <= 50) return parsed;
    }
  } catch {
    // Use default
  }
  return DEFAULT_BACKLOG_THRESHOLD_PERCENT;
}

function readPlayAgainCompletionPct(): number {
  try {
    const val = getSetting('play_again_completion_pct');
    if (val) {
      const parsed = parseInt(val, 10);
      if (parsed >= 10 && parsed <= 100) return parsed;
    }
  } catch {
    // Use default
  }
  return DEFAULT_PLAY_AGAIN_COMPLETION_PCT;
}

function readPlayAgainDormantMonths(): number {
  try {
    const val = getSetting('play_again_dormant_months');
    if (val) {
      const parsed = parseInt(val, 10);
      if (parsed >= 1 && parsed <= 120) return parsed;
    }
  } catch {
    // Use default
  }
  return DEFAULT_PLAY_AGAIN_DORMANT_MONTHS;
}

// The backlog/play-again thresholds are read on every backlog render — the main
// getEnrichedGames query plus 6 preset countGames calls each rebuild filter
// conditions, re-reading these settings ~7×. Cache the resolved values for a
// short window, mirroring the getScoringConfig cache (TTL-only, no write
// invalidation — edits take effect within the TTL).
const THRESHOLD_CACHE_TTL_MS = 60_000; // 1 minute
let thresholdCache: {
  backlog: number;
  playAgainCompletionPct: number;
  playAgainDormantMonths: number;
  loadedAt: number;
} | null = null;

function getThresholds() {
  const now = Date.now();
  if (thresholdCache && now - thresholdCache.loadedAt < THRESHOLD_CACHE_TTL_MS) {
    return thresholdCache;
  }
  thresholdCache = {
    backlog: readBacklogThreshold(),
    playAgainCompletionPct: readPlayAgainCompletionPct(),
    playAgainDormantMonths: readPlayAgainDormantMonths(),
    loadedAt: now,
  };
  return thresholdCache;
}

export function getBacklogThreshold(): number {
  return getThresholds().backlog;
}

export function getPlayAgainCompletionPct(): number {
  return getThresholds().playAgainCompletionPct;
}

export function getPlayAgainDormantMonths(): number {
  return getThresholds().playAgainDormantMonths;
}

// ============================================
// Game Upserts (used by sync)
// ============================================

export interface UpsertGameData {
  steamAppId: number;
  title: string;
  headerImageUrl?: string;
  description?: string;
  shortDescription?: string;
  releaseDate?: string;
  developer?: string;
  publisher?: string;
  reviewScore?: number;
  reviewCount?: number;
  reviewDescription?: string;
  isCoop?: boolean;
  isMultiplayer?: boolean;
  isReleased?: boolean;
}

export function upsertGameFromSteam(data: UpsertGameData): number {
  const db = getDb();
  const now = new Date().toISOString();
  // Only store image URLs supplied by Steam's API. The legacy CDN path
  // (cdn.akamai.steamstatic.com/steam/apps/{id}/header.jpg) is not populated
  // for newer apps — Steam serves them from asset-versioned URLs returned by
  // the appdetails API. Storing null lets the UI render a placeholder.

  const result = db
    .insert(games)
    .values({
      steamAppId: data.steamAppId,
      title: data.title,
      headerImageUrl: data.headerImageUrl,
      description: data.description,
      shortDescription: data.shortDescription,
      releaseDate: data.releaseDate,
      developer: data.developer,
      publisher: data.publisher,
      reviewScore: data.reviewScore,
      reviewCount: data.reviewCount,
      reviewDescription: data.reviewDescription,
      isCoop: data.isCoop,
      isMultiplayer: data.isMultiplayer,
      isReleased: data.isReleased,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: games.steamAppId,
      set: {
        title: data.title,
        // Preserve existing image URL when new data has none, so subsequent
        // library syncs (which never pass headerImageUrl) don't overwrite a
        // good URL from an earlier wishlist sync with null.
        headerImageUrl: data.headerImageUrl ?? sql`${games.headerImageUrl}`,
        description: data.description ?? sql`${games.description}`,
        shortDescription: data.shortDescription ?? sql`${games.shortDescription}`,
        releaseDate: data.releaseDate ?? sql`${games.releaseDate}`,
        developer: data.developer ?? sql`${games.developer}`,
        publisher: data.publisher ?? sql`${games.publisher}`,
        reviewScore: data.reviewScore ?? sql`${games.reviewScore}`,
        reviewCount: data.reviewCount ?? sql`${games.reviewCount}`,
        reviewDescription: data.reviewDescription ?? sql`${games.reviewDescription}`,
        isCoop: data.isCoop ?? sql`${games.isCoop}`,
        isMultiplayer: data.isMultiplayer ?? sql`${games.isMultiplayer}`,
        isReleased: data.isReleased ?? sql`${games.isReleased}`,
        updatedAt: now,
      },
    })
    .returning({ id: games.id })
    .get();

  return result.id;
}

/**
 * Look up existing games by Steam App IDs.
 * Returns a map of steamAppId → { id, title } for games already in the DB.
 */
export function getExistingGamesByAppIds(
  appIds: number[]
): Map<number, { id: number; title: string }> {
  const db = getDb();
  const result = new Map<number, { id: number; title: string }>();
  if (appIds.length === 0) return result;

  // SQLite has a variable limit, batch in groups of 500
  for (let i = 0; i < appIds.length; i += 500) {
    const batch = appIds.slice(i, i + 500);
    const rows = db
      .select({ id: games.id, steamAppId: games.steamAppId, title: games.title })
      .from(games)
      .where(inArray(games.steamAppId, batch))
      .all();
    for (const row of rows) {
      result.set(row.steamAppId, { id: row.id, title: row.title });
    }
  }

  return result;
}

export interface UpsertUserGameData {
  isOwned?: boolean;
  isWishlisted?: boolean;
  isWatchlisted?: boolean;
  isIgnored?: boolean;
  wishlistedLocally?: boolean;
  wishlistedAt?: string; // ISO; set-if-null only (see upsertUserGame) — true Steam wishlist-add date
  playtimeMinutes?: number;
  playtimeRecentMinutes?: number;
  lastPlayed?: string;
  personalInterest?: number;
  priceThreshold?: number;
  notes?: string;
}

/**
 * True when the user already has a membership row for the game. Insert sites
 * read it first so a newly created row (and only that) gets its stored deal
 * score refreshed: a snapshot cached before the row existed may have been
 * scored on another basis.
 */
function hasUserGameRow(gameId: number, userId: string): boolean {
  return getDb()
    .select({ id: userGames.id })
    .from(userGames)
    .where(and(eq(userGames.gameId, gameId), eq(userGames.userId, userId)))
    .get() !== undefined;
}

export function upsertUserGame(gameId: number, data: UpsertUserGameData, userId: string): void {
  const db = getDb();
  const now = new Date().toISOString();
  const isNewMembership = !hasUserGameRow(gameId, userId);

  db.insert(userGames)
    .values({
      userId,
      gameId,
      // New membership only. Never in the conflict `set` below: a re-import or
      // repeat sync keeps the existing row's preference.
      playtimeSource: NEW_MEMBERSHIP_PLAYTIME_PREFERENCE,
      isOwned: data.isOwned ?? false,
      isWishlisted: data.isWishlisted ?? false,
      isWatchlisted: data.isWatchlisted ?? false,
      isIgnored: data.isIgnored ?? false,
      wishlistedLocally: data.wishlistedLocally ?? false,
      wishlistedAt: data.wishlistedAt,
      playtimeMinutes: data.playtimeMinutes ?? 0,
      playtimeRecentMinutes: data.playtimeRecentMinutes ?? 0,
      lastPlayed: data.lastPlayed,
      personalInterest: data.personalInterest ?? 3,
      priceThreshold: data.priceThreshold,
      notes: data.notes,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [userGames.userId, userGames.gameId],
      set: {
        // Only update fields that are explicitly provided
        ...(data.isOwned !== undefined && { isOwned: data.isOwned }),
        ...(data.isWishlisted !== undefined && { isWishlisted: data.isWishlisted }),
        ...(data.isWatchlisted !== undefined && { isWatchlisted: data.isWatchlisted }),
        ...(data.isIgnored !== undefined && { isIgnored: data.isIgnored }),
        ...(data.wishlistedLocally !== undefined && { wishlistedLocally: data.wishlistedLocally }),
        // Set-if-null: keep the earliest captured date; never overwrite a stored value.
        ...(data.wishlistedAt !== undefined && {
          wishlistedAt: sql`COALESCE(${userGames.wishlistedAt}, ${data.wishlistedAt})`,
        }),
        ...(data.playtimeMinutes !== undefined && { playtimeMinutes: data.playtimeMinutes }),
        ...(data.playtimeRecentMinutes !== undefined && { playtimeRecentMinutes: data.playtimeRecentMinutes }),
        ...(data.lastPlayed !== undefined && { lastPlayed: data.lastPlayed }),
        ...(data.personalInterest !== undefined && { personalInterest: data.personalInterest }),
        ...(data.priceThreshold !== undefined && { priceThreshold: data.priceThreshold }),
        ...(data.notes !== undefined && { notes: data.notes }),
        updatedAt: now,
      },
    })
    .run();

  // Personal interest feeds the deal score's interest component. When the user
  // (re)rates it, refresh the stored snapshot score so deal-score sorts match
  // the live badge. A newly created row refreshes too: its automatic purchase
  // basis may differ from the basis a snapshot cached before the row existed
  // was scored on. Repeat syncs of existing rows skip this.
  if (isNewMembership || data.personalInterest !== undefined) recomputeLatestSnapshotDealScore(gameId);
}

export interface SetCompletionStatusResult {
  ok: boolean;
  reason?: string;
  state?: LifecycleState;
}

/**
 * Move an owned game to a new lifecycle status (issue #12), applying the
 * `startedAt`/`abandonedAt` side effects from the pure state machine. Rejects
 * transitions the state machine forbids (e.g. completed→abandoned) so callers
 * get a clear signal rather than a silently-wrong write. Creates the user_games
 * row if the game has never been tracked (an owned game marked straight to
 * 'playing').
 */
export function setCompletionStatus(
  gameId: number,
  status: CompletionStatus,
  userId: string,
): SetCompletionStatusResult {
  if (!isCompletionStatus(status)) return { ok: false, reason: 'invalid-status' };
  const db = getDb();
  const now = new Date().toISOString();

  const existing = db
    .select({
      completionStatus: userGames.completionStatus,
      startedAt: userGames.startedAt,
      abandonedAt: userGames.abandonedAt,
    })
    .from(userGames)
    .where(and(eq(userGames.gameId, gameId), eq(userGames.userId, userId)))
    .get();

  const prev: LifecycleState = {
    completionStatus: isCompletionStatus(existing?.completionStatus)
      ? existing!.completionStatus
      : 'unplayed',
    startedAt: existing?.startedAt ?? null,
    abandonedAt: existing?.abandonedAt ?? null,
  };

  if (!canTransition(prev.completionStatus, status)) {
    return { ok: false, reason: `illegal-transition:${prev.completionStatus}->${status}` };
  }

  const next = applyCompletionTransition(prev, status, now);

  db.insert(userGames)
    .values({
      userId,
      gameId,
      playtimeSource: NEW_MEMBERSHIP_PLAYTIME_PREFERENCE,
      isOwned: true,
      completionStatus: next.completionStatus,
      startedAt: next.startedAt,
      abandonedAt: next.abandonedAt,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [userGames.userId, userGames.gameId],
      set: {
        completionStatus: next.completionStatus,
        startedAt: next.startedAt,
        abandonedAt: next.abandonedAt,
        updatedAt: now,
      },
    })
    .run();

  if (!existing) recomputeLatestSnapshotDealScore(gameId);
  return { ok: true, state: next };
}

/**
 * Set (or clear, with `null`) a game's explicit Up-Next queue intent — the
 * user override that beats the derived bucket. Creates the row if needed.
 */
export function setBacklogState(
  gameId: number,
  state: BacklogState | null,
  userId: string,
): boolean {
  if (state !== null && !isBacklogState(state)) return false;
  const db = getDb();
  const now = new Date().toISOString();
  const isNewMembership = !hasUserGameRow(gameId, userId);
  db.insert(userGames)
    .values({
      userId,
      gameId,
      playtimeSource: NEW_MEMBERSHIP_PLAYTIME_PREFERENCE,
      isOwned: true,
      backlogState: state,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [userGames.userId, userGames.gameId],
      set: { backlogState: state, updatedAt: now },
    })
    .run();
  if (isNewMembership) recomputeLatestSnapshotDealScore(gameId);
  return true;
}

/**
 * Set (or clear, with `null`) a game's manual play priority (higher = sooner).
 */
export function setPriority(gameId: number, priority: number | null, userId: string): boolean {
  if (priority !== null && (!Number.isFinite(priority) || priority < 0)) return false;
  const db = getDb();
  const now = new Date().toISOString();
  const isNewMembership = !hasUserGameRow(gameId, userId);
  db.insert(userGames)
    .values({
      userId,
      gameId,
      playtimeSource: NEW_MEMBERSHIP_PLAYTIME_PREFERENCE,
      isOwned: true,
      priority,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [userGames.userId, userGames.gameId],
      set: { priority, updatedAt: now },
    })
    .run();
  if (isNewMembership) recomputeLatestSnapshotDealScore(gameId);
  return true;
}

/**
 * Returns gameIds for the given user where the user_games row currently has
 * isOwned=false (or no row at all). Used by library sync to detect ownership
 * transitions before the bulk upsert overwrites the prior state.
 */
export function getPreOwnershipState(
  gameIds: number[],
  userId: string,
): { wasOwned: boolean; wasWishlisted: boolean; gameId: number }[] {
  if (gameIds.length === 0) return [];
  const db = getDb();
  const rows = db
    .select({
      gameId: userGames.gameId,
      isOwned: userGames.isOwned,
      isWishlisted: userGames.isWishlisted,
      wishlistRemovedAt: userGames.wishlistRemovedAt,
    })
    .from(userGames)
    .where(and(
      eq(userGames.userId, userId),
      inArray(userGames.gameId, gameIds),
    ))
    .all();
  return rows.map((r) => ({
    gameId: r.gameId,
    wasOwned: r.isOwned ?? false,
    wasWishlisted: (r.isWishlisted ?? false) && r.wishlistRemovedAt == null,
  }));
}

/**
 * Cascade for ownership transitions (false → true). Steam is the source of
 * truth for ownership, so once a wishlisted game shows up in the library:
 *   - any active price alerts are deactivated (you own it, no reason to keep notifying)
 *   - it's removed from the wishlist (you don't wishlist what you own)
 *
 * Caller passes the set of gameIds that just transitioned; runs in a single
 * transaction with the library upserts (caller is responsible for the txn).
 */
export function cascadePurchaseCleanup(gameIds: number[], userId: string): void {
  if (gameIds.length === 0) return;
  const db = getDb();
  const now = new Date().toISOString();

  db.update(priceAlerts)
    .set({ isActive: false })
    .where(and(
      eq(priceAlerts.userId, userId),
      eq(priceAlerts.isActive, true),
      inArray(priceAlerts.gameId, gameIds),
    ))
    .run();

  db.update(userGames)
    .set({
      isWishlisted: false,
      isWatchlisted: false,
      wishlistedLocally: false,
      wishlistRemovedAt: now,
      updatedAt: now,
    })
    .where(and(
      eq(userGames.userId, userId),
      inArray(userGames.gameId, gameIds),
    ))
    .run();
}

/**
 * Fraction of the currently-owned library that a single reconcile run is allowed
 * to unmark. A run that would unown MORE than this is treated as a truncated /
 * globally-wrong owned set and refused wholesale — this is the last-line
 * defense-in-depth for the one destructive mass-write path in the sync (a wrong
 * fire is worse than leaving stale ownership one extra cycle).
 */
export const RECONCILE_MAX_UNOWN_FRACTION = 0.5;

/**
 * Reconcile ownership after a library sync: any game the user currently owns
 * that is ABSENT from the freshly-synced owned set is set `isOwned=false`
 * (refund, revoked license, family-share change). `ownedGameIds` is the set of
 * gameIds confirmed owned by THIS sync run.
 *
 * CALLER GUARD (load-bearing): only call this for a genuine, successful,
 * PROVABLY-COMPLETE, NON-EMPTY owned response from a run that completed (not
 * cancelled). A transient empty/failed response, OR a truncated-but-successful
 * one, must never reach here — otherwise the missing games get wrongly unowned.
 * See syncLibrary for the completeness (game_count) + non-empty + not-cancelled
 * gates.
 *
 * TWO internal safety nets on top of the caller's gates:
 *   1. an empty confirmed set (`ownedGameIds` == []) is never trusted as "you
 *      own nothing" — refuse to unmark anything;
 *   2. a SANITY CAP (RECONCILE_MAX_UNOWN_FRACTION) refuses any run that would
 *      unown more than half the current library — catches an internally-
 *      consistent but globally-wrong owned set (e.g. Steam's game_count itself
 *      truncated low) that the caller's completeness check can't detect.
 *
 * Diffs currently-owned rows against the confirmed set in JS and unmarks only
 * the absent ones (batched by 500 like getExistingGamesByAppIds — avoids a giant
 * NOT IN and its SQLite variable-limit hazard). Returns the count unmarked (0 if
 * a safety net skipped the run). Pure synchronous DB writes — safe inside the
 * syncLibrary transaction.
 */
export function reconcileOwnership(ownedGameIds: number[], userId: string): number {
  // Safety net 1: an empty confirmed set is never trusted to mean "you own
  // nothing" — refuse to unmark anything. Callers must still gate on a genuine,
  // provably-complete, non-empty owned response (see syncLibrary).
  if (ownedGameIds.length === 0) return 0;

  const db = getDb();
  const ownedSet = new Set(ownedGameIds);
  const currentlyOwned = db
    .select({ gameId: userGames.gameId })
    .from(userGames)
    .where(and(eq(userGames.userId, userId), eq(userGames.isOwned, true)))
    .all()
    .map((r) => r.gameId);
  const toUnown = currentlyOwned.filter((id) => !ownedSet.has(id));
  if (toUnown.length === 0) return 0;

  // Safety net 2: sanity cap. Refuse a run that would unown more than half the
  // current library — a legitimate mass-refund at that scale is vanishingly rare
  // versus a truncated owned set, so we skip loudly rather than mass-delete.
  if (toUnown.length > currentlyOwned.length * RECONCILE_MAX_UNOWN_FRACTION) {
    console.warn(
      `[reconcileOwnership] Refusing to unmark ${toUnown.length}/${currentlyOwned.length} owned games ` +
      `(> ${RECONCILE_MAX_UNOWN_FRACTION * 100}% of the library) — likely a truncated owned set; skipping`,
    );
    return 0;
  }

  const now = new Date().toISOString();
  for (let i = 0; i < toUnown.length; i += 500) {
    const batch = toUnown.slice(i, i + 500);
    db.update(userGames)
      .set({ isOwned: false, updatedAt: now })
      .where(and(eq(userGames.userId, userId), inArray(userGames.gameId, batch)))
      .run();
  }
  return toUnown.length;
}

/**
 * The shared condition for reads of stored prices: the row was fetched with the link
 * (IsThereAnyDeal id) its game has now, or carries no link because it is older than that
 * column. A price of an earlier link belongs to another entry, so it counts for nothing.
 * `row` is the alias of the price_snapshots row.
 */
export function currentLinkSql(row: SQL): SQL {
  return sql`(${row}.fetched_itad_id IS NULL
        OR ${row}.fetched_itad_id = (SELECT link.itad_game_id FROM games link WHERE link.id = ${row}.game_id))`;
}

/**
 * The latest-price order over `ps_pick`: newest snapshot_date, then newest
 * observed_at (NULL backfill last), then lowest price_current, then highest id.
 * Shared by latestSnapshotIdSql and previousSnapshotIdSql so they cannot drift.
 */
const LATEST_PRICE_ORDER = sql`ps_pick.snapshot_date DESC,
             ps_pick.observed_at IS NULL ASC,
             ps_pick.observed_at DESC,
             ps_pick.price_current ASC,
             ps_pick.id DESC`;

/**
 * Id of the one price_snapshots row that is the latest price for `gameIdExpr`.
 *
 * Order: newest snapshot_date, then newest observed_at (NULL backfill last),
 * then lowest price_current, then highest id. `asOf` (YYYY-MM-DD, inclusive)
 * keeps only rows on or before that date. `createdAtOrBefore` keeps only rows
 * whose created_at is at or before that stamp (the existence clock; the column
 * changes only when a price of the current link replaces one of an earlier link).
 * Rows of an earlier link are left out (currentLinkSql). No qualifying row yields
 * no id — never a row from another game or date.
 *
 * Correlate `gameIdExpr` to a game (a games row or a bound id), never to a
 * scanned price_snapshots row: the pick reads and sorts the game's whole
 * history, so there it repeats for every price row of that game, and the
 * synchronous driver blocks the whole app meanwhile. To read many games' latest
 * rows, filter with latestSnapshotIdsSql.
 */
export function latestSnapshotIdSql(
  gameIdExpr: SQLWrapper,
  asOf?: SQLWrapper | string,
  createdAtOrBefore?: SQLWrapper,
): SQL {
  // Notification stamps are ISO (`T`…`Z`); created_at is SQLite datetime.
  // A raw string compare treats `T` as after space, so every same-day row
  // would look like it already existed. Normalize before comparing.
  const createdBound =
    createdAtOrBefore === undefined
      ? sql``
      : sql` AND ps_pick.created_at <= strftime('%Y-%m-%d %H:%M:%S', replace(substr(${createdAtOrBefore}, 1, 19), 'T', ' '))`;
  // Every date is after ''. The bound keeps SQLite on the (game_id, snapshot_date) index, so
  // the pick stops at the newest day; with only the link condition it sorts the whole history.
  const where =
    asOf === undefined
      ? sql`ps_pick.game_id = ${gameIdExpr} AND ps_pick.snapshot_date > ''${createdBound}`
      : sql`ps_pick.game_id = ${gameIdExpr} AND ps_pick.snapshot_date <= ${asOf}${createdBound}`;
  return sql`(
    SELECT ps_pick.id FROM price_snapshots ps_pick
    WHERE ${where}
      AND ${currentLinkSql(sql`ps_pick`)}
    ORDER BY ${LATEST_PRICE_ORDER}
    LIMIT 1
  )`;
}

/**
 * List of latest-price row ids, for `price_snapshots.id IN (...)`: one pick per
 * game, for `gameIds` or for every game when omitted.
 */
function latestSnapshotIdsSql(gameIds?: number[]): SQL {
  const where = gameIds === undefined ? sql`` : sql` WHERE ${inArray(sql`g.id`, gameIds)}`;
  return sql`(SELECT ${latestSnapshotIdSql(sql`g.id`)} FROM games g${where})`;
}

/**
 * Id of the new-all-time-low baseline for `gameIdExpr`.
 *
 * Prefer the latest-price row dated before `currentDateExpr` among rows with
 * a known (non-NULL) historical low. A known earlier-date low always wins over
 * a same-day row, which keeps an unannounced same-day low eligible after a
 * store change. A NULL historical low (ITAD reported the low in another
 * currency, or a backfill row) is no baseline, so it is skipped rather than
 * allowed to hide a known low. Only when no earlier-date row has a known low
 * does the pick fall back to the latest same-date row with a known historical
 * low and observed_at strictly earlier than `currentObservedAtExpr`. NULL or
 * equal/later observation times never qualify for that fallback. No
 * qualifying row yields no id.
 */
export function previousSnapshotIdSql(
  gameIdExpr: SQLWrapper,
  currentDateExpr: SQLWrapper,
  currentObservedAtExpr: SQLWrapper,
): SQL {
  return sql`COALESCE(
    (SELECT ps_pick.id FROM price_snapshots ps_pick
    WHERE ps_pick.game_id = ${gameIdExpr}
      AND ps_pick.snapshot_date <= date(${currentDateExpr}, '-1 day')
      AND ps_pick.historical_low_price IS NOT NULL
    ORDER BY ${LATEST_PRICE_ORDER}
    LIMIT 1
    ),
    (SELECT ps_pick.id FROM price_snapshots ps_pick
    WHERE ps_pick.game_id = ${gameIdExpr}
      AND ps_pick.snapshot_date = ${currentDateExpr}
      AND ps_pick.observed_at < ${currentObservedAtExpr}
      AND ps_pick.historical_low_price IS NOT NULL
    ORDER BY ${LATEST_PRICE_ORDER}
    LIMIT 1
    )
  )`;
}

/**
 * Prefer the immutable price announced by an individual alert. Legacy stamps
 * have no stored price; retain their snapshot-at-notification reconstruction.
 */
export function notifiedLowPriceSql(
  gameIdExpr: SQLWrapper,
  lastNotifiedAtExpr: SQLWrapper,
  notifiedPriceExpr: SQLWrapper,
): SQL {
  return sql`COALESCE(${notifiedPriceExpr}, (
    SELECT ps_note.price_current FROM price_snapshots ps_note
    WHERE ps_note.id = ${latestSnapshotIdSql(gameIdExpr, undefined, lastNotifiedAtExpr)}
  ))`;
}

/**
 * SQL form of the stale-price rule in price-age.ts: true when a snapshot is no
 * more than STALE_PRICE_HOURS old at `now`. Age runs from observed_at when set,
 * else from the end of snapshot_date (YYYY-MM-DD, UTC). An age SQLite cannot
 * compute (unparseable stamp or date) yields NULL, which a WHERE clause treats
 * as false, so an unknown age fails closed. queries.stale-price.test.ts checks
 * this agrees with isStalePrice.
 */
export function freshPriceSql(observedAtExpr: SQLWrapper, snapshotDateExpr: SQLWrapper, now: Date): SQL {
  const cutoff = new Date(now.getTime() - STALE_PRICE_HOURS * 60 * 60 * 1000).toISOString();
  return sql`(julianday(
    CASE
      WHEN ${observedAtExpr} IS NOT NULL AND ${observedAtExpr} <> '' THEN ${observedAtExpr}
      WHEN ${snapshotDateExpr} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' THEN date(${snapshotDateExpr}, '+1 day')
    END
  ) >= julianday(${cutoff}))`;
}

/**
 * Capture a price-paid *suggestion* for newly-purchased games (Phase 3).
 *
 * Called at wishlist→owned detection (see syncLibrary) for the games that just
 * flipped. For each game with no recorded price yet, estimate what the user
 * likely paid from the *last tracked price* — the shared latest-price row.
 * All snapshots are USD (BASE_CURRENCY
 * ingest filter), so no conversion. This is only ever a suggestion: it's written
 * to `pricePaidSuggested`, never to `pricePaid`, and becomes the real price only
 * on an explicit user confirm.
 *
 * Honest boundary: a game with no snapshot (never wishlisted long enough to be
 * price-synced, or owned before Hoard) gets no suggestion — we don't fabricate a
 * number. Returns the rows it actually set so the caller can notify.
 *
 * Pure synchronous DB writes — safe to call inside the syncLibrary transaction.
 */
export function capturePricePaidSuggestions(
  gameIds: number[],
  userId: string,
): { gameId: number; title: string; suggested: number; asOf: string }[] {
  if (gameIds.length === 0) return [];
  const db = getDb();
  const now = new Date().toISOString();
  const captured: { gameId: number; title: string; suggested: number; asOf: string }[] = [];

  for (const gameId of gameIds) {
    // Never clobber a price the user already recorded.
    const ug = db
      .select({ pricePaid: userGames.pricePaid, title: games.title })
      .from(userGames)
      .innerJoin(games, eq(games.id, userGames.gameId))
      .where(and(eq(userGames.gameId, gameId), eq(userGames.userId, userId)))
      .get();
    if (!ug || ug.pricePaid != null) continue;

    // Shared latest-price row. No snapshot ⇒ no suggestion (the honest boundary).
    const snap = db
      .select({
        priceCurrent: priceSnapshots.priceCurrent,
        snapshotDate: priceSnapshots.snapshotDate,
      })
      .from(priceSnapshots)
      .where(sql`${priceSnapshots.id} = ${latestSnapshotIdSql(sql`${gameId}`)}`)
      .get();
    // No snapshot, or a free/$0 price → no suggestion (a "you paid $0" prompt is
    // meaningless; mirrors how the money lens treats free games).
    if (!snap || snap.priceCurrent == null || snap.priceCurrent <= 0) continue;

    db.update(userGames)
      .set({
        pricePaidSuggested: snap.priceCurrent,
        // Clear any stale dismissal so a fresh purchase re-surfaces the estimate.
        pricePaidSuggestionDismissedAt: null,
        updatedAt: now,
      })
      .where(and(eq(userGames.gameId, gameId), eq(userGames.userId, userId)))
      .run();

    captured.push({ gameId, title: ug.title, suggested: snap.priceCurrent, asOf: snap.snapshotDate });
  }

  return captured;
}

/**
 * Record the purchase-detection date as a *suggested* purchase date for games
 * the library sync just saw become owned (wishlist→owned, or a net-new owned
 * add). The date (YYYY-MM-DD, default today in UTC) only prefills the confirm
 * step beside the price; it is never read as a purchase date, and it becomes
 * `purchasedAt` only when the user confirms it.
 *
 * A game whose purchase date is already confirmed (`purchasedAt` set) is left
 * untouched, so a resync can never move a date the user gave. Returns the
 * number of rows that got a suggestion.
 *
 * Pure synchronous DB writes — safe to call inside the syncLibrary transaction.
 */
export function capturePurchaseDateSuggestions(
  gameIds: number[],
  userId: string,
  detectedOn: string = new Date().toISOString().slice(0, 10),
): number {
  if (gameIds.length === 0) return 0;
  const db = getDb();
  const now = new Date().toISOString();
  let suggested = 0;
  for (let i = 0; i < gameIds.length; i += 500) {
    const batch = gameIds.slice(i, i + 500);
    const result = db
      .update(userGames)
      .set({ purchasedAtSuggested: detectedOn, updatedAt: now })
      .where(
        and(
          eq(userGames.userId, userId),
          inArray(userGames.gameId, batch),
          sql`${userGames.purchasedAt} IS NULL`,
        ),
      )
      .run();
    suggested += result.changes;
  }
  return suggested;
}

// ============================================
// Price-paid suggestion: bulk confirm/adjust (backlog UI)
//
// Companion to capturePricePaidSuggestions above and the per-game confirm/adjust
// prompt (PATCH /api/games/:id, see updateUserGame). That single-game path already
// writes pricePaidSuggested → pricePaid on explicit confirm; these two functions
// add the BULK counterpart for the backlog of games still awaiting a decision.
// ============================================

export interface PendingPriceSuggestion {
  gameId: number;
  title: string;
  headerImageUrl: string | null;
  pricePaidSuggested: number;
  /**
   * Confirmed purchase date (YYYY-MM-DD) already saved, often before the price
   * arrived. The confirm list prefills this ahead of the detected date. Null = none.
   */
  purchasedAt: string | null;
  /** Detected purchase date (YYYY-MM-DD) to prefill when nothing is confirmed; null = none detected. */
  purchasedAtSuggested: string | null;
}

/**
 * List every CURRENTLY-OWNED game with an unconfirmed, un-dismissed price-paid
 * suggestion. Mirrors the pending predicate `getEnrichedGame`'s
 * `hasPricePaidSuggestion` flag uses (pricePaid IS NULL AND pricePaidSuggested IS
 * NOT NULL AND not dismissed), plus an `isOwned` guard so a suggestion left over
 * from a game whose ownership was later revoked (refund, Steam Family Sharing
 * change) can't linger here presented as owned. The page renders every row as an
 * owned-library game, so the list must actually be scoped to owned games. Powers
 * the bulk-confirm UI.
 */
export function getPendingPricePaidSuggestions(userId: string): PendingPriceSuggestion[] {
  const db = getDb();
  const rows = db
    .select({
      gameId: userGames.gameId,
      title: games.title,
      headerImageUrl: games.headerImageUrl,
      pricePaidSuggested: userGames.pricePaidSuggested,
      purchasedAt: userGames.purchasedAt,
      purchasedAtSuggested: userGames.purchasedAtSuggested,
    })
    .from(userGames)
    .innerJoin(games, eq(games.id, userGames.gameId))
    .where(
      and(
        eq(userGames.userId, userId),
        eq(userGames.isOwned, true),
        sql`${userGames.pricePaid} IS NULL`,
        sql`${userGames.pricePaidSuggested} IS NOT NULL`,
        sql`${userGames.pricePaidSuggestionDismissedAt} IS NULL`,
      ),
    )
    .orderBy(desc(userGames.updatedAt))
    .all();

  return rows.map((r) => ({
    gameId: r.gameId,
    title: r.title,
    headerImageUrl: r.headerImageUrl,
    pricePaidSuggested: r.pricePaidSuggested as number,
    purchasedAt: r.purchasedAt ?? null,
    purchasedAtSuggested: r.purchasedAtSuggested ?? null,
  }));
}

/**
 * Whether the price-paid *suggestion* feature is enabled. Mirrors the exact read
 * used by the sync capture (src/lib/sync/library.ts) and the settings UI
 * (src/app/settings/alerts/page.tsx): the feature defaults ON, and only an
 * explicit 'false' turns it off. When off, the sync stops capturing NEW
 * suggestions — but rows captured while it was on persist in the DB, so every
 * READ surface must gate on this too or it would keep exposing the feature the
 * user asked to turn off.
 */
export function arePricePaidSuggestionsEnabled(): boolean {
  return getSetting('price_paid_suggestions_enabled') !== 'false';
}

/**
 * The pending price-paid backlog, gated on the feature toggle. Returns [] when
 * suggestions are disabled so both the /library banner and the
 * /library/pending-prices page hide the feature entirely — the "turn the whole
 * feature off" promise of the setting. Existing suggestion rows are NOT deleted;
 * they simply aren't surfaced while the feature is off, and reappear if it's
 * re-enabled. Identical to getPendingPricePaidSuggestions when enabled.
 */
export function getPendingPricePaidSuggestionsIfEnabled(userId: string): PendingPriceSuggestion[] {
  if (!arePricePaidSuggestionsEnabled()) return [];
  return getPendingPricePaidSuggestions(userId);
}

export interface BulkConfirmEntry {
  gameId: number;
  /** User-adjusted amount to write instead of the stored suggestion ("adjust"). Omit to accept as-is. */
  value?: number;
  /**
   * Purchase date the user confirmed beside the price (YYYY-MM-DD), or null for
   * unknown. Omit to leave the stored purchase date untouched — the detected
   * suggestion is never written unless the caller sends it here.
   */
  purchasedAt?: string | null;
}

export interface BulkConfirmResult {
  /** gameIds whose pricePaid was written by this call. */
  applied: number[];
  /** gameIds left untouched — already confirmed/manually priced, or dismissed. */
  skipped: number[];
}

/**
 * Bulk-apply price-paid suggestions — the "accept-all / accept-selected / adjust
 * individually" backlog action. For each entry, writes either the caller-supplied
 * `value` (adjust) or the row's own stored `pricePaidSuggested` (accept) into
 * `pricePaid`, exactly like the single-game PATCH does, and clears
 * `pricePaidSuggested` the same way (see updateUserGame) so a confirmed game can
 * never re-surface as pending.
 *
 * Every entry is re-checked against the SAME "pending" predicate as
 * getPendingPricePaidSuggestions at write time (not just whatever the caller
 * believed was pending when it built the request), so:
 *   - a game whose pricePaid is already set — confirmed by an earlier call in this
 *     same batch, confirmed previously, or manually entered through any other path
 *     — is skipped, never overwritten. This is what keeps a manual pricePaid safe
 *     from being clobbered by a bulk accept-all, and what makes re-running the
 *     same bulk request on an already-applied game a no-op instead of a
 *     double-apply.
 *   - a game that is no longer owned (refund / Family Sharing change since the
 *     suggestion was captured) is skipped — we won't record a purchase price for
 *     a game that isn't in the library, matching the list query's `isOwned` guard.
 *   - a dismissed suggestion is skipped too, so a stale client-side list can't
 *     resurrect a "not now".
 *   - an unknown gameId (no user_games row) is skipped.
 *
 * The purchase date follows the same rule as the single-game PATCH: it is written
 * only when the entry names it (`purchasedAt`, a date or null), which also clears
 * the detected-date suggestion. An entry without it leaves `purchasedAt` as it was.
 *
 * Pure synchronous DB writes; no external calls.
 */
export function bulkConfirmPricePaidSuggestions(
  entries: BulkConfirmEntry[],
  userId: string,
): BulkConfirmResult {
  const db = getDb();
  const now = new Date().toISOString();
  const applied: number[] = [];
  const skipped: number[] = [];

  for (const { gameId, value, purchasedAt } of entries) {
    const ug = db
      .select({
        isOwned: userGames.isOwned,
        pricePaid: userGames.pricePaid,
        pricePaidSuggested: userGames.pricePaidSuggested,
        pricePaidSuggestionDismissedAt: userGames.pricePaidSuggestionDismissedAt,
      })
      .from(userGames)
      .where(and(eq(userGames.gameId, gameId), eq(userGames.userId, userId)))
      .get();

    const isPending =
      !!ug &&
      ug.isOwned === true &&
      ug.pricePaid == null &&
      ug.pricePaidSuggested != null &&
      ug.pricePaidSuggestionDismissedAt == null;

    if (!isPending) {
      skipped.push(gameId);
      continue;
    }

    const finalValue = value !== undefined ? value : (ug.pricePaidSuggested as number);
    if (!Number.isFinite(finalValue) || finalValue < 0) {
      skipped.push(gameId);
      continue;
    }

    // Guard the write itself with the same "pending" predicate that gated the
    // read above, so the UPDATE is self-contained: even if the two statements
    // above were ever separated by a yield point (a future async DB driver, a
    // multi-process deployment, etc.), the write can never apply to a row that
    // stopped being pending in between. `changes` (not just the pre-read) is
    // what decides applied vs skipped, so a 0-row update — the guard tripping —
    // degrades to a skip instead of silently reporting success.
    const writeResult = db
      .update(userGames)
      .set({
        pricePaid: finalValue,
        pricePaidAt: now,
        pricePaidSuggested: null,
        ...(purchasedAt !== undefined && { purchasedAt, purchasedAtSuggested: null }),
        updatedAt: now,
      })
      .where(
        and(
          eq(userGames.gameId, gameId),
          eq(userGames.userId, userId),
          eq(userGames.isOwned, true),
          sql`${userGames.pricePaid} IS NULL`,
          sql`${userGames.pricePaidSuggested} IS NOT NULL`,
          sql`${userGames.pricePaidSuggestionDismissedAt} IS NULL`,
        ),
      )
      .run();

    if (writeResult.changes > 0) {
      applied.push(gameId);
    } else {
      skipped.push(gameId);
    }
  }

  return { applied, skipped };
}

export function upsertTags(gameId: number, tagNames: string[], type: string): void {
  const db = getDb();
  const sqlite = db.$client;

  const runUpserts = sqlite.transaction(() => {
    for (const name of tagNames) {
      // Upsert the tag itself
      const tag = db
        .insert(tags)
        .values({ name, type })
        .onConflictDoUpdate({
          target: [tags.name, tags.type],
          set: { name }, // no-op update to get the returning id
        })
        .returning({ id: tags.id })
        .get();

      // Upsert the game-tag association
      db.insert(gameTags)
        .values({ gameId, tagId: tag.id })
        .onConflictDoNothing()
        .run();
    }
  });
  runUpserts();
}

// ============================================
// Game Queries
// ============================================

function computeDataCompleteness(
  reviewScore: number | null,
  hltbMain: number | null
): 'full' | 'partial' | 'minimal' {
  const hasReviews = reviewScore != null;
  const hasHltb = hltbMain != null && hltbMain > 0;
  if (hasReviews && hasHltb) return 'full';
  if (hasReviews || hasHltb) return 'partial';
  return 'minimal';
}

/**
 * What a row dated before `beforeDateExpr` must be to count as an earlier price of the
 * game: of the current link, in USD, and not a temporary free row (price 0, regular
 * above 0). The same rows the price-recurrence rule (src/lib/scoring/priceRecurrence.ts)
 * keeps.
 */
function usableEarlierRowSql(gameIdExpr: SQLWrapper, beforeDateExpr: SQLWrapper): SQL {
  return sql`ps_prior.game_id = ${gameIdExpr}
      AND ps_prior.snapshot_date < ${beforeDateExpr}
      AND COALESCE(ps_prior.currency, 'USD') = 'USD'
      AND NOT (ps_prior.price_current = 0 AND ps_prior.price_regular > 0)
      AND ${currentLinkSql(sql`ps_prior`)}`;
}

/** No usable earlier row for the game at or under `priceExpr`. */
export function noEarlierRowAtOrUnderSql(
  gameIdExpr: SQLWrapper,
  beforeDateExpr: SQLWrapper,
  priceExpr: SQLWrapper,
): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM price_snapshots ps_prior
    WHERE ps_prior.price_current <= ${priceExpr}
      AND ${usableEarlierRowSql(gameIdExpr, beforeDateExpr)}
  )`;
}

/**
 * The new-atls predicate: the game has a usable price from an earlier day, and none of
 * them is at or under `priceExpr`. One price alone is never a new low, so a newly
 * followed game, or one whose link was replaced, has none on its first day. That makes
 * the view agree with the price-recurrence rule's `new` verdict, which calls such a
 * price `first-recorded`. The one copy: the new-atls filter, sort and hit date, and the
 * activity feed's new-low events (getRecentAtlEvents), all go through it.
 */
export function newLowSql(gameIdExpr: SQLWrapper, beforeDateExpr: SQLWrapper, priceExpr: SQLWrapper): SQL {
  return sql`${noEarlierRowAtOrUnderSql(gameIdExpr, beforeDateExpr, priceExpr)}
        AND EXISTS (
          SELECT 1 FROM price_snapshots ps_prior
          WHERE ${usableEarlierRowSql(gameIdExpr, beforeDateExpr)}
        )`;
}

/**
 * Build the WHERE conditions for game queries from a GameFilters object.
 * Shared by getEnrichedGames, countGames, and any future query variants.
 */
function buildGameFilterConditions(filters: GameFilters, userId: string): SQL[] {
  const conditions: SQL[] = [eq(userGames.userId, userId)];

  if (filters.view === 'library' || filters.owned === true) {
    conditions.push(eq(userGames.isOwned, true));
  }
  if (filters.view === 'wishlist') {
    conditions.push(eq(userGames.isWishlisted, true));
    conditions.push(sql`${userGames.wishlistRemovedAt} IS NULL`);
  }
  if (filters.view === 'watchlist') {
    conditions.push(eq(userGames.isWatchlisted, true));
  }
  if (filters.view === 'recent-deals') {
    // Surface games where any snapshot in the last N days was at the all-time low.
    // No wishlist/library/watchlist scope — anything we've tracked qualifies.
    const days = Math.floor(filters.daysBack && filters.daysBack > 0 ? filters.daysBack : 30);
    conditions.push(sql`EXISTS (
      SELECT 1 FROM price_snapshots ps_atl
      WHERE ps_atl.game_id = ${games.id}
        AND ps_atl.is_historical_low = 1
        AND ps_atl.snapshot_date >= date('now', '-' || ${days} || ' days')
        AND ${currentLinkSql(sql`ps_atl`)}
    )`);
  }
  if (filters.view === 'new-atls') {
    // Games whose FIRST-EVER hit at the current ATL price falls within the window.
    // "First-ever" means there are earlier prices and none is equal to or lower than this one.
    const days = Math.floor(filters.daysBack && filters.daysBack > 0 ? filters.daysBack : 14);
    conditions.push(sql`EXISTS (
      SELECT 1 FROM price_snapshots ps_atl
      WHERE ps_atl.game_id = ${games.id}
        AND ps_atl.is_historical_low = 1
        AND ps_atl.snapshot_date >= date('now', '-' || ${days} || ' days')
        AND ${currentLinkSql(sql`ps_atl`)}
        AND ${newLowSql(sql`ps_atl.game_id`, sql`ps_atl.snapshot_date`, sql`ps_atl.price_current`)}
    )`);
  }
  if (filters.view === 'deepest-discounts') {
    // Wishlisted (not owned) games sorted by latest discount %.
    conditions.push(eq(userGames.isWishlisted, true));
    conditions.push(sql`${userGames.wishlistRemovedAt} IS NULL`);
    conditions.push(sql`(${userGames.isOwned} IS NULL OR ${userGames.isOwned} = 0)`);
    conditions.push(sql`EXISTS (
      SELECT 1 FROM price_snapshots ps
      WHERE ps.game_id = ${games.id}
        AND ps.id = ${latestSnapshotIdSql(games.id)}
        AND ps.discount_percent > 0
    )`);
  }
  if (filters.view === 'heating-up') {
    // Wishlisted (not owned) games whose current price is at least 15% below
    // the average of the last 90 days (a meaningful step beyond the baseline).
    conditions.push(eq(userGames.isWishlisted, true));
    conditions.push(sql`${userGames.wishlistRemovedAt} IS NULL`);
    conditions.push(sql`(${userGames.isOwned} IS NULL OR ${userGames.isOwned} = 0)`);
    conditions.push(sql`EXISTS (
      SELECT 1 FROM price_snapshots ps_latest
      WHERE ps_latest.game_id = ${games.id}
        AND ps_latest.id = ${latestSnapshotIdSql(games.id)}
        AND (
          SELECT AVG(ps_avg.price_current) FROM price_snapshots ps_avg
          WHERE ps_avg.game_id = ${games.id}
            AND ps_avg.snapshot_date >= date('now', '-90 days')
        ) IS NOT NULL
        AND ps_latest.price_current <= 0.85 * (
          SELECT AVG(ps_avg.price_current) FROM price_snapshots ps_avg
          WHERE ps_avg.game_id = ${games.id}
            AND ps_avg.snapshot_date >= date('now', '-90 days')
        )
    )`);
  }

  if (filters.excludeGameIds && filters.excludeGameIds.length > 0) {
    conditions.push(sql`${games.id} NOT IN (${sql.join(filters.excludeGameIds.map((id) => sql`${id}`), sql`, `)})`);
  }

  if (filters.search) {
    conditions.push(like(games.title, `%${filters.search}%`));
  }

  if (filters.coop === true) {
    conditions.push(sql`${games.isCoop} = 1`);
  } else if (filters.coop === false) {
    conditions.push(sql`(${games.isCoop} IS NULL OR ${games.isCoop} = 0)`);
  }

  if (filters.multiplayer === true) {
    conditions.push(sql`${games.isMultiplayer} = 1`);
  } else if (filters.multiplayer === false) {
    conditions.push(sql`(${games.isMultiplayer} IS NULL OR ${games.isMultiplayer} = 0)`);
  }

  if (filters.minReview !== undefined) {
    if (filters.strictFilters) {
      conditions.push(sql`${games.reviewScore} IS NOT NULL AND ${games.reviewScore} >= ${filters.minReview}`);
    } else {
      conditions.push(sql`(${games.reviewScore} IS NULL OR ${games.reviewScore} >= ${filters.minReview})`);
    }
  }

  if (filters.maxReviewCount !== undefined) {
    conditions.push(sql`${games.reviewCount} IS NOT NULL AND ${games.reviewCount} <= ${filters.maxReviewCount}`);
  }

  if (filters.maxHours !== undefined) {
    if (filters.strictFilters) {
      conditions.push(sql`${games.hltbMain} IS NOT NULL AND ${games.hltbMain} <= ${filters.maxHours}`);
    } else {
      conditions.push(sql`(${games.hltbMain} IS NULL OR ${games.hltbMain} <= ${filters.maxHours})`);
    }
  }

  if (filters.minHours !== undefined) {
    conditions.push(sql`${games.hltbMain} IS NOT NULL AND ${games.hltbMain} >= ${filters.minHours}`);
  }

  if (filters.played === true) {
    conditions.push(sql`${userGames.playtimeMinutes} > 0`);
  } else if (filters.played === false) {
    conditions.push(sql`(${userGames.playtimeMinutes} IS NULL OR ${userGames.playtimeMinutes} = 0)`);
  }

  // Value Received: rated vs unrated (owned library) — a plain column check on the
  // user's post-play enjoyment rating, no scoring involved.
  if (filters.rated === true) {
    conditions.push(sql`${userGames.enjoymentRating} IS NOT NULL`);
  } else if (filters.rated === false) {
    conditions.push(sql`${userGames.enjoymentRating} IS NULL`);
  }

  if (filters.playtimeStatus === 'unplayed') {
    conditions.push(sql`(${userGames.playtimeMinutes} IS NULL OR ${userGames.playtimeMinutes} = 0)`);
  } else if (filters.playtimeStatus === 'underplayed') {
    conditions.push(sql`${userGames.playtimeMinutes} > 0 AND ${userGames.playtimeMinutes} < 60`);
  } else if (filters.playtimeStatus === 'backlog') {
    const thresholdPct = getBacklogThreshold() / 100.0;
    conditions.push(sql`(
      ${userGames.playtimeMinutes} IS NULL
      OR ${userGames.playtimeMinutes} = 0
      OR (
        ${games.hltbMain} IS NOT NULL AND ${games.hltbMain} > 0
        AND (CAST(${userGames.playtimeMinutes} AS REAL) / 60.0) / ${games.hltbMain} < ${thresholdPct}
      )
      OR (
        (${games.hltbMain} IS NULL OR ${games.hltbMain} = 0)
        AND ${userGames.playtimeMinutes} < ${BACKLOG_FALLBACK_MINUTES}
      )
    )`);
  } else if (filters.playtimeStatus === 'play-again') {
    const completionPct = getPlayAgainCompletionPct() / 100.0;
    const dormantMonths = getPlayAgainDormantMonths();
    conditions.push(sql`(
      ${userGames.lastPlayed} IS NOT NULL
      AND ${userGames.lastPlayed} < datetime('now', '-' || ${dormantMonths} || ' months')
      AND (
        (
          ${games.hltbMain} IS NOT NULL AND ${games.hltbMain} > 0
          AND (CAST(${userGames.playtimeMinutes} AS REAL) / 60.0) / ${games.hltbMain} >= ${completionPct}
        )
        OR (
          (${games.hltbMain} IS NULL OR ${games.hltbMain} = 0)
          AND ${userGames.playtimeMinutes} >= ${PLAY_AGAIN_FALLBACK_HOURS * 60}
        )
      )
    )`);
  }

  // Done (is_ignored) games leave the play lists: always under backlog/play-again, and
  // under any playtime filter when the caller asks (the backlog page sets hideDone).
  if (filters.hideDone === true || filters.playtimeStatus === 'backlog' || filters.playtimeStatus === 'play-again') {
    conditions.push(sql`(${userGames.isIgnored} IS NULL OR ${userGames.isIgnored} = 0)`);
  }

  // Lifecycle (issue #12). A missing user_games row (or NULL status) is treated
  // as 'unplayed' so catalog games and never-tracked owned games pass naturally.
  if (filters.completionStatus !== undefined) {
    const wanted = Array.isArray(filters.completionStatus)
      ? filters.completionStatus
      : [filters.completionStatus];
    if (wanted.length > 0) {
      conditions.push(
        sql`COALESCE(${userGames.completionStatus}, 'unplayed') IN (${sql.join(
          wanted.map((s) => sql`${s}`),
          sql`, `,
        )})`,
      );
    }
  }
  if (filters.excludeFinished === true) {
    conditions.push(
      sql`COALESCE(${userGames.completionStatus}, 'unplayed') NOT IN ('beaten', 'completed', 'abandoned')`,
    );
  }

  if (filters.genres && filters.genres.length > 0) {
    conditions.push(
      sql`${games.id} IN (
        SELECT gt.game_id FROM game_tags gt
        INNER JOIN tags t ON gt.tag_id = t.id
        WHERE t.type = 'genre' AND t.name IN (${sql.join(filters.genres.map(g => sql`${g}`), sql`, `)})
      )`
    );
  }

  if (filters.excludeTags && filters.excludeTags.length > 0) {
    conditions.push(
      sql`${games.id} NOT IN (
        SELECT gt.game_id FROM game_tags gt
        INNER JOIN tags t ON gt.tag_id = t.id
        WHERE LOWER(t.name) IN (${sql.join(filters.excludeTags.map(t => sql`${t.toLowerCase()}`), sql`, `)})
      )`
    );
  }

  if (filters.maxPrice !== undefined) {
    conditions.push(
      sql`EXISTS (
        SELECT 1 FROM price_snapshots ps
        WHERE ps.game_id = ${games.id}
          AND ps.id = ${latestSnapshotIdSql(games.id)}
          AND ps.price_current <= ${filters.maxPrice}
      )`
    );
  } else if (filters.onSale === true) {
    conditions.push(
      sql`EXISTS (
        SELECT 1 FROM price_snapshots ps
        WHERE ps.game_id = ${games.id}
          AND ps.id = ${latestSnapshotIdSql(games.id)}
          AND ps.discount_percent > 0
      )`
    );
  }

  if (filters.minInterest !== undefined) {
    conditions.push(sql`${userGames.personalInterest} >= ${filters.minInterest}`);
  }

  return conditions;
}

// ============================================
// EnrichedGame enrichment helpers
// Shared by getEnrichedGames, getEnrichedGameById, and getUnreleasedWishlistGames
// so new EnrichedGame fields / scoring changes are edited in one place.
// ============================================

interface TagBucket {
  tags: string[];
  genres: string[];
}

/**
 * Fold a single game's tag rows into { tags, genres }. Non-genre tags (Steam
 * categories) are curated down to the decision-relevant set — see
 * `curateDisplayTags`.
 */
function groupTags(tagRows: { name: string; type: string }[]): TagBucket {
  const bucket: TagBucket = { tags: [], genres: [] };
  for (const t of tagRows) {
    if (t.type === 'genre') bucket.genres.push(t.name);
    else bucket.tags.push(t.name);
  }
  bucket.tags = curateDisplayTags(bucket.tags);
  return bucket;
}

/**
 * Fold multi-game tag rows into a per-gameId { tags, genres } map. Non-genre
 * tags are curated per game — see `curateDisplayTags`.
 */
function groupTagsByGame(
  tagRows: { gameId: number; name: string; type: string }[],
): Map<number, TagBucket> {
  const byGame = new Map<number, TagBucket>();
  for (const t of tagRows) {
    let bucket = byGame.get(t.gameId);
    if (!bucket) {
      bucket = { tags: [], genres: [] };
      byGame.set(t.gameId, bucket);
    }
    if (t.type === 'genre') bucket.genres.push(t.name);
    else bucket.tags.push(t.name);
  }
  for (const bucket of byGame.values()) {
    bucket.tags = curateDisplayTags(bucket.tags);
  }
  return byGame;
}

const EMPTY_TAG_BUCKET: TagBucket = { tags: [], genres: [] };

/** The games+userGames columns common to every EnrichedGame query. */
interface BaseEnrichedRow {
  id: number;
  steamAppId: number;
  title: string;
  source: string | null;
  headerImageUrl: string | null;
  releaseDate: string | null;
  developer: string | null;
  publisher: string | null;
  reviewScore: number | null;
  reviewCount: number | null;
  reviewDescription: string | null;
  hltbMain: number | null;
  hltbMainExtra: number | null;
  hltbCompletionist: number | null;
  steamPlaytimeMedian: number | null;
  steamPlaytimeSampleSize: number | null;
  hltbManual: boolean | null;
  playtimeSource: string | null;
  playtimeSourceChosenAt: string | null;
  isOwned: boolean | null;
  isWishlisted: boolean | null;
  isWatchlisted: boolean | null;
  isIgnored: boolean | null;
  wishlistedLocally: boolean | null;
  autoAlertDisabled: boolean | null;
  playtimeMinutes: number | null;
  personalInterest: number | null;
  lastPlayed: string | null;
  completionStatus: string | null;
  backlogState: string | null;
  priority: number | null;
  startedAt: string | null;
  abandonedAt: string | null;
  isCoop: boolean | null;
  isMultiplayer: boolean | null;
  isReleased: boolean | null;
  isEarlyAccess: boolean | null;
  reviewLastUpdated: string | null;
  hltbLastUpdated: string | null;
  metadataLastUpdated: string | null;
}

/** Map the shared base columns to an EnrichedGame. Callers layer on the
 *  view-specific fields (atlHitDate/dealBadge, description, snapshot, value-received). */
function mapBaseEnrichedGame(r: BaseEnrichedRow, bucket: TagBucket): EnrichedGame {
  return {
    id: r.id,
    steamAppId: r.steamAppId,
    title: r.title,
    source: r.source === 'lookup' ? 'lookup' : 'sync',
    headerImageUrl: r.headerImageUrl ?? undefined,
    releaseDate: r.releaseDate ?? undefined,
    developer: r.developer ?? undefined,
    publisher: r.publisher ?? undefined,
    reviewScore: r.reviewScore ?? undefined,
    reviewCount: r.reviewCount ?? undefined,
    reviewDescription: r.reviewDescription ?? undefined,
    hltbMain: r.hltbMain ?? undefined,
    hltbMainExtra: r.hltbMainExtra ?? undefined,
    hltbCompletionist: r.hltbCompletionist ?? undefined,
    steamPlaytimeMedian: r.steamPlaytimeMedian ?? undefined,
    steamPlaytimeSampleSize: r.steamPlaytimeSampleSize ?? undefined,
    hltbManual: r.hltbManual ?? undefined,
    // Normalized, not collapsed: 'auto' reaches the card and detail labels, and
    // no row (a lookup) reads as 'auto' — the basis joining would create.
    playtimeSource: normalizePlaytimePreference(r.playtimeSource),
    playtimeSourceChosenAt: r.playtimeSourceChosenAt ?? undefined,
    isOwned: r.isOwned ?? false,
    isWishlisted: r.isWishlisted ?? false,
    isWatchlisted: r.isWatchlisted ?? false,
    isIgnored: r.isIgnored ?? false,
    wishlistedLocally: r.wishlistedLocally ?? false,
    autoAlertDisabled: r.autoAlertDisabled ?? false,
    playtimeMinutes: r.playtimeMinutes ?? 0,
    personalInterest: r.personalInterest ?? 3,
    lastPlayed: r.lastPlayed ?? undefined,
    completionStatus: isCompletionStatus(r.completionStatus) ? r.completionStatus : 'unplayed',
    backlogState: isBacklogState(r.backlogState) ? r.backlogState : undefined,
    priority: r.priority ?? undefined,
    startedAt: r.startedAt ?? undefined,
    abandonedAt: r.abandonedAt ?? undefined,
    tags: bucket.tags,
    genres: bucket.genres,
    isCoop: r.isCoop ?? false,
    isMultiplayer: r.isMultiplayer ?? false,
    isReleased: r.isReleased ?? undefined,
    isEarlyAccess: r.isEarlyAccess ?? undefined,
    dataCompleteness: computeDataCompleteness(r.reviewScore, r.hltbMain),
    reviewLastUpdated: r.reviewLastUpdated ?? undefined,
    hltbLastUpdated: r.hltbLastUpdated ?? undefined,
    metadataLastUpdated: r.metadataLastUpdated ?? undefined,
  };
}

/** Apply the latest price snapshot's fields + a LIVE-recomputed deal score to a
 *  game (recompute, not the cached snapshot.dealScore, so list/detail badges stay
 *  consistent after weight changes). Mutates `game` in place. */
function applySnapshotToGame(
  game: EnrichedGame,
  snapshot: PriceSnapshotRow,
  scoreInputs: {
    reviewScore: number | null;
    hltbMain: number | null;
    hltbManual: boolean | null;
    steamPlaytimeMedian: number | null;
    steamPlaytimeSampleSize: number | null;
    playtimeSource: string | null;
    personalInterest: number | null;
  },
): void {
  game.currentPrice = snapshot.priceCurrent;
  game.regularPrice = snapshot.priceRegular;
  game.discountPercent = snapshot.discountPercent;
  game.historicalLow = snapshot.historicalLowPrice ?? undefined;
  game.isAtHistoricalLow = snapshot.isHistoricalLow;
  game.bestStore = snapshot.store;
  game.storeUrl = snapshot.url ?? undefined;
  game.priceLastUpdated = snapshot.snapshotDate;
  // Stale-price rule (price-age.ts): an old price is shown with its age.
  const now = new Date();
  const age = { snapshotDate: snapshot.snapshotDate, observedAt: snapshot.observedAt };
  game.priceAgeHours = priceAgeHours(age, now) ?? undefined;
  game.priceIsStale = isStalePrice(age, now);

  const offerIsPriced = snapshot.priceCurrent > 0;
  if (!game.isOwned || offerIsPriced) {
    const { weights, thresholds } = getScoringConfig();
    if (!game.isOwned) {
      const target = hoursToMeetValueTarget({
        currentPrice: snapshot.priceCurrent,
        reviewPercent: scoreInputs.reviewScore,
        thresholds,
      });
      game.valueTargetState = target.state;
      if (target.state === 'hours' && target.hours != null && target.hourlyTarget != null) {
        game.valueTargetHours = target.hours;
        game.valueTargetHourlyRate = target.hourlyTarget;
      }
    }
    if (offerIsPriced) {
      const score = calculateDealScore({
        currentPrice: snapshot.priceCurrent,
        regularPrice: snapshot.priceRegular,
        historicalLow: snapshot.historicalLowPrice ?? snapshot.priceCurrent,
        reviewPercent: scoreInputs.reviewScore,
        hltbMainHours: resolvePurchaseBasis({
          playtimePreference: scoreInputs.playtimeSource,
          hltbMain: scoreInputs.hltbMain,
          hltbManual: scoreInputs.hltbManual,
          steamPlaytimeMedian: scoreInputs.steamPlaytimeMedian,
          steamPlaytimeSampleSize: scoreInputs.steamPlaytimeSampleSize,
          isReleased: game.isReleased ?? null,
        }).hours,
        personalInterest: scoreInputs.personalInterest ?? 3,
        priceRecurrence: game.priceRecurrence,
      }, weights, thresholds);
      game.dealScore = score.overall;
      game.dealRating = score.rating;
      game.dealSummary = score.summary;
      game.dollarsPerHour = score.dollarsPerHour ?? undefined;
    }
  }
}

/**
 * Recompute and persist `deal_score` on a game's most-recent price snapshot(s)
 * from the game's CURRENT scoring inputs (review %, HLTB hours, personal
 * interest, live weights). Returns true if any stored score changed.
 *
 * Why this exists: the wishlist and other deal-score sorts read the stored
 * `price_snapshots.deal_score` (the weighted score can't be expressed in SQL),
 * while the on-card / detail badge is always recomputed live in
 * `applySnapshotToGame`. The stored score is frozen at snapshot-write time, so
 * when an input lands AFTER the latest snapshot — e.g. HLTB matches hours after
 * a sale-day price sync and no price change since means no new snapshot — the
 * stored score keeps its stale (often value-neutral) value and the game sorts
 * far below where its badge says it belongs. Call this whenever an input
 * changes so the sort key stays in sync with the badge.
 *
 * All snapshots sharing the latest `snapshot_date` are refreshed (each from its
 * own price) so the value is correct regardless of which same-day row a given
 * query picks for the badge vs. the sort.
 *
 * `userId` reads that user's membership. Without it, any membership of the game
 * is used, which is the same row on a one-account install.
 */
export function recomputeLatestSnapshotDealScore(gameId: number, userId?: string): boolean {
  const db = getDb();

  // Most callers (every new membership among them) hit games with no price
  // yet; skip the scoring reads entirely then.
  const anySnapshot = db
    .select({ id: priceSnapshots.id })
    .from(priceSnapshots)
    .where(eq(priceSnapshots.gameId, gameId))
    .limit(1)
    .get();
  if (!anySnapshot) return false;

  const game = db
    .select({
      reviewScore: games.reviewScore,
      hltbMain: games.hltbMain,
      hltbManual: games.hltbManual,
      steamPlaytimeMedian: games.steamPlaytimeMedian,
      steamPlaytimeSampleSize: games.steamPlaytimeSampleSize,
      isReleased: games.isReleased,
    })
    .from(games)
    .where(eq(games.id, gameId))
    .get();
  if (!game) return false;

  const interestRow = db
    .select({
      personalInterest: userGames.personalInterest,
      playtimeSource: userGames.playtimeSource,
    })
    .from(userGames)
    .where(and(eq(userGames.gameId, gameId), userId === undefined ? undefined : eq(userGames.userId, userId)))
    .get();
  const personalInterest = interestRow?.personalInterest ?? 3;
  // No membership row → null → the automatic basis, the same one a lookup's
  // live badge shows and a new row is created with.
  const effectiveHours = resolvePurchaseBasis({
    playtimePreference: interestRow?.playtimeSource ?? null,
    hltbMain: game.hltbMain,
    hltbManual: game.hltbManual,
    steamPlaytimeMedian: game.steamPlaytimeMedian,
    steamPlaytimeSampleSize: game.steamPlaytimeSampleSize,
    isReleased: game.isReleased,
  }).hours;

  const latest = db
    .select()
    .from(priceSnapshots)
    .where(
      and(
        eq(priceSnapshots.gameId, gameId),
        sql`${priceSnapshots.snapshotDate} = (
          SELECT MAX(ps2.snapshot_date) FROM price_snapshots ps2
          WHERE ps2.game_id = ${priceSnapshots.gameId}
        )`,
      ),
    )
    .all();
  if (latest.length === 0) return false;

  const { weights, thresholds } = getScoringConfig();
  let changed = false;
  for (const snap of latest) {
    if (snap.priceCurrent <= 0) continue;
    const score = calculateDealScore(
      {
        currentPrice: snap.priceCurrent,
        regularPrice: snap.priceRegular,
        historicalLow: snap.historicalLowPrice ?? snap.priceCurrent,
        reviewPercent: game.reviewScore,
        hltbMainHours: effectiveHours,
        personalInterest,
      },
      weights,
      thresholds,
    );
    if (score.overall !== snap.dealScore) {
      db.update(priceSnapshots).set({ dealScore: score.overall }).where(eq(priceSnapshots.id, snap.id)).run();
      changed = true;
    }
  }
  return changed;
}

/**
 * Refresh the stored deal score on every game's latest snapshot. Used as a
 * one-time backfill (stale scores written before enrichment landed) and after a
 * scoring-weights change (which shifts every score). Returns the number of games
 * whose stored score changed.
 */
export function recomputeAllLatestDealScores(): number {
  const db = getDb();
  const ids = db
    .selectDistinct({ gameId: priceSnapshots.gameId })
    .from(priceSnapshots)
    .all();
  let changed = 0;
  for (const { gameId } of ids) {
    if (recomputeLatestSnapshotDealScore(gameId)) changed++;
  }
  return changed;
}

/** Apply the owned-game value-received enrichment (the "did I get my money's
 *  worth?" fields) to a game. Mutates `game` in place. */
function applyValueReceivedToGame(
  game: EnrichedGame,
  r: {
    playtimeMinutes: number | null;
    hltbMain: number | null;
    steamPlaytimeMedian: number | null;
    playtimeSource: string | null;
    reviewScore: number | null;
    pricePaid: number | null;
    enjoymentRating: number | null;
    personalInterest: number | null;
    interestRatedAt: string | null;
    pricePaidSuggested: number | null;
    pricePaidSuggestionDismissedAt: string | null;
    // Release status — MUST be threaded into getEffectivePlaytimeHours below:
    // without it, an unreleased HLTB-less game silently borrows the Steam-review-median
    // fallback here even though effectiveHoursExpr (the SQL twin, queries.ts ~1731) and
    // resolveEffectivePlaytime's own isReleased contract (engine.ts) both suppress it.
    isReleased?: boolean | null;
  },
): void {
  const { thresholds } = getScoringConfig();
  const baseline = resolveEffectivePlaytime({ ...r, isReleased: r.isReleased ?? null });
  const vr = calculateValueReceived(
    {
      playtimeMinutes: r.playtimeMinutes ?? 0,
      hltbMainHours: baseline.hours,
      baselineSource: baseline.source,
      reviewPercent: r.reviewScore,
      pricePaid: r.pricePaid,
      enjoymentRating: r.enjoymentRating,
      personalInterest: r.personalInterest,
      interestRatedAt: r.interestRatedAt,
    },
    thresholds,
  );
  game.pricePaid = r.pricePaid ?? undefined;
  game.pricePaidSuggested = r.pricePaidSuggested ?? undefined;
  game.hasPricePaidSuggestion =
    r.pricePaid == null && r.pricePaidSuggested != null && r.pricePaidSuggestionDismissedAt == null;
  game.valueReceivedTier = vr.tier;
  game.valueReceivedLens = vr.lens;
  game.completionRatio = vr.completionRatio;
  game.realizedDollarsPerHour = vr.realizedDollarsPerHour ?? undefined;
  game.hoursToBreakEven = vr.hoursToBreakEven ?? undefined;
  game.receivedExpectedValue = vr.receivedExpectedValue ?? undefined;
  game.valueReceivedSummary = vr.summary;
  game.enjoymentRating = vr.enjoymentRating ?? undefined;
  game.valueReceivedHeadline = vr.verdict?.headline;
  game.valueReceivedQualifier = vr.verdict?.qualifier ?? undefined;
  game.betPayoff = vr.betPayoff ?? undefined;
}

export function getEnrichedGames(
  filters: GameFilters,
  page: number = 1,
  pageSize: number = 24,
  userId: string = 'default',
): { games: EnrichedGame[]; total: number; totalUnfiltered?: number } {
  const db = getDb();
  const offset = (page - 1) * pageSize;

  const conditions = buildGameFilterConditions(filters, userId);

  // Value Received tier expressions — the ONE source of truth shared by the tier FILTER
  // (below) and the `valueReceived` SORT (in sortMap), so a game's tier can never drift
  // between the two. Mirrors calculateValueReceived's moneyTier/timeTier bands using the
  // user's LIVE configured $/hr thresholds. Computed in SQL so it survives pagination.
  const { thresholds: vrThresholds } = getScoringConfig();
  const dphT = vrThresholds.maxDollarsPerHour;
  const hoursPlayedExpr = sql`(CAST(${userGames.playtimeMinutes} AS REAL) / 60.0)`;
  // Per-game $/hr target, picked by review tier. Generated from the SHARED
  // REVIEW_TIER_LADDER (src/lib/scoring/reviewTierLadder.ts) so this SQL and the TS
  // getMaxDollarsPerHour can never drift — reviewTierLadder.test.ts pins them together.
  const dphTargetExpr = buildDphTargetSql(games.reviewScore, dphT);
  // Effective playtime basis (hours) — mirrors resolveEffectivePlaytime / getEffectivePlaytimeHours,
  // the SAME resolver getValueReceivedOverview (the donut) and applyValueReceivedToGame (the
  // per-card badge) call with isReleased, exactly like this SQL does: an
  // explicit steam_reviews preference takes the Steam-review median (then HLTB); otherwise HLTB,
  // falling back to the median when HLTB is missing — UNLESS the game is unreleased (isReleased =
  // 0) and has no HLTB, in which case the fallback is suppressed (an unreleased game's Steam
  // playtime median is noise, not a playtime estimate — see engine.ts's isReleased doc).
  // Omitting isReleased from the shared resolver would let the donut and badge show a
  // real tier for an unreleased HLTB-less game while this SQL excludes it from every tier.
  // steam_playtime_median is stored in hours, like hltb_main.
  const effectiveHoursExpr = sql`(CASE
    WHEN ${userGames.playtimeSource} = 'steam_reviews' THEN COALESCE(${games.steamPlaytimeMedian}, ${games.hltbMain})
    WHEN ${games.hltbMain} IS NOT NULL THEN ${games.hltbMain}
    WHEN ${games.isReleased} = 0 THEN NULL
    ELSE ${games.steamPlaytimeMedian} END)`;
  // Discrete Value Received tier ordinal (exceeded 4 → unrealized 1), mirroring
  // calculateValueReceived's tier: money lens first (priced + played), then time lens graded off the
  // EFFECTIVE playtime basis above (so it matches the donut + card badges), then never-played →
  // unrealized. Rating does NOT enter here. NULL = no baseline to grade ('none' — excluded from filters).
  const valueTierOrdinalExpr = sql`(CASE
    WHEN ${userGames.pricePaid} IS NOT NULL AND ${userGames.pricePaid} > 0 AND ${userGames.playtimeMinutes} > 0 THEN
      CASE
        WHEN (${userGames.pricePaid} / ${hoursPlayedExpr}) <= ${dphTargetExpr} * 0.5 THEN 4
        WHEN (${userGames.pricePaid} / ${hoursPlayedExpr}) <= ${dphTargetExpr} THEN 3
        WHEN (${userGames.pricePaid} / ${hoursPlayedExpr}) <= ${dphTargetExpr} * 2 THEN 2
        ELSE 1 END
    WHEN ${effectiveHoursExpr} > 0 AND ${userGames.playtimeMinutes} > 0 THEN
      CASE
        WHEN (${hoursPlayedExpr} / ${effectiveHoursExpr}) >= 1.1 THEN 4
        WHEN (${hoursPlayedExpr} / ${effectiveHoursExpr}) >= 0.8 THEN 3
        WHEN (${hoursPlayedExpr} / ${effectiveHoursExpr}) >= 0.2 THEN 2
        ELSE 1 END
    WHEN ${userGames.playtimeMinutes} IS NULL OR ${userGames.playtimeMinutes} <= 0 THEN 1
    ELSE NULL END)`;

  // Value Received tier filter — surfaces exactly the games the donut buckets into this tier
  // (exceeded/realized/approaching/unrealized), because it reuses the shared ordinal above, which
  // grades off the SAME effective playtime basis as the donut and the per-card badges. No new
  // scoring — it just selects on the existing computation.
  if (filters.valueReceivedTier) {
    const tierOrdinal: Record<NonNullable<GameFilters['valueReceivedTier']>, number> = {
      unrealized: 1,
      approaching: 2,
      realized: 3,
      exceeded: 4,
    };
    conditions.push(sql`${valueTierOrdinalExpr} = ${tierOrdinal[filters.valueReceivedTier]}`);
  }

  // Snapshot conditions before data-quality filters so totalUnfiltered still applies search/genre/value/etc.
  const conditionsWithoutDataFilters = [...conditions];

  if (filters.requireCompleteData) {
    // A game is "deal-ready" when it has a price to judge and a review to anchor
    // quality — enough to inform a buy/wait decision. HLTB is intentionally NOT
    // required: many released games (and every unreleased one) will never get an
    // HLTB match, and hiding a priced, well-reviewed sale for a gap we can't fill
    // buries real opportunities. Such games still surface, but with a
    // low-confidence deal badge (see GameCard / the game detail page) so the
    // missing $/hr value signal is disclosed rather than hidden.
    conditions.push(sql`${games.reviewScore} IS NOT NULL`);
    conditions.push(sql`${games.id} IN (SELECT ps.game_id FROM price_snapshots ps)`);
  }

  if (filters.hideUnreleased) {
    conditions.push(sql`(${games.isReleased} IS NULL OR ${games.isReleased} = 1)`);
  }

  if (filters.earlyAccess === true) {
    conditions.push(sql`${games.isEarlyAccess} = 1`);
  } else if (filters.earlyAccess === false) {
    conditions.push(sql`(${games.isEarlyAccess} IS NULL OR ${games.isEarlyAccess} = 0)`);
  }

  const where = and(...conditions);

  // Value Received sorts are computed per-game in JS (calculateValueReceived) AFTER
  // pagination, so they must be expressed in SQL to survive paging. They reuse the shared
  // tier expressions defined above (hoursPlayedExpr / dphTargetExpr / valueTierOrdinalExpr).

  // Sort mapping. Price, deal score and discount sort on the shared latest-price
  // row (latestSnapshotIdSql), the same row cards display.
  // The displayed badges are always recomputed live, so sort order may slightly differ from badges.
  const sortMap = {
    title: games.title,
    playtime: userGames.playtimeMinutes,
    review: games.reviewScore,
    hltbMain: games.hltbMain,
    releaseDate: games.releaseDate,
    lastPlayed: userGames.lastPlayed,
    price: sql`(SELECT ps.price_current FROM price_snapshots ps WHERE ps.id = ${latestSnapshotIdSql(games.id)})`,
    dealScore: sql`(SELECT ps.deal_score FROM price_snapshots ps WHERE ps.id = ${latestSnapshotIdSql(games.id)})`,
    // For view='new-atls', filter to genuinely-new ATL hits (matches the
    // displayed atlHitDate field) so sort order and badge date agree.
    atlHitDate: filters.view === 'new-atls'
      ? sql`(
          SELECT MAX(ps.snapshot_date) FROM price_snapshots ps
          WHERE ps.game_id = ${games.id}
            AND ps.is_historical_low = 1
            AND ${currentLinkSql(sql`ps`)}
            AND ${newLowSql(sql`ps.game_id`, sql`ps.snapshot_date`, sql`ps.price_current`)}
        )`
      : sql`(SELECT MAX(ps.snapshot_date) FROM price_snapshots ps WHERE ps.game_id = ${games.id} AND ps.is_historical_low = 1 AND ${currentLinkSql(sql`ps`)})`,
    discount: sql`(SELECT ps.discount_percent FROM price_snapshots ps WHERE ps.id = ${latestSnapshotIdSql(games.id)})`,
    belowAvgPercent: sql`(
      SELECT 100.0 * (1.0 - ps_latest.price_current / NULLIF((
        SELECT AVG(ps_avg.price_current) FROM price_snapshots ps_avg
        WHERE ps_avg.game_id = ${games.id}
          AND ps_avg.snapshot_date >= date('now', '-90 days')
      ), 0))
      FROM price_snapshots ps_latest
      WHERE ps_latest.id = ${latestSnapshotIdSql(games.id)}
    )`,
    // "Most Value Waiting" — surfaces owned games that are highly rated, of high
    // personal interest, and have lots of unplayed main-story content left. The
    // backward-looking mirror of dealScore for the backlog: review quality
    // (NULL→50%) × interest factor (0.25–1.25) × remaining unplayed hours, where
    // remaining = (1 − min(1, completion)) × hltbMain. Games without HLTB sizing
    // contribute 0 remaining hours, so they sort last (honest: we can't claim
    // unplayed value we can't measure). MAX/MIN are SQLite's 2-arg scalar forms.
    valueWaiting: sql`(
      COALESCE(${games.reviewScore}, 50) / 100.0
      * (((COALESCE(${userGames.personalInterest}, 3) - 1) / 4.0) + 0.25)
      * (CASE
           WHEN ${games.hltbMain} IS NOT NULL AND ${games.hltbMain} > 0
             THEN MAX(0.0, (1.0 - MIN(1.0, (CAST(${userGames.playtimeMinutes} AS REAL) / 60.0) / ${games.hltbMain})) * ${games.hltbMain})
           ELSE 0.0
         END)
    )`,
    // Owned-game Value Received sorts (backward-looking; NULL for games we can't grade,
    // which SQLite sorts last under the common DESC direction).
    pricePaid: userGames.pricePaid,
    completionRatio: sql`(CASE
      WHEN ${games.hltbMain} IS NOT NULL AND ${games.hltbMain} > 0
        THEN ${hoursPlayedExpr} / ${games.hltbMain}
      ELSE NULL END)`,
    realizedDollarsPerHour: sql`(CASE
      WHEN ${userGames.pricePaid} IS NOT NULL AND ${userGames.pricePaid} > 0 AND ${userGames.playtimeMinutes} > 0
        THEN ${userGames.pricePaid} / ${hoursPlayedExpr}
      ELSE NULL END)`,
    // The user's own verdict leads when they've rated a game (enjoymentRating 1-5, so a 5★
    // tops everything and a 1★ "regret" sinks); otherwise fall back to the efficiency/
    // completion tier ordinal (1-4) shared with the value-tier filter above — one source of
    // truth, so sort order and the tier filter can never drift. NULL (no baseline) sorts last.
    valueReceived: sql`(CASE
      WHEN ${userGames.enjoymentRating} IS NOT NULL THEN ${userGames.enjoymentRating}
      ELSE ${valueTierOrdinalExpr} END)`,
  } as const;
  type SortKey = keyof typeof sortMap;
  const sortKey = (filters.sortBy && filters.sortBy in sortMap ? filters.sortBy : 'title') as SortKey;
  const sortColumn = sortMap[sortKey];
  const sortDir = filters.sortOrder === 'desc' ? desc : asc;

  // Main query
  const results = db
    .select({
      id: games.id,
      steamAppId: games.steamAppId,
      title: games.title,
      headerImageUrl: games.headerImageUrl,
      releaseDate: games.releaseDate,
      developer: games.developer,
      publisher: games.publisher,
      reviewScore: games.reviewScore,
      reviewCount: games.reviewCount,
      reviewDescription: games.reviewDescription,
      hltbMain: games.hltbMain,
      hltbMainExtra: games.hltbMainExtra,
      hltbCompletionist: games.hltbCompletionist,
      hltbManual: games.hltbManual,
      steamPlaytimeMedian: games.steamPlaytimeMedian,
      steamPlaytimeSampleSize: games.steamPlaytimeSampleSize,
      isCoop: games.isCoop,
      isMultiplayer: games.isMultiplayer,
      isReleased: games.isReleased,
      isEarlyAccess: games.isEarlyAccess,
      source: games.source,
      reviewLastUpdated: games.reviewLastUpdated,
      hltbLastUpdated: games.hltbLastUpdated,
      metadataLastUpdated: games.metadataLastUpdated,
      isOwned: userGames.isOwned,
      isWishlisted: userGames.isWishlisted,
      isWatchlisted: userGames.isWatchlisted,
      isIgnored: userGames.isIgnored,
      wishlistedLocally: userGames.wishlistedLocally,
      autoAlertDisabled: userGames.autoAlertDisabled,
      playtimeMinutes: userGames.playtimeMinutes,
      personalInterest: userGames.personalInterest,
      playtimeSource: userGames.playtimeSource,
      playtimeSourceChosenAt: userGames.playtimeSourceChosenAt,
      interestRatedAt: userGames.interestRatedAt,
      enjoymentRating: userGames.enjoymentRating,
      lastPlayed: userGames.lastPlayed,
      pricePaid: userGames.pricePaid,
      pricePaidSuggested: userGames.pricePaidSuggested,
      pricePaidSuggestionDismissedAt: userGames.pricePaidSuggestionDismissedAt,
      completionStatus: userGames.completionStatus,
      backlogState: userGames.backlogState,
      priority: userGames.priority,
      startedAt: userGames.startedAt,
      abandonedAt: userGames.abandonedAt,
      atlHitDate:
        filters.view === 'recent-deals'
          ? sql<string | null>`(SELECT MAX(ps.snapshot_date) FROM price_snapshots ps WHERE ps.game_id = ${games.id} AND ps.is_historical_low = 1 AND ${currentLinkSql(sql`ps`)})`
          : filters.view === 'new-atls'
          ? sql<string | null>`(
              SELECT MAX(ps.snapshot_date) FROM price_snapshots ps
              WHERE ps.game_id = ${games.id}
                AND ps.is_historical_low = 1
                AND ${currentLinkSql(sql`ps`)}
                AND ${newLowSql(sql`ps.game_id`, sql`ps.snapshot_date`, sql`ps.price_current`)}
            )`
          : sql<string | null>`NULL`,
      belowAvgPercent:
        filters.view === 'heating-up'
          ? sql<number | null>`(
              SELECT
                ROUND(
                  100.0 * (1.0 - ps_latest.price_current / NULLIF((
                    SELECT AVG(ps_avg.price_current) FROM price_snapshots ps_avg
                    WHERE ps_avg.game_id = ${games.id}
                      AND ps_avg.snapshot_date >= date('now', '-90 days')
                  ), 0))
                )
              FROM price_snapshots ps_latest
              WHERE ps_latest.id = ${latestSnapshotIdSql(games.id)}
            )`
          : sql<number | null>`NULL`,
    })
    .from(games)
    .innerJoin(userGames, eq(games.id, userGames.gameId))
    .where(where)
    .orderBy(sortDir(sortColumn))
    .limit(pageSize)
    .offset(offset)
    .all();

  // Count query (filtered)
  const countResult = db
    .select({ count: sql<number>`count(*)` })
    .from(games)
    .innerJoin(userGames, eq(games.id, userGames.gameId))
    .where(where)
    .get();
  const total = countResult?.count ?? 0;

  // Unfiltered count for "X of Y" display when data completeness filter is active.
  // Uses the pre-data-filter conditions so search/genre/etc. are still applied.
  let totalUnfiltered: number | undefined;
  if (filters.requireCompleteData || filters.hideUnreleased) {
    const unfilteredResult = db
      .select({ count: sql<number>`count(*)` })
      .from(games)
      .innerJoin(userGames, eq(games.id, userGames.gameId))
      .where(and(...conditionsWithoutDataFilters))
      .get();
    totalUnfiltered = unfilteredResult?.count ?? 0;
  }

  // Batch-fetch tags for returned games
  const gameIds = results.map((r) => r.id);
  const tagRows =
    gameIds.length > 0
      ? db
          .select({
            gameId: gameTags.gameId,
            name: tags.name,
            type: tags.type,
          })
          .from(gameTags)
          .innerJoin(tags, eq(gameTags.tagId, tags.id))
          .where(inArray(gameTags.gameId, gameIds))
          .all()
      : [];

  // Group tags by gameId
  const tagsByGame = groupTagsByGame(tagRows);

  // Batch-fetch latest price snapshots
  const pricesByGame = getLatestPriceSnapshots(gameIds);
  // New low vs repeat, for this page's games only (one batched read).
  const recurrenceByGame = getPriceRecurrence(gameIds, new Date().toISOString().split('T')[0]);

  // Map to EnrichedGame
  const enriched: EnrichedGame[] = results.map((r) => {
    const base = mapBaseEnrichedGame(r, tagsByGame.get(r.id) ?? EMPTY_TAG_BUCKET);
    // List-view-specific fields not carried by the base mapper.
    base.atlHitDate = r.atlHitDate ?? undefined;
    base.belowAvgPercent = r.belowAvgPercent ?? undefined;
    base.dealBadge =
      filters.view === 'new-atls'
        ? ('new-atl' as const)
        : filters.view === 'deepest-discounts'
          ? ('discount' as const)
          : filters.view === 'heating-up'
            ? ('below-avg' as const)
            : undefined;

    const snapshot = pricesByGame.get(r.id);
    base.priceRecurrence = recurrenceByGame.get(r.id);
    if (snapshot) {
      applySnapshotToGame(base, snapshot, {
        reviewScore: r.reviewScore,
        hltbMain: r.hltbMain,
        hltbManual: r.hltbManual,
        steamPlaytimeMedian: r.steamPlaytimeMedian,
        steamPlaytimeSampleSize: r.steamPlaytimeSampleSize,
        playtimeSource: r.playtimeSource,
        personalInterest: r.personalInterest,
      });
    }

    if (r.isOwned) {
      applyValueReceivedToGame(base, r);
    }

    return base;
  });

  return { games: enriched, total, totalUnfiltered };
}

/**
 * Efficient count-only query using the same filter logic as getEnrichedGames.
 * Used for preset match counts where we don't need actual game data.
 */
export function countGames(filters: GameFilters, userId: string): number {
  const db = getDb();
  const conditions = buildGameFilterConditions(filters, userId);

  const result = db
    .select({ count: sql<number>`count(*)` })
    .from(games)
    .innerJoin(userGames, eq(games.id, userGames.gameId))
    .where(and(...conditions))
    .get();

  return result?.count ?? 0;
}

export function getEnrichedGameById(gameId: number, userId: string): EnrichedGame | null {
  const db = getDb();

  const row = db
    .select({
      id: games.id,
      steamAppId: games.steamAppId,
      title: games.title,
      description: games.description,
      shortDescription: games.shortDescription,
      headerImageUrl: games.headerImageUrl,
      releaseDate: games.releaseDate,
      developer: games.developer,
      publisher: games.publisher,
      reviewScore: games.reviewScore,
      reviewCount: games.reviewCount,
      reviewDescription: games.reviewDescription,
      hltbMain: games.hltbMain,
      hltbMainExtra: games.hltbMainExtra,
      hltbCompletionist: games.hltbCompletionist,
      hltbManual: games.hltbManual,
      steamPlaytimeMedian: games.steamPlaytimeMedian,
      steamPlaytimeSampleSize: games.steamPlaytimeSampleSize,
      steamPlaytimeMissCount: games.steamPlaytimeMissCount,
      hltbMissCount: games.hltbMissCount,
      priceHistoryBackfilledAt: games.priceHistoryBackfilledAt,
      priceHistoryMissCount: games.priceHistoryMissCount,
      isCoop: games.isCoop,
      isMultiplayer: games.isMultiplayer,
      isReleased: games.isReleased,
      isEarlyAccess: games.isEarlyAccess,
      reviewLastUpdated: games.reviewLastUpdated,
      hltbLastUpdated: games.hltbLastUpdated,
      metadataLastUpdated: games.metadataLastUpdated,
      source: games.source,
      isOwned: userGames.isOwned,
      isWishlisted: userGames.isWishlisted,
      isWatchlisted: userGames.isWatchlisted,
      isIgnored: userGames.isIgnored,
      wishlistedLocally: userGames.wishlistedLocally,
      autoAlertDisabled: userGames.autoAlertDisabled,
      playtimeMinutes: userGames.playtimeMinutes,
      personalInterest: userGames.personalInterest,
      playtimeSource: userGames.playtimeSource,
      playtimeSourceChosenAt: userGames.playtimeSourceChosenAt,
      interestRatedAt: userGames.interestRatedAt,
      enjoymentRating: userGames.enjoymentRating,
      lastPlayed: userGames.lastPlayed,
      pricePaid: userGames.pricePaid,
      pricePaidSuggested: userGames.pricePaidSuggested,
      pricePaidSuggestionDismissedAt: userGames.pricePaidSuggestionDismissedAt,
      purchasedAt: userGames.purchasedAt,
      purchasedAtSuggested: userGames.purchasedAtSuggested,
      completionStatus: userGames.completionStatus,
      backlogState: userGames.backlogState,
      priority: userGames.priority,
      startedAt: userGames.startedAt,
      abandonedAt: userGames.abandonedAt,
      notes: userGames.notes,
    })
    .from(games)
    .leftJoin(
      userGames,
      and(eq(games.id, userGames.gameId), eq(userGames.userId, userId))
    )
    .where(eq(games.id, gameId))
    .get();

  if (!row) return null;

  // Fetch tags for this game
  const tagRows = db
    .select({ name: tags.name, type: tags.type })
    .from(gameTags)
    .innerJoin(tags, eq(gameTags.tagId, tags.id))
    .where(eq(gameTags.gameId, gameId))
    .all();

  const bucket = groupTags(tagRows);

  // Fetch latest price snapshot
  const pricesByGame = getLatestPriceSnapshots([gameId]);
  const snapshot = pricesByGame.get(gameId);

  const game = mapBaseEnrichedGame(row, bucket);
  // Detail-view-specific fields not carried by the base mapper.
  game.description = row.description ?? undefined;
  game.hltbManual = row.hltbManual ?? undefined;
  game.hltbMissCount = row.hltbMissCount ?? undefined;
  game.steamPlaytimeMissCount = row.steamPlaytimeMissCount ?? undefined;
  game.priceHistoryBackfilledAt = row.priceHistoryBackfilledAt?.toISOString() ?? undefined;
  game.priceHistoryMissCount = row.priceHistoryMissCount ?? 0;
  game.purchasedAt = row.purchasedAt ?? undefined;
  game.purchasedAtSuggested = row.purchasedAtSuggested ?? undefined;
  game.priceRecurrence = getPriceRecurrence([gameId], new Date().toISOString().split('T')[0]).get(gameId);

  if (snapshot) {
    applySnapshotToGame(game, snapshot, {
      reviewScore: row.reviewScore,
      hltbMain: row.hltbMain,
      hltbManual: row.hltbManual,
      steamPlaytimeMedian: row.steamPlaytimeMedian,
      steamPlaytimeSampleSize: row.steamPlaytimeSampleSize,
      playtimeSource: row.playtimeSource,
      personalInterest: row.personalInterest,
    });
  }

  if (row.isOwned) {
    applyValueReceivedToGame(game, row);
  }

  return game;
}

// ============================================
// Dashboard Stats
// ============================================

export function getDashboardStats(userId: string): {
  libraryCount: number;
  wishlistCount: number;
  watchlistCount: number;
  totalPlaytimeHours: number;
} {
  const db = getDb();

  const libraryRow = db
    .select({ count: sql<number>`count(*)` })
    .from(userGames)
    .where(and(eq(userGames.userId, userId), eq(userGames.isOwned, true)))
    .get();

  const wishlistRow = db
    .select({ count: sql<number>`count(*)` })
    .from(userGames)
    .where(and(
      eq(userGames.userId, userId),
      eq(userGames.isWishlisted, true),
      sql`${userGames.wishlistRemovedAt} IS NULL`
    ))
    .get();

  const watchlistRow = db
    .select({ count: sql<number>`count(*)` })
    .from(userGames)
    .where(and(eq(userGames.userId, userId), eq(userGames.isWatchlisted, true)))
    .get();

  const playtimeRow = db
    .select({
      total: sql<number>`coalesce(sum(${userGames.playtimeMinutes}), 0)`,
    })
    .from(userGames)
    .where(and(eq(userGames.userId, userId), eq(userGames.isOwned, true)))
    .get();

  return {
    libraryCount: libraryRow?.count ?? 0,
    wishlistCount: wishlistRow?.count ?? 0,
    watchlistCount: watchlistRow?.count ?? 0,
    totalPlaytimeHours: Math.round((playtimeRow?.total ?? 0) / 60),
  };
}

/**
 * Count of games the user has any relationship with (owned, wishlisted, or
 * watchlisted). Used by the onboarding checklist + drain orchestrator to
 * pick the "Full" mode estimate.
 */
export function getUserGameCount(userId: string): number {
  const db = getDb();
  const row = db
    .select({ count: sql<number>`count(*)` })
    .from(userGames)
    .where(
      and(
        eq(userGames.userId, userId),
        or(
          eq(userGames.isOwned, true),
          and(eq(userGames.isWishlisted, true), sql`${userGames.wishlistRemovedAt} IS NULL`),
          eq(userGames.isWatchlisted, true),
        ),
      ),
    )
    .get();
  return row?.count ?? 0;
}

/**
 * Number of games the user has explicitly rated (interestRatedAt is set).
 * `personal_interest` defaults to 3 for every row, so the rated-vs-untriaged
 * split has to lean on the rated-at timestamp.
 */
export function getRatedGameCount(userId: string): number {
  const db = getDb();
  const row = db
    .select({ count: sql<number>`count(*)` })
    .from(userGames)
    .where(
      and(
        eq(userGames.userId, userId),
        sql`${userGames.interestRatedAt} IS NOT NULL`,
      ),
    )
    .get();
  return row?.count ?? 0;
}

/**
 * Owned games the user hasn't explicitly rated yet. Drives the triage nudge
 * (Phase 3) and the "triage your library" checklist item.
 */
export function getUntriagedGameCount(userId: string): number {
  const db = getDb();
  const row = db
    .select({ count: sql<number>`count(*)` })
    .from(userGames)
    .where(
      and(
        eq(userGames.userId, userId),
        eq(userGames.isOwned, true),
        sql`${userGames.interestRatedAt} IS NULL`,
      ),
    )
    .get();
  return row?.count ?? 0;
}

// ============================================
// Sync Log
// ============================================

export function createSyncLog(source: string): number {
  const db = getDb();
  const result = db
    .insert(syncLog)
    .values({ source, status: 'running' })
    .returning({ id: syncLog.id })
    .get();
  return result.id;
}

export function completeSyncLog(
  id: number,
  status: 'success' | 'partial' | 'error',
  itemsProcessed: number,
  errorMessage?: string,
  itemsAttempted?: number,
  itemsFailed?: number,
  apiCalls?: number,
): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.update(syncLog)
    .set({
      status,
      itemsProcessed,
      ...(itemsAttempted !== undefined && { itemsAttempted }),
      ...(itemsFailed !== undefined && { itemsFailed }),
      ...(apiCalls !== undefined && { apiCalls }),
      errorMessage,
      completedAt: now,
    })
    .where(eq(syncLog.id, id))
    .run();
}

export function getRecentSyncLogs(limit: number = 20) {
  const db = getDb();
  return db
    .select()
    .from(syncLog)
    .orderBy(desc(syncLog.startedAt))
    .limit(limit)
    .all();
}

export function getLastSuccessfulSyncBySource(): Record<string, string> {
  const db = getDb();
  const rows = db
    .select({
      source: syncLog.source,
      lastSuccess: sql<string>`MAX(${syncLog.completedAt})`,
    })
    .from(syncLog)
    .where(inArray(syncLog.status, ['success', 'partial']))
    .groupBy(syncLog.source)
    .all();

  const result: Record<string, string> = {};
  for (const row of rows) {
    if (row.lastSuccess) {
      result[row.source] = row.lastSuccess;
    }
  }
  return result;
}

export function getRecentSyncStats(source: string, limit: number = 5) {
  const db = getDb();
  return db
    .select({
      id: syncLog.id,
      source: syncLog.source,
      status: syncLog.status,
      itemsProcessed: syncLog.itemsProcessed,
      itemsAttempted: syncLog.itemsAttempted,
      itemsFailed: syncLog.itemsFailed,
      apiCalls: syncLog.apiCalls,
      startedAt: syncLog.startedAt,
      completedAt: syncLog.completedAt,
    })
    .from(syncLog)
    .where(eq(syncLog.source, source))
    .orderBy(desc(syncLog.startedAt))
    .limit(limit)
    .all();
}

/**
 * The runs of one source that started before the run with this `sync_log` id, latest first.
 * `limit` counts rows, whatever their status, so the read stays small in a long log.
 */
export function getSyncRunsBefore(source: string, syncLogId: number, limit: number) {
  const db = getDb();
  return db
    .select({
      status: syncLog.status,
      itemsProcessed: syncLog.itemsProcessed,
      itemsAttempted: syncLog.itemsAttempted,
      itemsFailed: syncLog.itemsFailed,
    })
    .from(syncLog)
    .where(and(eq(syncLog.source, source), lt(syncLog.id, syncLogId)))
    // Start times have a resolution of one second; the id settles a tie.
    .orderBy(desc(syncLog.startedAt), desc(syncLog.id))
    .limit(limit)
    .all();
}

export function getSyncLogsSince(source: string, sinceDate: string) {
  const db = getDb();
  return db
    .select({
      id: syncLog.id,
      source: syncLog.source,
      status: syncLog.status,
      itemsProcessed: syncLog.itemsProcessed,
      itemsAttempted: syncLog.itemsAttempted,
      itemsFailed: syncLog.itemsFailed,
      apiCalls: syncLog.apiCalls,
      startedAt: syncLog.startedAt,
      completedAt: syncLog.completedAt,
    })
    .from(syncLog)
    .where(and(eq(syncLog.source, source), sql`${syncLog.startedAt} >= ${sinceDate}`))
    .orderBy(desc(syncLog.startedAt))
    .all();
}

/**
 * Full sync_log rows (including errorMessage) for one source, most recent first.
 * Used by the System Settings drill-down endpoint.
 */
export function getSyncLogsForSource(source: string, limit: number = 50) {
  const db = getDb();
  return db
    .select()
    .from(syncLog)
    .where(eq(syncLog.source, source))
    .orderBy(desc(syncLog.startedAt))
    .limit(limit)
    .all();
}

/**
 * Sum of `api_calls` across all sync_log rows for a set of sources since `sinceDate`.
 * NULL `api_calls` values count as zero (older rows, untracked sync types).
 */
export function sumApiCallsBySourcesSince(sources: string[], sinceDate: string): number {
  if (sources.length === 0) return 0;
  const db = getDb();
  const row = db
    .select({ total: sql<number>`COALESCE(SUM(${syncLog.apiCalls}), 0)` })
    .from(syncLog)
    .where(and(inArray(syncLog.source, sources), sql`${syncLog.startedAt} >= ${sinceDate}`))
    .get();
  return row?.total ?? 0;
}

/**
 * Per-day rollup of sync results for one source.
 * Returns one row per UTC day in the window, sorted ascending.
 */
export function getDailySyncRollup(
  source: string,
  sinceDate: string,
): Array<{
  day: string;
  total: number;
  succeeded: number;
  partial: number;
  errored: number;
  itemsProcessed: number;
  itemsAttempted: number;
  itemsFailed: number;
  apiCalls: number;
}> {
  const db = getDb();
  return db
    .select({
      day: sql<string>`substr(${syncLog.startedAt}, 1, 10)`,
      total: sql<number>`COUNT(*)`,
      succeeded: sql<number>`SUM(CASE WHEN ${syncLog.status} = 'success' THEN 1 ELSE 0 END)`,
      partial: sql<number>`SUM(CASE WHEN ${syncLog.status} = 'partial' THEN 1 ELSE 0 END)`,
      errored: sql<number>`SUM(CASE WHEN ${syncLog.status} = 'error' THEN 1 ELSE 0 END)`,
      itemsProcessed: sql<number>`COALESCE(SUM(${syncLog.itemsProcessed}), 0)`,
      itemsAttempted: sql<number>`COALESCE(SUM(${syncLog.itemsAttempted}), 0)`,
      itemsFailed: sql<number>`COALESCE(SUM(${syncLog.itemsFailed}), 0)`,
      apiCalls: sql<number>`COALESCE(SUM(${syncLog.apiCalls}), 0)`,
    })
    .from(syncLog)
    .where(and(eq(syncLog.source, source), sql`${syncLog.startedAt} >= ${sinceDate}`))
    .groupBy(sql`substr(${syncLog.startedAt}, 1, 10)`)
    .orderBy(sql`substr(${syncLog.startedAt}, 1, 10) ASC`)
    .all();
}

// ============================================
// Price Queries
// ============================================

export interface PriceSnapshotRow {
  id: number;
  gameId: number;
  store: string;
  priceCurrent: number;
  priceRegular: number;
  discountPercent: number;
  currency: string;
  url: string | null;
  isHistoricalLow: boolean;
  historicalLowPrice: number | null;
  dealScore: number | null;
  snapshotDate: string;
  // Live observation time; set by getLatestPriceSnapshots for the stale-price rule.
  observedAt?: string | null;
  // Fetched with an earlier link of the game, so it counts for nothing; set by getPriceHistory only.
  isEarlierLink?: boolean;
}

export function getGamesForPriceSync(userId: string): Array<{
  id: number;
  steamAppId: number;
  title: string;
  itadGameId: string | null;
  reviewScore: number | null;
  hltbMain: number | null;
  hltbManual: boolean | null;
  steamPlaytimeMedian: number | null;
  steamPlaytimeSampleSize: number | null;
  isReleased: boolean | null;
  playtimeSource: string | null;
  personalInterest: number | null;
}> {
  const db = getDb();

  return db
    .select({
      id: games.id,
      steamAppId: games.steamAppId,
      title: games.title,
      itadGameId: games.itadGameId,
      reviewScore: games.reviewScore,
      hltbMain: games.hltbMain,
      hltbManual: games.hltbManual,
      steamPlaytimeMedian: games.steamPlaytimeMedian,
      steamPlaytimeSampleSize: games.steamPlaytimeSampleSize,
      isReleased: games.isReleased,
      playtimeSource: userGames.playtimeSource,
      personalInterest: userGames.personalInterest,
    })
    .from(games)
    .innerJoin(userGames, eq(games.id, userGames.gameId))
    .where(
      and(
        eq(userGames.userId, userId),
        sql`(${userGames.isWishlisted} = 1 OR ${userGames.isWatchlisted} = 1)`,
        // Skip games we know are unreleased — ITAD reports preorder MSRP / store
        // sentinels (e.g. $999) for these. Unknown release status (NULL) is kept
        // so newly-tracked games still get priced until release_check resolves them.
        sql`(${games.isReleased} IS NULL OR ${games.isReleased} = 1)`
      )
    )
    .all();
}

/**
 * Count of games the user currently owns. Used by library sync to distinguish
 * the very first import (0 prior owned) from steady-state incremental adds — the
 * net-new price-fetch lane only fires "going forward from account creation", so
 * the onboarding drain (which primes the whole library) owns the initial import.
 */
export function countOwnedGames(userId: string): number {
  const db = getDb();
  const row = db
    .select({ n: sql<number>`COUNT(*)` })
    .from(userGames)
    .where(and(eq(userGames.userId, userId), eq(userGames.isOwned, true)))
    .get();
  return row?.n ?? 0;
}

/**
 * Fetch the price-sync inputs for a specific set of games (by id), regardless of
 * wishlist/watchlist status. Powers the net-new owned-add price fetch (part 2):
 * a straight purchase that was never wishlisted has no snapshot yet, so we
 * resolve its ITAD id + fetch one overview so the price-paid nudge has data.
 * Mirrors getGamesForPriceSync's shape, minus the wishlist/watchlist filter.
 */
export function getGamesByIdsForPriceFetch(gameIds: number[]): Array<{
  id: number;
  steamAppId: number;
  title: string;
  itadGameId: string | null;
  reviewScore: number | null;
  hltbMain: number | null;
  hltbManual: boolean | null;
  steamPlaytimeMedian: number | null;
  steamPlaytimeSampleSize: number | null;
  isReleased: boolean | null;
  playtimeSource: string | null;
  personalInterest: number | null;
}> {
  if (gameIds.length === 0) return [];
  const db = getDb();
  return db
    .select({
      id: games.id,
      steamAppId: games.steamAppId,
      title: games.title,
      itadGameId: games.itadGameId,
      reviewScore: games.reviewScore,
      hltbMain: games.hltbMain,
      hltbManual: games.hltbManual,
      steamPlaytimeMedian: games.steamPlaytimeMedian,
      steamPlaytimeSampleSize: games.steamPlaytimeSampleSize,
      isReleased: games.isReleased,
      playtimeSource: userGames.playtimeSource,
      // personalInterest isn't user-scoped here (single-user price fetch); the
      // net-new add path always uses the sync's effective user, so any row wins.
      personalInterest: userGames.personalInterest,
    })
    .from(games)
    .innerJoin(userGames, eq(games.id, userGames.gameId))
    .where(
      and(
        inArray(games.id, gameIds),
        sql`(${games.isReleased} IS NULL OR ${games.isReleased} = 1)`,
      ),
    )
    .all();
}

export function bulkUpdateGameItadIds(updates: Array<{ steamAppId: number; itadGameId: string }>): void {
  const db = getDb();
  const now = new Date().toISOString();
  const sqlite = db.$client;

  const runUpdates = sqlite.transaction(() => {
    for (const { steamAppId, itadGameId } of updates) {
      // Replacing a link: give the game's prices that carry no link the outgoing one,
      // before it is gone. A first link (old value NULL) and an unchanged link match no row.
      db.run(sql`
        UPDATE price_snapshots
        SET fetched_itad_id = (SELECT itad_game_id FROM games WHERE id = price_snapshots.game_id)
        WHERE fetched_itad_id IS NULL
          AND game_id = (SELECT id FROM games WHERE steam_app_id = ${steamAppId} AND itad_game_id <> ${itadGameId})
      `);
      db.update(games)
        .set({
          itadGameId,
          updatedAt: now,
          // The history stamp and miss count belong to the link they were made with, so
          // replacing a link clears both. SET reads the row as it was before this update;
          // a first link (old value NULL) leaves them alone.
          priceHistoryBackfilledAt: sql`CASE WHEN ${games.itadGameId} <> ${itadGameId} THEN NULL ELSE ${games.priceHistoryBackfilledAt} END`,
          priceHistoryMissCount: sql`CASE WHEN ${games.itadGameId} <> ${itadGameId} THEN 0 ELSE ${games.priceHistoryMissCount} END`,
        })
        .where(eq(games.steamAppId, steamAppId))
        .run();
    }
  });
  runUpdates();
}

// ============================================
// Review Sync
// ============================================

export function getGamesForReviewSync(): Array<{ id: number; steamAppId: number; title: string }> {
  const db = getDb();
  const staleThreshold = new Date();
  staleThreshold.setDate(staleThreshold.getDate() - 30); // 30 days

  return db
    .select({
      id: games.id,
      steamAppId: games.steamAppId,
      title: games.title,
    })
    .from(games)
    .where(
      or(
        // Never checked
        isNull(games.reviewLastUpdated),
        // Checked but stale (>30 days) — time to refresh
        lt(games.reviewLastUpdated, staleThreshold.toISOString())
      )
    )
    .orderBy(desc(games.reviewCount))
    .all();
}

export function updateGameReviewData(
  gameId: number,
  data: {
    reviewScore?: number;
    reviewCount?: number;
    reviewDescription?: string;
    description?: string;
    developer?: string;
    publisher?: string;
    isCoop?: boolean;
    isMultiplayer?: boolean;
  },
  // Pass `retrySoon` when the review summary itself could not be fetched but
  // other fields were written: the game must not read as freshly reviewed.
  options: { retrySoon?: boolean } = {}
): void {
  const hasData = Object.keys(data).length > 0 && !options.retrySoon;
  const db = getDb();
  db.update(games)
    .set({
      ...(data.reviewScore !== undefined && { reviewScore: data.reviewScore }),
      ...(data.reviewCount !== undefined && { reviewCount: data.reviewCount }),
      ...(data.reviewDescription !== undefined && { reviewDescription: data.reviewDescription }),
      ...(data.description !== undefined && { description: data.description }),
      ...(data.developer !== undefined && { developer: data.developer }),
      ...(data.publisher !== undefined && { publisher: data.publisher }),
      ...(data.isCoop !== undefined && { isCoop: data.isCoop }),
      ...(data.isMultiplayer !== undefined && { isMultiplayer: data.isMultiplayer }),
      // Successful: mark as checked for 30 days.
      // Failed: backdate by 27 days so it retries after ~3 days instead of 30.
      reviewLastUpdated: hasData
        ? new Date().toISOString()
        : new Date(Date.now() - 27 * 24 * 60 * 60 * 1000).toISOString(),
    })
    .where(eq(games.id, gameId))
    .run();

  // A new review % shifts the review component of the deal score, so refresh the
  // stored value the sort reads to match the live-recomputed badge.
  if (data.reviewScore !== undefined) recomputeLatestSnapshotDealScore(gameId);
}

/**
 * Write store-page details (description, developer, publisher, co-op and
 * multiplayer flags) without touching any freshness timestamp. Undefined
 * fields are left as they are.
 */
export function updateGameStoreDetails(
  gameId: number,
  data: {
    description?: string;
    developer?: string;
    publisher?: string;
    isCoop?: boolean;
    isMultiplayer?: boolean;
  },
): void {
  const set: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined) set[key] = value;
  }
  if (Object.keys(set).length === 0) return;
  getDb().update(games).set(set).where(eq(games.id, gameId)).run();
}

export function updateManualHltbData(
  gameId: number,
  data: {
    hltbMain?: number | null;
    hltbMainExtra?: number | null;
    hltbCompletionist?: number | null;
  }
): void {
  const db = getDb();
  // Evaluate the resulting row in the UPDATE so omitted fields keep their values.
  const isClearing = sql`(
    ${data.hltbMain === undefined ? games.hltbMain : data.hltbMain} IS NULL AND
    ${data.hltbMainExtra === undefined ? games.hltbMainExtra : data.hltbMainExtra} IS NULL AND
    ${data.hltbCompletionist === undefined ? games.hltbCompletionist : data.hltbCompletionist} IS NULL
  )`;

  db.update(games)
    .set({
      hltbMain: data.hltbMain,
      hltbMainExtra: data.hltbMainExtra,
      hltbCompletionist: data.hltbCompletionist,
      hltbManual: sql`NOT ${isClearing}`,
      hltbLastUpdated: sql`CASE WHEN ${isClearing} THEN NULL ELSE ${new Date().toISOString()} END`,
    })
    .where(eq(games.id, gameId))
    .run();

  // Manual HLTB edit changes the value component → keep the stored deal score
  // (the sort key) in sync with the live badge.
  recomputeLatestSnapshotDealScore(gameId);
}

export function updateGameLastViewedAt(gameId: number): void {
  const db = getDb();
  db.update(games)
    .set({ lastViewedAt: new Date() })
    .where(and(eq(games.id, gameId), eq(games.source, 'lookup')))
    .run();
}

export function setHltbExcluded(gameId: number, excluded: boolean): void {
  const db = getDb();
  db.update(games)
    .set({
      hltbManual: excluded,
      // Excluding marks the game as checked; re-including clears the stamp.
      // Nothing looks story times up automatically any more: this only
      // records the choice made before the scheduled lookup was retired.
      hltbLastUpdated: excluded ? new Date().toISOString() : null,
      hltbMissCount: 0,
    })
    .where(eq(games.id, gameId))
    .run();
}

/** Collection membership is always scoped to the requesting user. */
export function getSteamPlaytimeCoverageRows(userId: string) {
  return getDb().select({
    id: games.id,
    isReleased: games.isReleased,
    releaseDate: games.releaseDate,
    steamPlaytimeMedian: games.steamPlaytimeMedian,
    steamPlaytimeSampleSize: games.steamPlaytimeSampleSize,
    steamPlaytimeUpdatedAt: games.steamPlaytimeUpdatedAt,
    steamPlaytimeMissCount: games.steamPlaytimeMissCount,
    isOwned: userGames.isOwned,
    isWishlisted: userGames.isWishlisted,
    isWatchlisted: userGames.isWatchlisted,
    wishlistRemovedAt: userGames.wishlistRemovedAt,
    isBacklog: sql<boolean>`(${and(...buildGameFilterConditions({ view: 'library', playtimeStatus: 'backlog' }, userId))})`.mapWith(Boolean),
    observation: settings.value,
  }).from(games)
    .innerJoin(userGames, eq(games.id, userGames.gameId))
    .leftJoin(settings, eq(settings.key, sql`${PLAYTIME_OBSERVATION_PREFIX} || ${games.id}`))
    .where(eq(userGames.userId, userId))
    .all();
}

export function getSteamPlaytimeUserIds(): string[] {
  return getDb().select({ id: user.id }).from(user).all().map(row => row.id);
}

/** Failures never advance the sampling backoff or replace a cached median. */
export function recordSteamPlaytimeFailure(gameId: number): void {
  recordSteamPlaytimeObservation(gameId, 'failure');
}

function recordSteamPlaytimeObservation(gameId: number, outcome: PlaytimeObservation['outcome']): void {
  const key = `${PLAYTIME_OBSERVATION_PREFIX}${gameId}`;
  const previous = readPlaytimeObservation(getSetting(key));
  const game = getDb().select({
    median: games.steamPlaytimeMedian,
    sampleSize: games.steamPlaytimeSampleSize,
    updatedAt: games.steamPlaytimeUpdatedAt,
    misses: games.steamPlaytimeMissCount,
  }).from(games).where(eq(games.id, gameId)).get();
  if (!game) return;
  const now = new Date().toISOString();
  // A legacy timestamp after a miss is an attempt, not a known sample date.
  const legacySampleAt = game.median !== null && (game.sampleSize ?? 0) >= STEAM_PLAYTIME_MIN_SAMPLE && !game.misses
    ? game.updatedAt : null;
  // Observations written before `readAt` existed still prove a read when their
  // last outcome was a sample or a small sample.
  const previousReadAt = previous?.readAt ?? (previous && previous.outcome !== 'failure' ? previous.attemptedAt : null);
  setSetting(key, JSON.stringify({
    attemptedAt: now,
    sampledAt: outcome === 'sample' ? now : previous?.sampledAt ?? legacySampleAt,
    outcome,
    failurePending: outcome === 'sample' ? false : outcome === 'failure' || (previous?.failurePending ?? false),
    readAt: outcome === 'failure' ? previousReadAt : now,
  } satisfies PlaytimeObservation));
}

/**
 * The next Steam-review playtime batch, planned by {@link planSteamPlaytimeBatch}.
 *
 * Candidates are games on any user's wishlist (not locally removed) or in any
 * user's library, one row per game however many users or collections hold it:
 * the same membership the Wishlist and Library coverage counts use. Confirmed
 * unreleased games are excluded; an unknown release status is kept. A game is
 * due per {@link steamPlaytimeDueReason}: the normal schedule, or a one-time
 * catch-up for misses recorded before unreadable responses stopped counting.
 */
export function getGamesForSteamPlaytimeSync(
  now: Date = new Date(),
  batchSize: number = STEAM_PLAYTIME_BATCH_SIZE,
): Array<{ id: number; title: string; steamAppId: number; reason: SteamPlaytimeDueReason }> {
  const db = getDb();
  const rows = db
    .select({
      id: games.id,
      title: games.title,
      steamAppId: games.steamAppId,
      isReleased: games.isReleased,
      releaseDate: games.releaseDate,
      reviewCount: games.reviewCount,
      steamPlaytimeMedian: games.steamPlaytimeMedian,
      steamPlaytimeUpdatedAt: games.steamPlaytimeUpdatedAt,
      steamPlaytimeMissCount: games.steamPlaytimeMissCount,
      wishlisted: sql<number>`MAX(CASE WHEN ${userGames.isWishlisted} = 1 AND ${userGames.wishlistRemovedAt} IS NULL THEN 1 ELSE 0 END)`,
      owned: sql<number>`MAX(CASE WHEN ${userGames.isOwned} = 1 THEN 1 ELSE 0 END)`,
      observation: settings.value,
    })
    .from(games)
    .innerJoin(userGames, eq(games.id, userGames.gameId))
    .leftJoin(settings, eq(settings.key, sql`${PLAYTIME_OBSERVATION_PREFIX} || ${games.id}`))
    .where(
      and(
        sql`(${games.isReleased} IS NULL OR ${games.isReleased} = 1)`,
        or(
          and(eq(userGames.isWishlisted, true), isNull(userGames.wishlistRemovedAt)),
          eq(userGames.isOwned, true),
        ),
      )
    )
    .groupBy(games.id)
    .all();

  const candidates = rows.map((row) => {
    const observation = readPlaytimeObservation(row.observation);
    return {
      ...row,
      wishlisted: Number(row.wishlisted) === 1,
      owned: Number(row.owned) === 1,
      lastAttemptAt: observation?.attemptedAt ?? null,
      hasRecordedRead: hasRecordedSteamRead(observation),
    };
  });

  return planSteamPlaytimeBatch(candidates, now, { batchSize })
    .map(({ id, title, steamAppId, reason }) => ({ id, title, steamAppId, reason }));
}

/**
 * Persist the Steam-review playtime median for a game. On a usable sample, store
 * the median (hours) + sample size + timestamp and reset the miss counter; on a
 * miss (no/too-small sample), increment the counter and leave the value alone.
 */
export function updateGameSteamPlaytime(
  gameId: number,
  data: { medianHours: number; sampleSize: number } | null,
): void {
  const db = getDb();
  const missed = data === null;

  db.transaction(() => {
    recordSteamPlaytimeObservation(gameId, missed ? 'small' : 'sample');
    db.update(games)
      .set({
        steamPlaytimeUpdatedAt: new Date().toISOString(),
        // Pre-release misses must not delay the first post-launch sample.
        ...(missed
          ? { steamPlaytimeMissCount: sql`CASE WHEN ${games.isReleased} = 0 THEN COALESCE(${games.steamPlaytimeMissCount}, 0) ELSE COALESCE(${games.steamPlaytimeMissCount}, 0) + 1 END` }
          : {
              steamPlaytimeMedian: data.medianHours,
              steamPlaytimeSampleSize: data.sampleSize,
              steamPlaytimeMissCount: 0,
            }),
      })
      .where(eq(games.id, gameId))
      .run();
  });

  // A new median can change the $/hr value component for games whose source is
  // (or falls back to) steam_reviews, so refresh the stored deal score. A miss
  // leaves the value unchanged.
  if (!missed) recomputeLatestSnapshotDealScore(gameId);
}

/**
 * Record an explicit purchase-basis selection ('auto' | 'hltb' |
 * 'steam_reviews') and stamp when it was made, then refresh the stored deal
 * score so the sort key tracks the badge — exactly as
 * {@link updateManualHltbData} does for a manual HLTB edit. The stamp is what
 * tells a deliberate choice from a legacy default; no insert, conflict update
 * or sync ever writes it. The only other writer is
 * {@link switchToAutomaticBasis}.
 */
export function setPlaytimeSource(gameId: number, source: PlaytimePreference, userId: string): boolean {
  const db = getDb();
  const result = db
    .update(userGames)
    .set({ playtimeSource: source, playtimeSourceChosenAt: new Date().toISOString() })
    .where(and(eq(userGames.gameId, gameId), eq(userGames.userId, userId)))
    .run();

  // No user_games row yet (e.g. a looked-up game) → nothing to set.
  if (result.changes === 0) return false;

  recomputeLatestSnapshotDealScore(gameId, userId);
  return true;
}

// ============================================
// Moving older games to the Automatic basis
// ============================================

/**
 * One user's memberships with the inputs their score reads. The preview, the
 * count and the confirm all read through here, so they see the same rows.
 */
function loadBasisMemberships(userId: string, gameIds?: number[]): BasisMembership[] {
  return getDb()
    .select({
      gameId: games.id,
      title: games.title,
      isOwned: userGames.isOwned,
      isWishlisted: userGames.isWishlisted,
      wishlistRemovedAt: userGames.wishlistRemovedAt,
      isWatchlisted: userGames.isWatchlisted,
      isIgnored: userGames.isIgnored,
      playtimeSource: userGames.playtimeSource,
      playtimeSourceChosenAt: userGames.playtimeSourceChosenAt,
      personalInterest: userGames.personalInterest,
      reviewScore: games.reviewScore,
      hltbMain: games.hltbMain,
      hltbManual: games.hltbManual,
      steamPlaytimeMedian: games.steamPlaytimeMedian,
      steamPlaytimeSampleSize: games.steamPlaytimeSampleSize,
      isReleased: games.isReleased,
    })
    .from(userGames)
    .innerJoin(games, eq(games.id, userGames.gameId))
    .where(
      and(
        eq(userGames.userId, userId),
        gameIds === undefined ? undefined : inArray(userGames.gameId, gameIds),
      ),
    )
    .all()
    .map(({ wishlistRemovedAt, ...row }) => ({
      ...row,
      isOwned: row.isOwned ?? false,
      isWishlisted: (row.isWishlisted ?? false) && wishlistRemovedAt === null,
      isWatchlisted: row.isWatchlisted ?? false,
      isIgnored: row.isIgnored ?? false,
    }));
}

/** How many of this user's older games could move to Automatic. Read-only. */
export function countAutomaticBasisCandidates(userId: string): number {
  return loadBasisMemberships(userId).filter(isBasisCandidate).length;
}

/**
 * What Automatic would change for each of this user's older games. Read-only:
 * nothing here writes, and it reads the saved scoring settings, not the cached
 * copy. One read of memberships and one of latest prices, whatever the count.
 */
export function getAutomaticBasisPreview(userId: string): BasisPreview {
  const config = getScoringConfig({ fresh: true });
  const now = new Date();
  const memberships = loadBasisMemberships(userId);
  const candidates = memberships.filter(isBasisCandidate);
  const wishlist = memberships.filter((m) => m.isWishlisted);
  const prices = getLatestPriceSnapshots([...new Set([...candidates, ...wishlist].map((m) => m.gameId))]);

  const rankedScores = wishlist
    .map((m) => liveBasisScore(m, prices.get(m.gameId) ?? null, config))
    .filter((score) => score !== null)
    .sort((a, b) => b - a);

  return {
    rows: candidates
      .map((m) => rankBasisRow(buildBasisRow(m, prices.get(m.gameId) ?? null, config, now), rankedScores))
      .sort(compareBasisRows),
    rankedCount: rankedScores.length,
  };
}

export type BasisSwitchResult =
  | { ok: true; applied: number[]; alreadyApplied: number[] }
  | { ok: false; rejected: number[] };

/**
 * Move the confirmed games of one user to Automatic, all or nothing.
 *
 * Each entry names a game and the token of the preview row the user saw. Inside
 * one write transaction, every entry is recomputed from live data first: a
 * missing or foreign game, one that is no longer a candidate, or a different
 * token rejects the whole request with nothing written. A game this same
 * confirm already moved is reported, not written again, so a repeat is safe.
 *
 * The stored deal score follows in the same transaction, and a failure there
 * rolls everything back. Nothing is sent. When only the switch lifts a wishlist
 * game at its low to the auto-alert score, its price is recorded as already
 * known, so the next alert check does not announce an old price as a new low.
 * lastAutoAlertAt stays as it was, because no alert was sent.
 */
export function switchToAutomaticBasis(
  entries: Array<{ gameId: number; token: string }>,
  userId: string,
): BasisSwitchResult {
  const db = getDb();
  return db.transaction(
    (): BasisSwitchResult => {
      // Inside the transaction, so the recompute below scores on this same copy.
      const config = getScoringConfig({ fresh: true });
      const now = new Date();
      const gameIds = entries.map((e) => e.gameId);
      const memberships = new Map(loadBasisMemberships(userId, gameIds).map((m) => [m.gameId, m]));
      const pricesBefore = getLatestPriceSnapshots(gameIds);

      const toApply: BasisMembership[] = [];
      const alreadyApplied: number[] = [];
      const rejected: number[] = [];
      for (const { gameId, token } of entries) {
        const row = memberships.get(gameId);
        const price = pricesBefore.get(gameId) ?? null;
        if (!row) {
          rejected.push(gameId);
        } else if (row.playtimeSource === 'auto' && row.playtimeSourceChosenAt !== null) {
          const asPreviewed = buildBasisRow(row, price, config, now, 'hltb');
          if (asPreviewed.token === token) alreadyApplied.push(gameId);
          else rejected.push(gameId);
        } else if (isBasisCandidate(row) && buildBasisRow(row, price, config, now).token === token) {
          toApply.push(row);
        } else {
          rejected.push(gameId);
        }
      }
      if (rejected.length > 0) return { ok: false, rejected };

      const chosenAt = now.toISOString();
      for (const { gameId } of toApply) {
        const result = db
          .update(userGames)
          .set({ playtimeSource: 'auto', playtimeSourceChosenAt: chosenAt })
          .where(
            and(
              eq(userGames.userId, userId),
              eq(userGames.gameId, gameId),
              eq(userGames.playtimeSource, 'hltb'),
              isNull(userGames.playtimeSourceChosenAt),
            ),
          )
          .run();
        if (result.changes !== 1) throw new Error(`Switching game ${gameId} changed ${result.changes} rows, expected 1`);
        recomputeLatestSnapshotDealScore(gameId, userId);
      }

      const pricesAfter = getLatestPriceSnapshots(toApply.map((m) => m.gameId));
      for (const { gameId, isWishlisted } of toApply) {
        const before = pricesBefore.get(gameId);
        const scoreAfter = pricesAfter.get(gameId)?.dealScore ?? null;
        if (!before || !isWishlisted || before.priceCurrent <= 0 || !before.isHistoricalLow) continue;
        const wasBelow = before.dealScore === null || before.dealScore < AUTO_ALERT_MIN_DEAL_SCORE;
        if (!wasBelow || scoreAfter === null || scoreAfter < AUTO_ALERT_MIN_DEAL_SCORE) continue;
        db.update(userGames)
          .set({ lastAutoAlertPrice: before.priceCurrent })
          .where(
            and(
              eq(userGames.userId, userId),
              eq(userGames.gameId, gameId),
              or(isNull(userGames.lastAutoAlertPrice), sql`${userGames.lastAutoAlertPrice} > ${before.priceCurrent}`),
            ),
          )
          .run();
      }

      return { ok: true, applied: toApply.map((m) => m.gameId), alreadyApplied };
    },
    { behavior: 'immediate' },
  );
}

// After this many consecutive failed backfill attempts, stop retrying so we
// don't pound ITAD for games whose itadGameId is permanently bad.
export const PRICE_HISTORY_GIVE_UP_MISSES = 3;

export function getGamesForPriceHistoryBackfill(
  limit: number,
  userId?: string,
): Array<{ id: number; title: string; itadGameId: string }> {
  const db = getDb();
  return db
    .selectDistinct({
      id: games.id,
      title: games.title,
      itadGameId: games.itadGameId,
    })
    .from(games)
    .innerJoin(userGames, eq(games.id, userGames.gameId))
    .where(
      and(
        isNull(games.priceHistoryBackfilledAt),
        sql`${games.itadGameId} IS NOT NULL`,
        sql`COALESCE(${games.priceHistoryMissCount}, 0) < ${PRICE_HISTORY_GIVE_UP_MISSES}`,
        or(
          eq(userGames.isOwned, true),
          eq(userGames.isWishlisted, true),
          eq(userGames.isWatchlisted, true),
        ),
        // Scope to a single user when provided — required for multi-user
        // safety so an authenticated user can't trigger backfill across
        // every other user's library.
        ...(userId !== undefined ? [eq(userGames.userId, userId)] : []),
      ),
    )
    // Process highest-interest games first so the chart fills in for
    // the games the user is most likely to look at
    .orderBy(desc(games.reviewCount))
    .limit(limit)
    .all() as Array<{ id: number; title: string; itadGameId: string }>;
}

/**
 * `itadGameId` is the link the fetch used (null when there was none). A game
 * whose stored link is another one by now is left alone: the result says
 * nothing about the new link.
 */
export function markPriceHistoryBackfilled(gameId: number, itadGameId: string | null): void {
  const db = getDb();
  db.update(games)
    .set({
      priceHistoryBackfilledAt: new Date(),
      priceHistoryMissCount: 0,
    })
    .where(and(eq(games.id, gameId), sql`${games.itadGameId} IS ${itadGameId}`))
    .run();
}

/** Counts a miss only while `itadGameId`, the link that missed, is still the stored one. */
export function incrementPriceHistoryMissCount(gameId: number, itadGameId: string | null): void {
  // Single atomic UPDATE: increment the miss count and, if that puts the game
  // at/over the give-up threshold, stamp `price_history_backfilled_at` in the
  // same statement so the candidate query stops picking it up. Doing both in
  // one statement avoids a race when two callers (cron + manual trigger)
  // operate on the same game.
  //
  // Two regimes share this statement:
  // - Never stamped (the first-pass path): the stamp stays NULL until the miss
  //   count reaches the give-up threshold, then it is written (give-up).
  // - Already stamped (the retry path — a stamped-but-short game whose stamp
  //   aged past BACKFILL_RETRY_COOLDOWN_DAYS): EVERY attempt restarts the
  //   cooldown, so the stamp is refreshed on any miss regardless of the count.
  //   Otherwise a retry that fails with the count still under the threshold
  //   would leave the old stamp in place and be retried again on the very next
  //   page open / nightly selection, breaking the one-call-per-cooldown bound.
  //   (A successful retry refreshes it via markPriceHistoryBackfilled.)
  const db = getDb();
  const nowMs = Date.now();
  db.run(sql`
    UPDATE games
    SET
      price_history_miss_count = COALESCE(price_history_miss_count, 0) + 1,
      price_history_backfilled_at = CASE
        WHEN price_history_backfilled_at IS NOT NULL
          OR COALESCE(price_history_miss_count, 0) + 1 >= ${PRICE_HISTORY_GIVE_UP_MISSES}
        THEN ${nowMs}
        ELSE price_history_backfilled_at
      END
    WHERE id = ${gameId} AND itad_game_id IS ${itadGameId}
  `);
}

/**
 * Stamped games whose backfill stamp is older than `stampedBefore` — the retry
 * pool for the reach-aware self-heal. Returns the launch string and earliest
 * snapshot day so the caller can apply `assessHistoryReach` (release dates are
 * Steam free-text; the rule lives in JS, not here). Same library scope as
 * `getGamesForPriceHistoryBackfill`; never-backfilled games are NOT included
 * (they are that query's job). Bounded by library size — one read per run.
 */
export function getPriceHistoryRetryCandidates(
  stampedBefore: Date,
  userId?: string,
): Array<{
  id: number;
  title: string;
  itadGameId: string;
  releaseDate: string | null;
  earliestSnapshotDate: string | null;
  priceHistoryBackfilledAt: Date;
  priceHistoryMissCount: number;
}> {
  const db = getDb();
  const rows = db
    .selectDistinct({
      id: games.id,
      title: games.title,
      itadGameId: games.itadGameId,
      releaseDate: games.releaseDate,
      earliestSnapshotDate: sql<string | null>`(SELECT MIN(ps.snapshot_date) FROM price_snapshots ps WHERE ps.game_id = ${games.id})`,
      priceHistoryBackfilledAt: games.priceHistoryBackfilledAt,
      priceHistoryMissCount: games.priceHistoryMissCount,
    })
    .from(games)
    .innerJoin(userGames, eq(games.id, userGames.gameId))
    .where(
      and(
        sql`${games.priceHistoryBackfilledAt} IS NOT NULL`,
        sql`${games.priceHistoryBackfilledAt} < ${stampedBefore.getTime()}`,
        sql`${games.itadGameId} IS NOT NULL`,
        or(
          eq(userGames.isOwned, true),
          eq(userGames.isWishlisted, true),
          eq(userGames.isWatchlisted, true),
        ),
        ...(userId !== undefined ? [eq(userGames.userId, userId)] : []),
      ),
    )
    // Oldest stamp first: the games that have waited longest get the retry slots.
    .orderBy(games.priceHistoryBackfilledAt)
    .all();
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    itadGameId: r.itadGameId as string,
    releaseDate: r.releaseDate ?? null,
    earliestSnapshotDate: r.earliestSnapshotDate ?? null,
    priceHistoryBackfilledAt: r.priceHistoryBackfilledAt as Date,
    priceHistoryMissCount: r.priceHistoryMissCount ?? 0,
  }));
}

/** Whether `itadGameId` is still the stored link. A write that depends on it calls this in its transaction. */
export function isStoredLink(gameId: number, itadGameId: string): boolean {
  const row = getDb().select({ link: games.itadGameId }).from(games).where(eq(games.id, gameId)).get();
  return row?.link === itadGameId;
}

/** Runs `write` only while `itadGameId` is still the stored link: the check and the write share one transaction. */
export function writeWhileLinked(gameId: number, itadGameId: string, write: () => void): void {
  getDb().transaction(
    () => {
      if (isStoredLink(gameId, itadGameId)) write();
    },
    { behavior: 'immediate' },
  );
}

/**
 * created_at for a price that replaces one of an earlier link, in the column's own text
 * form plus milliseconds. An alert is stamped in milliseconds, so without them a price
 * stored later in the same second would read as already announced.
 */
function takeoverCreatedAt(): string {
  return new Date().toISOString().slice(0, 23).replace('T', ' ');
}

/**
 * Record today's live price for one store. The price check runs twice a day
 * and both writes share the UTC date, so a conflict upserts the live fields
 * instead of dropping the later check. snapshot_date, game_id and store are left
 * alone. So is created_at, unless the stored row is a price of an earlier link: then
 * this is a new price, and it gets a new created_at. observed_at is stamped on the
 * insert and on the conflict update so the later check is the newest observation.
 * History backfill goes through bulkInsertPriceSnapshots, which leaves observed_at NULL.
 *
 * `fetchedItadId` is the link the price was requested with. It is stored with the
 * price. When the game has another link by now, nothing is written and the result
 * is 'refused'.
 */
export function insertPriceSnapshot(data: {
  gameId: number;
  store: string;
  priceCurrent: number;
  priceRegular: number;
  discountPercent: number;
  currency?: string;
  url?: string;
  isHistoricalLow: boolean;
  historicalLowPrice?: number;
  dealScore?: number;
  fetchedItadId: string;
}): 'stored' | 'refused' {
  const db = getDb();
  const now = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
  const observedAt = new Date().toISOString();
  const currency = data.currency ?? 'USD';
  // Null, not omitted: a later same-day write must clear a field the caller
  // left out, matching what a fresh insert would store.
  const url = data.url ?? null;
  const historicalLowPrice = data.historicalLowPrice ?? null;
  const dealScore = data.dealScore ?? null;

  return db.transaction(
    (): 'stored' | 'refused' => {
      if (!isStoredLink(data.gameId, data.fetchedItadId)) return 'refused';
      db.insert(priceSnapshots)
        .values({
          gameId: data.gameId,
          store: data.store,
          priceCurrent: data.priceCurrent,
          priceRegular: data.priceRegular,
          discountPercent: data.discountPercent,
          currency,
          url,
          isHistoricalLow: data.isHistoricalLow,
          historicalLowPrice,
          dealScore,
          snapshotDate: now,
          observedAt,
          fetchedItadId: data.fetchedItadId,
        })
        .onConflictDoUpdate({
          target: [priceSnapshots.gameId, priceSnapshots.store, priceSnapshots.snapshotDate],
          set: {
            priceCurrent: data.priceCurrent,
            priceRegular: data.priceRegular,
            discountPercent: data.discountPercent,
            currency,
            url,
            isHistoricalLow: data.isHistoricalLow,
            historicalLowPrice,
            dealScore,
            observedAt,
            // SET reads the row as it was; no stored link gives NULL, which keeps created_at.
            createdAt: sql`CASE WHEN ${priceSnapshots.fetchedItadId} <> ${data.fetchedItadId} THEN ${takeoverCreatedAt()} ELSE ${priceSnapshots.createdAt} END`,
            fetchedItadId: data.fetchedItadId,
          },
        })
        .run();
      return 'stored';
    },
    { behavior: 'immediate' },
  );
}

export interface PriceSnapshotInsert {
  gameId: number;
  store: string;
  priceCurrent: number;
  priceRegular: number;
  discountPercent: number;
  currency?: string;
  snapshotDate: string;
}

/**
 * Bulk-insert historical price snapshots, ignoring rows that would collide
 * with the (gameId, store, snapshotDate) unique index. observed_at is left
 * NULL: backfill is not a live observation, and the latest-price rule sorts
 * NULL after any stamped observed_at. Returns inserted vs skipped.
 *
 * A collision with a price of an earlier link is not ignored: the new row takes its
 * place, with every column as a fresh insert would store it, and counts as inserted.
 *
 * `fetchedItadId` is the link the history was requested with, stored with every
 * row. When a game in `rows` has another link by now, nothing is written and the
 * result is 'refused'. The check and all rows share one transaction, so a failure
 * leaves none of them.
 */
export function bulkInsertPriceSnapshots(
  rows: PriceSnapshotInsert[],
  fetchedItadId: string,
): { inserted: number; skipped: number } | 'refused' {
  if (rows.length === 0) return { inserted: 0, skipped: 0 };
  const db = getDb();
  const gameIds = [...new Set(rows.map((r) => r.gameId))];

  // Chunk to keep SQLite happy with very large arrays (e.g. multi-store
  // multi-year history can run into the thousands per game).
  const CHUNK = 500;
  return db.transaction(
    (): { inserted: number; skipped: number } | 'refused' => {
      if (!gameIds.every((gameId) => isStoredLink(gameId, fetchedItadId))) return 'refused';

      const createdAt = takeoverCreatedAt();
      let inserted = 0;
      for (let i = 0; i < rows.length; i += CHUNK) {
        const chunk = rows.slice(i, i + CHUNK);
        const result = db
          .insert(priceSnapshots)
          .values(
            chunk.map((r) => ({
              gameId: r.gameId,
              store: r.store,
              priceCurrent: r.priceCurrent,
              priceRegular: r.priceRegular,
              discountPercent: r.discountPercent,
              currency: r.currency ?? 'USD',
              snapshotDate: r.snapshotDate,
              fetchedItadId,
            }))
          )
          .onConflictDoUpdate({
            target: [priceSnapshots.gameId, priceSnapshots.store, priceSnapshots.snapshotDate],
            set: {
              priceCurrent: sql`excluded.price_current`,
              priceRegular: sql`excluded.price_regular`,
              discountPercent: sql`excluded.discount_percent`,
              currency: sql`excluded.currency`,
              url: null,
              isHistoricalLow: false,
              historicalLowPrice: null,
              dealScore: null,
              observedAt: null,
              createdAt,
              fetchedItadId,
            },
            // Only a price of an earlier link; false for the same link and for none.
            setWhere: sql`${priceSnapshots.fetchedItadId} <> ${fetchedItadId}`,
          })
          .run();
        inserted += result.changes;
      }
      return { inserted, skipped: rows.length - inserted };
    },
    { behavior: 'immediate' },
  );
}

export function getGameItadInfo(
  gameId: number
): { id: number; steamAppId: number; itadGameId: string | null; title: string } | null {
  const db = getDb();
  const row = db
    .select({ id: games.id, steamAppId: games.steamAppId, itadGameId: games.itadGameId, title: games.title })
    .from(games)
    .where(eq(games.id, gameId))
    .get();
  return row ?? null;
}

/** Cheap existence check for a game row (used to keep 404 semantics on PATCH). */
export function gameExists(gameId: number): boolean {
  const db = getDb();
  return (
    db.select({ id: games.id }).from(games).where(eq(games.id, gameId)).get() != null
  );
}

/**
 * Game fields needed to drive the on-demand price-history backfill (ensure-history
 * route): the backfill stamp/miss-count plus the launch string and earliest
 * snapshot day the route feeds to `assessHistoryReach`.
 */
export function getGameBackfillState(gameId: number): {
  id: number;
  steamAppId: number;
  itadGameId: string | null;
  priceHistoryBackfilledAt: Date | null;
  priceHistoryMissCount: number;
  releaseDate: string | null;
  earliestSnapshotDate: string | null;
} | null {
  const db = getDb();
  const row = db
    .select({
      id: games.id,
      steamAppId: games.steamAppId,
      itadGameId: games.itadGameId,
      priceHistoryBackfilledAt: games.priceHistoryBackfilledAt,
      priceHistoryMissCount: games.priceHistoryMissCount,
      releaseDate: games.releaseDate,
      earliestSnapshotDate: sql<string | null>`(SELECT MIN(ps.snapshot_date) FROM price_snapshots ps WHERE ps.game_id = ${games.id})`,
    })
    .from(games)
    .where(eq(games.id, gameId))
    .get();
  if (!row) return null;
  return {
    ...row,
    priceHistoryMissCount: row.priceHistoryMissCount ?? 0,
    releaseDate: row.releaseDate ?? null,
    earliestSnapshotDate: row.earliestSnapshotDate ?? null,
  };
}

export function getLatestPriceSnapshots(gameIds: number[]): Map<number, PriceSnapshotRow> {
  if (gameIds.length === 0) return new Map();

  const db = getDb();

  // One row per game: the shared latest-price id.
  const rows = db
    .select()
    .from(priceSnapshots)
    .where(sql`${priceSnapshots.id} IN ${latestSnapshotIdsSql(gameIds)}`)
    .all();

  const result = new Map<number, PriceSnapshotRow>();
  for (const row of rows) {
    result.set(row.gameId, {
      id: row.id,
      gameId: row.gameId,
      store: row.store,
      priceCurrent: row.priceCurrent,
      priceRegular: row.priceRegular,
      discountPercent: row.discountPercent ?? 0,
      currency: row.currency ?? 'USD',
      url: row.url,
      isHistoricalLow: row.isHistoricalLow ?? false,
      historicalLowPrice: row.historicalLowPrice,
      dealScore: row.dealScore,
      snapshotDate: row.snapshotDate,
      observedAt: row.observedAt,
    });
  }
  return result;
}

/**
 * The chart's prices: the lowest one of each day across all stores, newest day first.
 *
 * The one read that also returns prices of an earlier link, marked `isEarlierLink`, and only for
 * days before the first day with a price that counts (currentLinkSql). That day is found over all
 * stored prices, before `limit`. Without such a day there is no price to return.
 */
export function getPriceHistory(gameId: number, limit: number = 90): PriceSnapshotRow[] {
  const db = getDb();

  interface RawRow {
    id: number;
    gameId: number;
    store: string;
    priceCurrent: number;
    priceRegular: number;
    discountPercent: number;
    currency: string;
    url: string | null;
    isHistoricalLow: number;
    historicalLowPrice: number | null;
    dealScore: number | null;
    snapshotDate: string;
    isCurrentLink: number | null;
  }

  const rows = db.all(sql`
    SELECT
      ps.id,
      ps.game_id as gameId,
      ps.store,
      ps.price_current as priceCurrent,
      ps.price_regular as priceRegular,
      ps.discount_percent as discountPercent,
      ps.currency,
      ps.url,
      ps.is_historical_low as isHistoricalLow,
      ps.historical_low_price as historicalLowPrice,
      ps.deal_score as dealScore,
      ps.snapshot_date as snapshotDate,
      ${currentLinkSql(sql`ps`)} as isCurrentLink
    FROM price_snapshots ps
    WHERE ps.game_id = ${gameId}
      AND ps.id = (
        SELECT ps2.id FROM price_snapshots ps2
        WHERE ps2.game_id = ${gameId}
          AND ps2.snapshot_date = ps.snapshot_date
          AND (${currentLinkSql(sql`ps2`)}
            OR ps2.snapshot_date < (
              SELECT MIN(ps_first.snapshot_date) FROM price_snapshots ps_first
              WHERE ps_first.game_id = ${gameId} AND ${currentLinkSql(sql`ps_first`)}
            ))
        ORDER BY ps2.price_current ASC
        LIMIT 1
      )
    ORDER BY ps.snapshot_date DESC
    LIMIT ${limit}
  `) as RawRow[];

  return rows.map((row) => ({
    id: row.id,
    gameId: row.gameId,
    store: row.store,
    priceCurrent: row.priceCurrent,
    priceRegular: row.priceRegular,
    discountPercent: row.discountPercent ?? 0,
    currency: row.currency ?? 'USD',
    url: row.url,
    isHistoricalLow: Boolean(row.isHistoricalLow),
    historicalLowPrice: row.historicalLowPrice,
    dealScore: row.dealScore,
    snapshotDate: row.snapshotDate,
    isEarlierLink: !row.isCurrentLink,
  }));
}

/**
 * Inputs for the price-recurrence rule, for many games in one read.
 *
 * One statement returns every price row on or before `asOf` for `gameIds`,
 * tagged with the game's shared latest-price row id (latestSnapshotIdSql, the
 * row cards show), its launch string and backfill stamp, and whether each row
 * is live (observed_at set, or created on its own snapshot day). Rows of an earlier
 * link are left out (currentLinkSql), as if they were not stored. Games with no
 * row get no entry. Only USD rows reach the rule; the snapshot count, reach and
 * continuity read every row, as the alert floor does.
 */
export function getPriceRecurrenceInputs(gameIds: number[], asOf: string): Map<number, PriceRecurrenceInput> {
  const result = new Map<number, PriceRecurrenceInput>();
  const ids = [...new Set(gameIds)];
  if (ids.length === 0) return result;

  const db = getDb();

  interface RawRow {
    gameId: number;
    releaseDate: string | null;
    backfilledAt: number | null;
    backfillMissCount: number;
    currentId: number | null;
    id: number;
    store: string;
    priceCurrent: number;
    priceRegular: number;
    discountPercent: number | null;
    currency: string | null;
    snapshotDate: string;
    isLive: number;
  }

  // MATERIALIZED keeps the latest-price pick at one run per game. Without it SQLite
  // merges cur into the join and runs the pick again for every history row.
  const rows = db.all(sql`
    WITH cur AS MATERIALIZED (
      SELECT
        g.id AS game_id,
        g.release_date AS release_date,
        g.price_history_backfilled_at AS backfilled_at,
        COALESCE(g.price_history_miss_count, 0) AS backfill_miss_count,
        ${latestSnapshotIdSql(sql`g.id`, asOf)} AS current_id
      FROM games g
      WHERE g.id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
    )
    SELECT
      cur.game_id AS gameId,
      cur.release_date AS releaseDate,
      cur.backfilled_at AS backfilledAt,
      cur.backfill_miss_count AS backfillMissCount,
      cur.current_id AS currentId,
      ps.id,
      ps.store,
      ps.price_current AS priceCurrent,
      ps.price_regular AS priceRegular,
      ps.discount_percent AS discountPercent,
      ps.currency,
      ps.snapshot_date AS snapshotDate,
      CASE WHEN ps.observed_at IS NOT NULL OR date(ps.created_at) = ps.snapshot_date THEN 1 ELSE 0 END AS isLive
    FROM cur
    INNER JOIN price_snapshots ps
      ON ps.game_id = cur.game_id AND ps.snapshot_date <= ${asOf}
    WHERE ${currentLinkSql(sql`ps`)}
    ORDER BY cur.game_id, ps.snapshot_date, ps.id
  `) as RawRow[];

  const byGame = new Map<number, RawRow[]>();
  for (const row of rows) {
    const bucket = byGame.get(row.gameId);
    if (bucket) bucket.push(row);
    else byGame.set(row.gameId, [row]);
  }

  const minSnapshots = parseMinSnapshots(getSetting('min_snapshots_for_atl_alert'));
  const toRecurrenceRow = (r: RawRow): RecurrenceRow => ({
    store: r.store,
    date: r.snapshotDate,
    priceCurrent: r.priceCurrent,
    priceRegular: r.priceRegular,
    discountPercent: r.discountPercent ?? 0,
    isLive: r.isLive === 1,
  });

  for (const [gameId, gameRows] of byGame) {
    const first = gameRows[0];
    const rowDates = gameRows.map((r) => r.snapshotDate);
    const usd = gameRows.filter((r) => (r.currency ?? 'USD') === 'USD');
    const currentRow = usd.find((r) => r.id === r.currentId);
    // A stamp also records give-ups and empty pulls. Only a successful attempt
    // with usable backfill rows reaching launch can waive the gap check.
    const backfillReach = assessHistoryReach({
      releaseDate: first.releaseDate,
      earliestSnapshotDate: usd.find((r) => r.isLive === 0 && !isTemporaryFree(r))?.snapshotDate,
    });
    const fullyBackfilled = first.backfilledAt != null
      && first.backfillMissCount === 0
      && backfillReach.status === 'reaches-launch';
    result.set(gameId, {
      rows: usd.map(toRecurrenceRow),
      current: currentRow ? toRecurrenceRow(currentRow) : null,
      asOf,
      // Rows arrive date-ascending, so the first is the earliest.
      reach: assessHistoryReach({ releaseDate: first.releaseDate, earliestSnapshotDate: first.snapshotDate }),
      snapshotCount: gameRows.length,
      minSnapshots,
      continuityOk: historyHasContinuity({ rowDates, backfilled: fullyBackfilled, asOf }),
    });
  }

  return result;
}

/**
 * Classify each game's current price as a new low, a repeat, or not
 * judgeable (see src/lib/scoring/priceRecurrence.ts). One read for all games.
 */
export function getPriceRecurrence(gameIds: number[], asOf: string): Map<number, PriceRecurrence> {
  const result = new Map<number, PriceRecurrence>();
  for (const [gameId, input] of getPriceRecurrenceInputs(gameIds, asOf)) {
    result.set(gameId, computePriceRecurrence(input));
  }
  return result;
}

// ============================================
// Playtime Snapshots — time-series + realized-value derivations
// ============================================
// Steam library-sync OVERWRITES user_games.playtimeMinutes each run, destroying
// the prior total. These rows preserve the pre-overwrite series so Hoard can
// measure realized value over time the way price_snapshots preserve price
// history. Written per game per sync (src/lib/sync/library.ts), deduped per
// (game, user, day), pruned after 180 days (price history is never pruned).

/** YYYY-MM-DD for `days` ago (UTC), matching the snapshotDate format. */
function daysAgoDate(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString().split('T')[0];
}

/**
 * Record a playtime data point for a game. Called during library-sync BEFORE
 * upsertUserGame overwrites the stored total, so the accumulating series is the
 * history the old code destroyed. Deduped on (gameId, userId, snapshotDate): a
 * second sync the same day is a no-op (first-write-wins) via onConflictDoNothing.
 * Price snapshots do not share this rule: insertPriceSnapshot upserts the day's
 * live price fields.
 */
export function insertPlaytimeSnapshot(data: {
  gameId: number;
  userId: string;
  playtimeMinutes: number;
  recentMinutes?: number;
  lastPlayed?: string;
  snapshotDate?: string;
}): void {
  const db = getDb();
  const snapshotDate = data.snapshotDate ?? new Date().toISOString().split('T')[0]; // YYYY-MM-DD

  db.insert(playtimeSnapshots)
    .values({
      gameId: data.gameId,
      userId: data.userId,
      playtimeMinutes: data.playtimeMinutes,
      recentMinutes: data.recentMinutes ?? 0,
      lastPlayed: data.lastPlayed,
      snapshotDate,
    })
    .onConflictDoNothing({
      target: [playtimeSnapshots.gameId, playtimeSnapshots.userId, playtimeSnapshots.snapshotDate],
    })
    .run();
}

export interface PlaytimeSnapshotRow {
  snapshotDate: string;
  playtimeMinutes: number;
  recentMinutes: number;
  lastPlayed: string | null;
}

/**
 * Full playtime series for a game (oldest → newest), capped at the `limit` most
 * recent points. Mirrors getPriceHistory.
 */
export function getPlaytimeHistory(gameId: number, userId: string, limit = 180): PlaytimeSnapshotRow[] {
  const db = getDb();
  const rows = db
    .select({
      snapshotDate: playtimeSnapshots.snapshotDate,
      playtimeMinutes: playtimeSnapshots.playtimeMinutes,
      recentMinutes: playtimeSnapshots.recentMinutes,
      lastPlayed: playtimeSnapshots.lastPlayed,
    })
    .from(playtimeSnapshots)
    .where(and(eq(playtimeSnapshots.gameId, gameId), eq(playtimeSnapshots.userId, userId)))
    .orderBy(desc(playtimeSnapshots.snapshotDate))
    .limit(limit)
    .all();

  return rows
    .map((r) => ({
      snapshotDate: r.snapshotDate,
      playtimeMinutes: r.playtimeMinutes,
      recentMinutes: r.recentMinutes ?? 0,
      lastPlayed: r.lastPlayed,
    }))
    .reverse(); // oldest → newest
}

export interface PlaytimeWindow {
  baselineMinutes: number; // cumulative total as the window opened
  latestMinutes: number; // most recent cumulative total
  gainedMinutes: number; // max(0, latest - baseline)
}

/**
 * How much playtime a game gained since `sinceDate` (YYYY-MM-DD).
 * Baseline = the most recent snapshot on/before the cutoff (the total as the
 * window opened); if none exists, the earliest snapshot after it (best
 * available — we can't know playtime before our first sample). Gain is clamped
 * ≥0 to absorb Steam refunds / playtime resets. Returns null when the game has
 * no snapshots at all.
 */
export function getPlaytimeWindow(gameId: number, userId: string, sinceDate: string): PlaytimeWindow | null {
  const db = getDb();

  const latest = db
    .select({ playtimeMinutes: playtimeSnapshots.playtimeMinutes })
    .from(playtimeSnapshots)
    .where(and(eq(playtimeSnapshots.gameId, gameId), eq(playtimeSnapshots.userId, userId)))
    .orderBy(desc(playtimeSnapshots.snapshotDate))
    .limit(1)
    .get();

  if (!latest) return null;

  // Most recent snapshot at/before the window start = the total as the window opened.
  let baselineRow = db
    .select({ playtimeMinutes: playtimeSnapshots.playtimeMinutes })
    .from(playtimeSnapshots)
    .where(
      and(
        eq(playtimeSnapshots.gameId, gameId),
        eq(playtimeSnapshots.userId, userId),
        sql`${playtimeSnapshots.snapshotDate} <= ${sinceDate}`,
      ),
    )
    .orderBy(desc(playtimeSnapshots.snapshotDate))
    .limit(1)
    .get();

  // No pre-window sample: fall back to the earliest sample we do have. Gain is
  // then measured from first observation, never from an assumed zero.
  if (!baselineRow) {
    baselineRow = db
      .select({ playtimeMinutes: playtimeSnapshots.playtimeMinutes })
      .from(playtimeSnapshots)
      .where(and(eq(playtimeSnapshots.gameId, gameId), eq(playtimeSnapshots.userId, userId)))
      .orderBy(asc(playtimeSnapshots.snapshotDate))
      .limit(1)
      .get();
  }

  const baselineMinutes = baselineRow?.playtimeMinutes ?? latest.playtimeMinutes;
  const gainedMinutes = Math.max(0, latest.playtimeMinutes - baselineMinutes);
  return { baselineMinutes, latestMinutes: latest.playtimeMinutes, gainedMinutes };
}

export type PlaytimeMomentum = 'playing' | 'cooling' | 'dormant' | 'untouched';

/**
 * Classify a game's momentum from playtime deltas. Maps the audit's
 * playing/dormant/dropped-off onto four honest buckets:
 *   playing   — gained time this week, or Steam reports 2-week activity
 *   cooling   — no gain this week but gained within the month
 *   dormant   — meaningfully played before, but quiet for a month (the
 *               backlog-staleness / "dropped-off" signal)
 *   untouched — owned but effectively never played
 * Pure and DB-free so it's unit-testable in isolation.
 */
export function classifyPlaytimeMomentum(input: {
  gainedThisWeek: number; // minutes
  gainedThisMonth: number; // minutes
  totalMinutes: number;
  recentMinutes: number; // Steam rolling 2-week
}): PlaytimeMomentum {
  const MEANINGFUL_MINUTES = 60; // < 1h ever ≈ never really started
  if (input.gainedThisWeek > 0 || input.recentMinutes > 0) return 'playing';
  if (input.gainedThisMonth > 0) return 'cooling';
  if (input.totalMinutes >= MEANINGFUL_MINUTES) return 'dormant';
  return 'untouched';
}

export interface PlaytimeValueAccrual {
  pricePaid: number;
  dollarsPerHourNow: number;
  dollarsPerHourMonthAgo: number | null; // null when no hours a month ago
  improved: boolean; // $/hr now < $/hr a month ago → value accruing
}

export interface GamePlaytimeInsight {
  gameId: number;
  totalMinutes: number;
  hoursThisWeek: number; // hours gained, rounded to 0.1
  hoursThisMonth: number;
  momentum: PlaytimeMomentum;
  valueAccrual: PlaytimeValueAccrual | null; // null unless pricePaid known & played
}

const PLAYTIME_WEEK_DAYS = 7;
const PLAYTIME_MONTH_DAYS = 30;

function roundHours(minutes: number): number {
  return Math.round((minutes / 60) * 10) / 10;
}

/**
 * Per-game realized-value derivations from the snapshot series: hours gained
 * this week/month, momentum, and $/hr value-accrual (when the user has entered
 * pricePaid). Surface-ready for a detail-page card; the consuming UI is a later
 * item. Returns null when the game has no snapshots yet.
 */
export function getGamePlaytimeInsight(gameId: number, userId: string): GamePlaytimeInsight | null {
  const db = getDb();
  const weekWindow = getPlaytimeWindow(gameId, userId, daysAgoDate(PLAYTIME_WEEK_DAYS));
  if (!weekWindow) return null;
  const monthWindow = getPlaytimeWindow(gameId, userId, daysAgoDate(PLAYTIME_MONTH_DAYS));

  const latest = db
    .select({
      playtimeMinutes: playtimeSnapshots.playtimeMinutes,
      recentMinutes: playtimeSnapshots.recentMinutes,
    })
    .from(playtimeSnapshots)
    .where(and(eq(playtimeSnapshots.gameId, gameId), eq(playtimeSnapshots.userId, userId)))
    .orderBy(desc(playtimeSnapshots.snapshotDate))
    .limit(1)
    .get();

  const totalMinutes = latest?.playtimeMinutes ?? weekWindow.latestMinutes;
  const recentMinutes = latest?.recentMinutes ?? 0;
  const gainedThisWeek = weekWindow.gainedMinutes;
  const gainedThisMonth = monthWindow?.gainedMinutes ?? gainedThisWeek;

  const momentum = classifyPlaytimeMomentum({
    gainedThisWeek,
    gainedThisMonth,
    totalMinutes,
    recentMinutes,
  });

  // Value accrual: realized $/hr now vs a month ago. Needs a user-entered price
  // and non-zero hours. As hours grow, $/hr falls — that fall is the value accruing.
  let valueAccrual: PlaytimeValueAccrual | null = null;
  const ug = db
    .select({ pricePaid: userGames.pricePaid })
    .from(userGames)
    .where(and(eq(userGames.gameId, gameId), eq(userGames.userId, userId)))
    .get();
  const pricePaid = ug?.pricePaid ?? null;
  if (pricePaid != null && pricePaid > 0 && totalMinutes > 0) {
    const dollarsPerHourNow = pricePaid / (totalMinutes / 60);
    const monthAgoMinutes = monthWindow?.baselineMinutes ?? totalMinutes;
    const dollarsPerHourMonthAgo = monthAgoMinutes > 0 ? pricePaid / (monthAgoMinutes / 60) : null;
    valueAccrual = {
      pricePaid,
      dollarsPerHourNow: Math.round(dollarsPerHourNow * 100) / 100,
      dollarsPerHourMonthAgo:
        dollarsPerHourMonthAgo != null ? Math.round(dollarsPerHourMonthAgo * 100) / 100 : null,
      improved: dollarsPerHourMonthAgo != null && dollarsPerHourNow < dollarsPerHourMonthAgo,
    };
  }

  return {
    gameId,
    totalMinutes,
    hoursThisWeek: roundHours(gainedThisWeek),
    hoursThisMonth: roundHours(gainedThisMonth),
    momentum,
    valueAccrual,
  };
}

export interface PlaytimeRecapGainer {
  gameId: number;
  title: string;
  hoursThisWeek: number;
}

export interface LibraryPlaytimeRecap {
  hoursThisWeek: number;
  hoursThisMonth: number;
  gamesPlayedThisWeek: number;
  topGainers: PlaytimeRecapGainer[]; // most hours gained this week, desc
}

/**
 * Small dashboard rollup over the whole library: total hours gained this
 * week/month, how many games saw play this week, and the week's top gainers.
 * Only games with a snapshot inside the month window are candidates (a game with
 * no recent sample gained nothing to report). Iterates per candidate game at
 * single-user scale — deliberately readable over a windowed mega-query, matching
 * the repo's single-user performance posture (plans/30-performance).
 */
export function getLibraryPlaytimeRecap(
  userId: string,
  opts: { weekDays?: number; monthDays?: number; topN?: number } = {},
): LibraryPlaytimeRecap {
  const db = getDb();
  const weekDays = opts.weekDays ?? PLAYTIME_WEEK_DAYS;
  const monthDays = opts.monthDays ?? PLAYTIME_MONTH_DAYS;
  const topN = opts.topN ?? 5;
  const weekCutoff = daysAgoDate(weekDays);
  const monthCutoff = daysAgoDate(monthDays);

  // Candidate games: any snapshot inside the month window (indexed range scan).
  const candidates = db
    .selectDistinct({ gameId: playtimeSnapshots.gameId })
    .from(playtimeSnapshots)
    .where(
      and(
        eq(playtimeSnapshots.userId, userId),
        sql`${playtimeSnapshots.snapshotDate} >= ${monthCutoff}`,
      ),
    )
    .all();

  let weekMinutes = 0;
  let monthMinutes = 0;
  let gamesPlayedThisWeek = 0;
  const gainers: { gameId: number; weekMinutes: number }[] = [];

  for (const { gameId } of candidates) {
    const week = getPlaytimeWindow(gameId, userId, weekCutoff);
    const month = getPlaytimeWindow(gameId, userId, monthCutoff);
    const wk = week?.gainedMinutes ?? 0;
    const mo = month?.gainedMinutes ?? 0;
    weekMinutes += wk;
    monthMinutes += mo;
    if (wk > 0) {
      gamesPlayedThisWeek++;
      gainers.push({ gameId, weekMinutes: wk });
    }
  }

  gainers.sort((a, b) => b.weekMinutes - a.weekMinutes);
  const top = gainers.slice(0, topN);
  const titlesById = new Map<number, string>();
  if (top.length > 0) {
    const rows = db
      .select({ id: games.id, title: games.title })
      .from(games)
      .where(
        inArray(
          games.id,
          top.map((g) => g.gameId),
        ),
      )
      .all();
    for (const r of rows) titlesById.set(r.id, r.title);
  }

  return {
    hoursThisWeek: roundHours(weekMinutes),
    hoursThisMonth: roundHours(monthMinutes),
    gamesPlayedThisWeek,
    topGainers: top.map((g) => ({
      gameId: g.gameId,
      title: titlesById.get(g.gameId) ?? 'Unknown',
      hoursThisWeek: roundHours(g.weekMinutes),
    })),
  };
}

/**
 * Prune old playtime snapshots, keeping only the most recent N days.
 * Returns the number of rows deleted.
 */
export function pruneOldPlaytimeSnapshots(retainDays = 180): number {
  const db = getDb();
  const cutoff = daysAgoDate(retainDays);
  const result = db
    .delete(playtimeSnapshots)
    .where(sql`${playtimeSnapshots.snapshotDate} < ${cutoff}`)
    .run();
  return result.changes;
}

/**
 * The monthly snapshot-prune task. Prunes playtime snapshots only: price
 * snapshots are never pruned, because the backfilled ITAD history in that
 * table is the evidence behind every all-time-low claim and reaches back to
 * launch. Pruning it made backfilled games read as short history.
 */
export function runSnapshotPrune(): { deletedPlaytime: number } {
  return { deletedPlaytime: pruneOldPlaytimeSnapshots(180) };
}

// ============================================
// Up Next — the small "what should I play now?" queue (issues #12 and #13)
// ============================================

export interface UpNextQueueEntry {
  gameId: number;
  steamAppId: number;
  title: string;
  headerImageUrl?: string;
  bucket: UpNextBucket;
  reason: string;
  score: number;
}

/**
 * Momentum for an owned game, cheaply. Steam's rolling 2-week counter settles
 * 'playing' with no snapshot lookup; only invested-but-quiet games pay for the
 * playtime-snapshot window queries that separate cooling from dormant.
 */
function momentumForOwnedGame(
  gameId: number,
  userId: string,
  totalMinutes: number,
  recentMinutes: number,
): { momentum: Momentum; gainedThisWeek: number; gainedThisMonth: number } {
  if (recentMinutes > 0) {
    return { momentum: 'playing', gainedThisWeek: 0, gainedThisMonth: 0 };
  }
  if (totalMinutes < MEANINGFUL_MINUTES) {
    return { momentum: 'untouched', gainedThisWeek: 0, gainedThisMonth: 0 };
  }
  const week = getPlaytimeWindow(gameId, userId, daysAgoDate(PLAYTIME_WEEK_DAYS));
  const month = getPlaytimeWindow(gameId, userId, daysAgoDate(PLAYTIME_MONTH_DAYS));
  const gainedThisWeek = week?.gainedMinutes ?? 0;
  const gainedThisMonth = month?.gainedMinutes ?? 0;
  return {
    momentum: classifyPlaytimeMomentum({ gainedThisWeek, gainedThisMonth, totalMinutes, recentMinutes }),
    gainedThisWeek,
    gainedThisMonth,
  };
}

interface UpNextRow {
  id: number;
  steamAppId: number;
  title: string;
  headerImageUrl: string | null;
  reviewScore: number | null;
  hltbMain: number | null;
  steamPlaytimeMedian: number | null;
  isReleased: boolean | null;
  playtimeSource: string | null;
  playtimeMinutes: number | null;
  playtimeRecentMinutes: number | null;
  personalInterest: number | null;
  completionStatus: string | null;
  backlogState: string | null;
  priority: number | null;
  lastPlayed: string | null;
}

export interface UpNextComputed {
  candidate: UpNextCandidate;
  row: UpNextRow;
  momentum: Momentum;
  invested: boolean;
  gainedThisWeek: number;
  gainedThisMonth: number;
  effectiveHours: number | null;
  lastPlayedDaysAgo: number | null;
}

/**
 * Assemble the per-game facts the Up-Next surface needs: story hours (never
 * the reviewer median), snapshot-derived momentum + recency deltas,
 * and dormancy. Score is filled in by the caller so both the baseline
 * and the learned ranker can reuse this exact candidate assembly.
 */
function computeUpNextFacts(userId: string): UpNextComputed[] {
  const db = getDb();
  const rows = db
    .select({
      id: games.id,
      steamAppId: games.steamAppId,
      title: games.title,
      headerImageUrl: games.headerImageUrl,
      reviewScore: games.reviewScore,
      hltbMain: games.hltbMain,
      steamPlaytimeMedian: games.steamPlaytimeMedian,
      isReleased: games.isReleased,
      playtimeSource: userGames.playtimeSource,
      playtimeMinutes: userGames.playtimeMinutes,
      playtimeRecentMinutes: userGames.playtimeRecentMinutes,
      personalInterest: userGames.personalInterest,
      completionStatus: userGames.completionStatus,
      backlogState: userGames.backlogState,
      priority: userGames.priority,
      lastPlayed: userGames.lastPlayed,
    })
    .from(games)
    .innerJoin(userGames, and(eq(games.id, userGames.gameId), eq(userGames.userId, userId)))
    .where(and(eq(userGames.isOwned, true), or(isNull(userGames.isIgnored), eq(userGames.isIgnored, false))))
    .all();

  const nowMs = Date.now();
  const out: UpNextComputed[] = [];

  for (const r of rows) {
    const completionStatus: CompletionStatus = isCompletionStatus(r.completionStatus)
      ? r.completionStatus
      : 'unplayed';
    // Cheap pre-filter — skip games that can never surface before doing snapshot work.
    if (
      completionStatus === 'beaten' ||
      completionStatus === 'completed' ||
      completionStatus === 'abandoned'
    ) {
      continue;
    }
    const backlogState = isBacklogState(r.backlogState) ? r.backlogState : null;
    if (backlogState === 'dropped' || backlogState === 'snoozed') continue;

    const totalMinutes = r.playtimeMinutes ?? 0;
    const recentMinutes = r.playtimeRecentMinutes ?? 0;
    const invested = totalMinutes >= MEANINGFUL_MINUTES;
    const { momentum, gainedThisWeek, gainedThisMonth } = momentumForOwnedGame(
      r.id,
      userId,
      totalMinutes,
      recentMinutes,
    );
    // Story hours only: completion ratio, "finish soon" and the remaining-hours
    // reason are story-progress claims, and reviewer playtime never makes one.
    const effectiveHours = storyHours(r);
    // Guard against a malformed lastPlayed: an unparseable date yields NaN,
    // which would otherwise flow into the ranker and poison the whole score.
    const parsedLastPlayed = r.lastPlayed ? Date.parse(r.lastPlayed) : NaN;
    const lastPlayedDaysAgo = Number.isFinite(parsedLastPlayed)
      ? Math.max(0, Math.floor((nowMs - parsedLastPlayed) / 86_400_000))
      : null;
    const personalInterest = r.personalInterest ?? 3;

    out.push({
      row: r,
      momentum,
      invested,
      gainedThisWeek,
      gainedThisMonth,
      effectiveHours,
      lastPlayedDaysAgo,
      candidate: {
        gameId: r.id,
        title: r.title,
        completionStatus,
        backlogState,
        priority: r.priority ?? null,
        playtimeMinutes: totalMinutes,
        effectiveHours,
        reviewScore: r.reviewScore ?? null,
        personalInterest,
        momentum,
        lastPlayedDaysAgo,
        score: 0, // set by the caller
      },
    });
  }

  return out;
}

/**
 * Implicit genre affinity from where the user actually spends hours: each
 * genre's share of total played minutes across the owned library, normalised to
 * 0..1 against the top genre. Zero-triage personalisation — no ratings needed.
 */
export function computeGenreAffinity(userId: string): Map<string, number> {
  const db = getDb();
  const rows = db
    .select({
      genre: tags.name,
      total: sql<number>`SUM(${userGames.playtimeMinutes})`,
    })
    .from(userGames)
    .innerJoin(gameTags, eq(gameTags.gameId, userGames.gameId))
    .innerJoin(tags, eq(tags.id, gameTags.tagId))
    .where(
      and(
        eq(userGames.userId, userId),
        eq(userGames.isOwned, true),
        eq(tags.type, 'genre'),
        sql`${userGames.playtimeMinutes} > 0`,
      ),
    )
    .groupBy(tags.name)
    .all();

  const map = new Map<string, number>();
  let max = 0;
  for (const r of rows) {
    const total = r.total ?? 0;
    if (total > max) max = total;
  }
  if (max <= 0) return map;
  for (const r of rows) {
    map.set(r.genre.toLowerCase(), (r.total ?? 0) / max);
  }
  return map;
}

/** Genres (lower-cased type='genre' tags) for a set of games, batched. */
function getGenresForGames(gameIds: number[]): Map<number, string[]> {
  const map = new Map<number, string[]>();
  if (gameIds.length === 0) return map;
  const db = getDb();
  const rows = db
    .select({ gameId: gameTags.gameId, name: tags.name })
    .from(gameTags)
    .innerJoin(tags, eq(tags.id, gameTags.tagId))
    .where(and(inArray(gameTags.gameId, gameIds), eq(tags.type, 'genre')))
    .all();
  for (const r of rows) {
    const list = map.get(r.gameId) ?? [];
    list.push(r.name);
    map.set(r.gameId, list);
  }
  return map;
}

export interface RecommendationStat {
  dismissalCount: number;
  daysSinceLastDismissal: number | null;
}

const UP_NEXT_BUCKETS: UpNextBucket[] = ['continue', 'finish-soon', 'start-fresh', 'drop'];

/**
 * Per-game dismissal signal for the cooldown term: how many times the user has
 * dismissed each game's recommendation and how long ago the last one was.
 */
export function getRecommendationStats(userId: string): Map<number, RecommendationStat> {
  const db = getDb();
  const rows = db
    .select({
      gameId: recommendationEvents.gameId,
      dismissals: sql<number>`COUNT(*)`,
      lastDismissed: sql<string | null>`MAX(${recommendationEvents.dismissedAt})`,
    })
    .from(recommendationEvents)
    .where(and(
      eq(recommendationEvents.userId, userId),
      inArray(recommendationEvents.bucket, UP_NEXT_BUCKETS),
      sql`${recommendationEvents.dismissedAt} IS NOT NULL`,
    ))
    .groupBy(recommendationEvents.gameId)
    .all();

  const nowMs = Date.now();
  const map = new Map<number, RecommendationStat>();
  for (const r of rows) {
    const parsedLastDismissed = r.lastDismissed ? Date.parse(r.lastDismissed) : NaN;
    const daysSince = Number.isFinite(parsedLastDismissed)
      ? Math.max(0, Math.floor((nowMs - parsedLastDismissed) / 86_400_000))
      : null;
    map.set(r.gameId, { dismissalCount: r.dismissals ?? 0, daysSinceLastDismissal: daysSince });
  }
  return map;
}

/**
 * The Up Next queue: a diverse 3–5 game surface (Continue / Finish-Soon /
 * Start-Fresh / Drop) over the user's owned library, each pick with one concrete
 * reason, ranked by the learned ranker over implicit signals (review quality,
 * played-genre affinity, playtime-snapshot recency deltas, dismissal cooldowns).
 * Read-only — recording that picks were shown is the separate write path
 * (recordRecommendationShown) so a plain render never mutates.
 */
export function getUpNextQueue(userId: string, opts: { maxItems?: number } = {}): UpNextQueueEntry[] {
  const facts = computeUpNextFacts(userId);
  if (facts.length === 0) return [];

  const gameIds = facts.map((f) => f.candidate.gameId);
  const affinityByGenre = computeGenreAffinity(userId);
  const genresByGame = getGenresForGames(gameIds);
  const statsByGame = getRecommendationStats(userId);
  const display = new Map<number, { steamAppId: number; headerImageUrl: string | null }>();

  const candidates: UpNextCandidate[] = facts.map((f) => {
    display.set(f.candidate.gameId, { steamAppId: f.row.steamAppId, headerImageUrl: f.row.headerImageUrl });
    const genres = genresByGame.get(f.candidate.gameId) ?? [];
    const stat = statsByGame.get(f.candidate.gameId);
    const signals: RankingSignals = {
      personalInterest: f.candidate.personalInterest,
      reviewScore: f.candidate.reviewScore,
      effectiveHours: f.effectiveHours,
      playtimeMinutes: f.candidate.playtimeMinutes,
      completionStatus: f.candidate.completionStatus,
      momentum: f.momentum,
      gainedThisWeekMinutes: f.gainedThisWeek,
      gainedThisMonthMinutes: f.gainedThisMonth,
      lastPlayedDaysAgo: f.lastPlayedDaysAgo,
      priority: f.candidate.priority,
      genreAffinity: genreAffinityForTags(genres, affinityByGenre),
      dismissalCount: stat?.dismissalCount ?? 0,
      daysSinceLastDismissal: stat?.daysSinceLastDismissal ?? null,
    };
    return { ...f.candidate, score: scoreCandidate(signals).score };
  });

  return buildUpNextQueue(candidates, { maxItems: opts.maxItems }).map((it) => {
    const d = display.get(it.gameId);
    return {
      gameId: it.gameId,
      steamAppId: d?.steamAppId ?? 0,
      title: it.title,
      headerImageUrl: d?.headerImageUrl ?? undefined,
      bucket: it.bucket,
      reason: it.reason,
      score: it.score,
    };
  });
}

// ============================================
// Recommendation events — the implicit learning write path
// ============================================

/**
 * Of the given gameIds, which does this user actually own? Used to reject
 * recommendation-event writes for games not in the user's library, so a client
 * can't pollute its own learning history with games it doesn't own.
 */
export function getOwnedGameIdSet(userId: string, gameIds: number[]): Set<number> {
  const set = new Set<number>();
  if (gameIds.length === 0) return set;
  const db = getDb();
  const rows = db
    .select({ gameId: userGames.gameId })
    .from(userGames)
    .where(
      and(
        eq(userGames.userId, userId),
        eq(userGames.isOwned, true),
        inArray(userGames.gameId, gameIds),
      ),
    )
    .all();
  for (const r of rows) set.add(r.gameId);
  return set;
}

export interface RecordRecommendationInput {
  userId: string;
  gameId: number;
  bucket: UpNextBucket;
  reason: string;
  score?: number;
}

/**
 * Record that a pick was SHOWN. Deduped to one open (un-acted) event per game
 * per day so re-renders don't inflate the signal. Returns the event id.
 */
export function recordRecommendationShown(input: RecordRecommendationInput): number {
  const db = getDb();
  const now = new Date().toISOString();
  const today = now.split('T')[0];

  const existing = db
    .select({ id: recommendationEvents.id })
    .from(recommendationEvents)
    .where(
      and(
        eq(recommendationEvents.userId, input.userId),
        eq(recommendationEvents.gameId, input.gameId),
        inArray(recommendationEvents.bucket, UP_NEXT_BUCKETS),
        isNull(recommendationEvents.acceptedAt),
        isNull(recommendationEvents.dismissedAt),
        sql`${recommendationEvents.shownAt} >= ${today}`,
      ),
    )
    .get();
  if (existing) return existing.id;

  const row = db
    .insert(recommendationEvents)
    .values({
      userId: input.userId,
      gameId: input.gameId,
      bucket: input.bucket,
      reason: input.reason,
      score: input.score ?? null,
      shownAt: now,
    })
    .returning({ id: recommendationEvents.id })
    .get();
  return row.id;
}

/** Record every pick in a freshly-built queue as shown, in one pass. */
export function recordRecommendationsShown(
  userId: string,
  entries: { gameId: number; bucket: UpNextBucket; reason: string; score?: number }[],
): void {
  for (const e of entries) {
    recordRecommendationShown({ userId, gameId: e.gameId, bucket: e.bucket, reason: e.reason, score: e.score });
  }
}

function markLatestOpenEvent(
  userId: string,
  gameId: number,
  field: 'acceptedAt' | 'dismissedAt',
): boolean {
  const db = getDb();
  const now = new Date().toISOString();
  const latest = db
    .select({ id: recommendationEvents.id })
    .from(recommendationEvents)
    .where(
      and(
        eq(recommendationEvents.userId, userId),
        eq(recommendationEvents.gameId, gameId),
        inArray(recommendationEvents.bucket, UP_NEXT_BUCKETS),
        isNull(recommendationEvents.acceptedAt),
        isNull(recommendationEvents.dismissedAt),
      ),
    )
    .orderBy(desc(recommendationEvents.shownAt))
    .limit(1)
    .get();
  if (!latest) return false;
  db.update(recommendationEvents)
    .set(field === 'acceptedAt' ? { acceptedAt: now } : { dismissedAt: now })
    .where(eq(recommendationEvents.id, latest.id))
    .run();
  return true;
}

/** The user opened/started a surfaced pick — a positive implicit signal. */
export function recordRecommendationAccepted(userId: string, gameId: number): boolean {
  return markLatestOpenEvent(userId, gameId, 'acceptedAt');
}

/** The user dismissed a surfaced pick — feeds the ranker's dismissal cooldown. */
export function recordRecommendationDismissed(userId: string, gameId: number): boolean {
  return markLatestOpenEvent(userId, gameId, 'dismissedAt');
}

// ============================================
// Backlog shelf — owned games to play next (selection rule in src/lib/backlog/shelf.ts)
// ============================================

/** Today's UTC day, YYYY-MM-DD — the shelf's day boundary. */
function shelfUtcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

/** The UTC day `days` before `today` (YYYY-MM-DD). */
function shelfDaysBefore(today: string, days: number): string {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

/**
 * Everything the shelf rule reads for one user: owned-game facts, per-game
 * genre affinity, consecutive playtime-snapshot pairs, and the shelf's own
 * recommendation events (enough history for the skip window). Read-only.
 */
export function getShelfInputs(userId: string, today: string = shelfUtcToday()): ShelfInputs {
  const db = getDb();
  const rows = db
    .select({
      gameId: games.id,
      steamAppId: games.steamAppId,
      title: games.title,
      headerImageUrl: games.headerImageUrl,
      isOwned: userGames.isOwned,
      isIgnored: userGames.isIgnored,
      completionStatus: userGames.completionStatus,
      backlogState: userGames.backlogState,
      playtimeMinutes: userGames.playtimeMinutes,
      personalInterest: userGames.personalInterest,
      interestRatedAt: userGames.interestRatedAt,
      enjoymentRating: userGames.enjoymentRating,
      reviewScore: games.reviewScore,
      isCoop: games.isCoop,
      hltbMain: games.hltbMain,
      steamPlaytimeMedian: games.steamPlaytimeMedian,
      isReleased: games.isReleased,
      playtimeSource: userGames.playtimeSource,
    })
    .from(games)
    .innerJoin(userGames, and(eq(games.id, userGames.gameId), eq(userGames.userId, userId)))
    .where(eq(userGames.isOwned, true))
    .all();
  const candidates: ShelfCandidate[] = rows;

  const affinityByGenre = computeGenreAffinity(userId);
  const genresByGame = getGenresForGames(candidates.map((c) => c.gameId));
  const genreAffinity = new Map<number, number>();
  for (const c of candidates) {
    genreAffinity.set(c.gameId, genreAffinityForTags(genresByGame.get(c.gameId) ?? [], affinityByGenre));
  }

  const snapshotRows = db
    .select({
      gameId: playtimeSnapshots.gameId,
      snapshotDate: playtimeSnapshots.snapshotDate,
      playtimeMinutes: playtimeSnapshots.playtimeMinutes,
    })
    .from(playtimeSnapshots)
    .where(eq(playtimeSnapshots.userId, userId))
    .orderBy(asc(playtimeSnapshots.gameId), asc(playtimeSnapshots.snapshotDate))
    .all();

  const events: ShelfEvent[] = db
    .select({
      gameId: recommendationEvents.gameId,
      bucket: recommendationEvents.bucket,
      shownAt: recommendationEvents.shownAt,
      acceptedAt: recommendationEvents.acceptedAt,
      dismissedAt: recommendationEvents.dismissedAt,
    })
    .from(recommendationEvents)
    .where(
      and(
        eq(recommendationEvents.userId, userId),
        inArray(recommendationEvents.bucket, [...SHELF_BUCKETS]),
        sql`${recommendationEvents.shownAt} >= ${shelfDaysBefore(today, SHELF_SKIP_DAYS + 1)}`,
      ),
    )
    .all();

  return { candidates, genreAffinity, snapshotPairs: toSnapshotPairs(snapshotRows), events };
}

/** The shelf for one user on one UTC day. Read-only. */
export function getShelf(userId: string, opts: { coop: boolean; today: string }): Shelf {
  return selectShelf({ ...getShelfInputs(userId, opts.today), today: opts.today, coop: opts.coop });
}

/**
 * Record that shelf cards were shown: at most one shelf event per game per UTC
 * day, whatever happened to an earlier one that day. Returns how many rows were
 * written.
 */
export function recordShelfShown(
  userId: string,
  items: { gameId: number; bucket: ShelfBucket; reason: ShelfReason }[],
): number {
  const db = getDb();
  const now = new Date().toISOString();
  const today = now.slice(0, 10);
  let written = 0;
  for (const item of items) {
    const existing = db
      .select({ id: recommendationEvents.id })
      .from(recommendationEvents)
      .where(
        and(
          eq(recommendationEvents.userId, userId),
          eq(recommendationEvents.gameId, item.gameId),
          inArray(recommendationEvents.bucket, [...SHELF_BUCKETS]),
          sql`${recommendationEvents.shownAt} >= ${today}`,
        ),
      )
      .get();
    if (existing) continue;
    db.insert(recommendationEvents)
      .values({ userId, gameId: item.gameId, bucket: item.bucket, reason: item.reason, shownAt: now })
      .run();
    written++;
  }
  return written;
}

/** The user opened a shelf card: marks that game's latest open shelf event accepted. */
export function recordShelfAccepted(userId: string, gameId: number): boolean {
  const db = getDb();
  const latest = db
    .select({ id: recommendationEvents.id })
    .from(recommendationEvents)
    .where(
      and(
        eq(recommendationEvents.userId, userId),
        eq(recommendationEvents.gameId, gameId),
        inArray(recommendationEvents.bucket, [...SHELF_BUCKETS]),
        isNull(recommendationEvents.acceptedAt),
        isNull(recommendationEvents.dismissedAt),
      ),
    )
    .orderBy(desc(recommendationEvents.shownAt))
    .limit(1)
    .get();
  if (!latest) return false;
  db.update(recommendationEvents)
    .set({ acceptedAt: new Date().toISOString() })
    .where(eq(recommendationEvents.id, latest.id))
    .run();
  return true;
}

/**
 * Rotate shelf cards away: marks today's not-yet-dismissed shelf events for
 * these games dismissed, so the rule skips them for its skip window. A card the
 * user opened today (acceptedAt set) still rotates: the shelf keeps showing it,
 * and no second event is written for it the same day. Returns how many events
 * changed.
 */
export function rotateShelf(userId: string, gameIds: number[]): number {
  if (gameIds.length === 0) return 0;
  const db = getDb();
  const now = new Date().toISOString();
  const today = now.slice(0, 10);
  const result = db
    .update(recommendationEvents)
    .set({ dismissedAt: now })
    .where(
      and(
        eq(recommendationEvents.userId, userId),
        inArray(recommendationEvents.gameId, gameIds),
        inArray(recommendationEvents.bucket, [...SHELF_BUCKETS]),
        isNull(recommendationEvents.dismissedAt),
        sql`${recommendationEvents.shownAt} >= ${today}`,
      ),
    )
    .run();
  return result.changes;
}

export function getDealsCount(): number {
  const db = getDb();
  const row = db
    .select({ count: sql<number>`count(DISTINCT ${priceSnapshots.gameId})` })
    .from(priceSnapshots)
    .where(
      and(
        sql`${priceSnapshots.discountPercent} > 0`,
        sql`${priceSnapshots.id} IN ${latestSnapshotIdsSql()}`,
      )
    )
    .get();
  return row?.count ?? 0;
}

// ============================================
// User Game Updates (for PATCH endpoint)
// ============================================

/** The subset of `updateUserGame`'s `updates` param that alert auto-management reads. */
type UserGameAlertUpdates = Partial<{
  isWatchlisted: boolean;
  priceThreshold: number;
  isWishlisted: boolean;
}>;

/**
 * Select the existing price alert for (gameId, userId) and, if present, set its
 * `isActive` flag. No-ops if no alert row exists. Returns whether an alert was
 * found (so callers that need to create-if-absent can branch on it) — this
 * collapses the "select existing alert, then activate/deactivate" pattern that
 * was previously repeated three times inline in `updateUserGame`.
 */
function setPriceAlertActive(gameId: number, userId: string, active: boolean): boolean {
  const db = getDb();
  const existing = db
    .select({ id: priceAlerts.id })
    .from(priceAlerts)
    .where(and(eq(priceAlerts.gameId, gameId), eq(priceAlerts.userId, userId)))
    .get();
  if (existing) {
    db.update(priceAlerts)
      .set({ isActive: active })
      .where(eq(priceAlerts.id, existing.id))
      .run();
  }
  return !!existing;
}

/**
 * Cascade + auto-manage the price alert / watchlist state in response to a
 * `updateUserGame` column write. Runs after the `userGames` update has already
 * landed (`now` is the same timestamp stamped on that write). Two independent
 * branches, exactly as before:
 *  1. Unwishlisting cascades to clearing watchlist/Hoard-only flags and
 *     deactivating any existing alert.
 *  2. Watchlist/threshold changes auto-manage the alert (deactivate, retarget,
 *     or ensure-exists).
 */
function syncAlertForUserGameChange(
  gameId: number,
  userId: string,
  updates: UserGameAlertUpdates,
  now: string
): void {
  const db = getDb();

  // Deactivate watchlist and price alert when unwishlisting; clear the
  // Hoard-only flag (it's no longer a wishlist entry of any kind).
  if (updates.isWishlisted === false) {
    db.update(userGames)
      .set({ isWatchlisted: false, wishlistedLocally: false, updatedAt: now })
      .where(and(eq(userGames.gameId, gameId), eq(userGames.userId, userId)))
      .run();
    setPriceAlertActive(gameId, userId, false);
  }

  // Auto-manage price alert when watchlist/threshold changes
  if (updates.isWatchlisted === false) {
    // Deactivate alert when unwatchlisted
    setPriceAlertActive(gameId, userId, false);
  } else if (updates.priceThreshold !== undefined) {
    // Upsert alert with new threshold
    upsertPriceAlert(gameId, { targetPrice: updates.priceThreshold }, userId);
  } else if (updates.isWatchlisted === true) {
    // Ensure alert exists when watchlisting (re-activate if deactivated, else create)
    const hadAlert = setPriceAlertActive(gameId, userId, true);
    if (!hadAlert) {
      // Read current threshold from userGames to seed the alert
      const ug = db
        .select({ priceThreshold: userGames.priceThreshold })
        .from(userGames)
        .where(and(eq(userGames.gameId, gameId), eq(userGames.userId, userId)))
        .get();
      upsertPriceAlert(gameId, { targetPrice: ug?.priceThreshold ?? undefined }, userId);
    }
  }
}

export function updateUserGame(
  gameId: number,
  updates: Partial<{
    personalInterest: number;
    notes: string;
    isWatchlisted: boolean;
    isIgnored: boolean;
    priceThreshold: number;
    isWishlisted: boolean;
    wishlistedLocally: boolean;
    autoAlertDisabled: boolean;
    pricePaid: number | null;
    /** YYYY-MM-DD the user bought the game, or null = unknown. Independent of pricePaid. */
    purchasedAt: string | null;
    enjoymentRating: number | null;
    /** Action flag (not a column): "Not now" on a price-paid suggestion → stamp dismissed. */
    dismissPriceSuggestion: boolean;
  }>,
  userId: string
): boolean {
  const db = getDb();
  const now = new Date().toISOString();

  // Derive wishlistRemovedAt stamp from isWishlisted changes
  const wishlistRemovedAt =
    updates.isWishlisted === false
      ? new Date().toISOString()
      : updates.isWishlisted === true
        ? null
        : undefined;

  // Only spread known user_games columns to prevent unexpected fields leaking through
  const { personalInterest, notes, isWatchlisted, isIgnored, priceThreshold, isWishlisted, wishlistedLocally, autoAlertDisabled, pricePaid, purchasedAt, enjoymentRating, dismissPriceSuggestion } = updates;

  const result = db
    .update(userGames)
    .set({
      ...(personalInterest !== undefined && { personalInterest }),
      ...(notes !== undefined && { notes }),
      ...(isWatchlisted !== undefined && { isWatchlisted }),
      ...(isIgnored !== undefined && { isIgnored }),
      ...(priceThreshold !== undefined && { priceThreshold }),
      ...(isWishlisted !== undefined && { isWishlisted }),
      ...(wishlistedLocally !== undefined && { wishlistedLocally }),
      ...(autoAlertDisabled !== undefined && { autoAlertDisabled }),
      // Stamp pricePaidAt when a price is recorded; clear it when the price is cleared (null).
      // Confirming/entering a real price also consumes any pending suggestion.
      ...(pricePaid !== undefined && {
        pricePaid,
        pricePaidAt: pricePaid === null ? null : now,
        ...(pricePaid !== null && { pricePaidSuggested: null }),
      }),
      // The purchase date is written only when the caller names it (a date, or null
      // for unknown); that also consumes the detected-date suggestion. A price
      // write or correction without it leaves a confirmed date unchanged.
      ...(purchasedAt !== undefined && { purchasedAt, purchasedAtSuggested: null }),
      // Stamp enjoymentRatedAt when a rating is recorded; clear it when the rating is cleared (null).
      ...(enjoymentRating !== undefined && {
        enjoymentRating,
        enjoymentRatedAt: enjoymentRating === null ? null : now,
      }),
      // "Not now" on a suggestion — stamp dismissal so it won't re-surface.
      ...(dismissPriceSuggestion === true && { pricePaidSuggestionDismissedAt: now }),
      updatedAt: now,
      // Track when interest was explicitly rated
      ...(personalInterest !== undefined && { interestRatedAt: now }),
      // Auto-stamp removal time when unwishlisting; clear when re-wishlisting
      ...(wishlistRemovedAt !== undefined && { wishlistRemovedAt }),
    })
    .where(and(eq(userGames.gameId, gameId), eq(userGames.userId, userId)))
    .run();

  if (result.changes === 0) return false;

  syncAlertForUserGameChange(gameId, userId, { isWatchlisted, priceThreshold, isWishlisted }, now);

  return true;
}

// ============================================
// Backlog / Genre Queries
// ============================================

export function getAllGenres(): string[] {
  const db = getDb();
  const rows = db
    .select({ name: tags.name })
    .from(tags)
    .where(eq(tags.type, 'genre'))
    .orderBy(asc(tags.name))
    .all();
  return rows.map((r) => r.name);
}

export function getBacklogStats(userId: string): { unplayedCount: number; totalOwned: number } {
  const db = getDb();

  const totalRow = db
    .select({ count: sql<number>`count(*)` })
    .from(userGames)
    .where(and(eq(userGames.userId, userId), eq(userGames.isOwned, true)))
    .get();

  const unplayedRow = db
    .select({ count: sql<number>`count(*)` })
    .from(userGames)
    .where(
      and(
        eq(userGames.userId, userId),
        eq(userGames.isOwned, true),
        sql`(${userGames.playtimeMinutes} IS NULL OR ${userGames.playtimeMinutes} = 0)`
      )
    )
    .get();

  return {
    unplayedCount: unplayedRow?.count ?? 0,
    totalOwned: totalRow?.count ?? 0,
  };
}

// ============================================
// Releases (Upcoming Games)
// ============================================

/**
 * Get unreleased wishlisted games for the Releases page.
 * Only includes games explicitly marked as unreleased by Steam (isReleased = false).
 */
export function getUnreleasedWishlistGames(userId: string): EnrichedGame[] {
  const db = getDb();

  const results = db
    .select({
      id: games.id,
      steamAppId: games.steamAppId,
      title: games.title,
      headerImageUrl: games.headerImageUrl,
      releaseDate: games.releaseDate,
      developer: games.developer,
      publisher: games.publisher,
      reviewScore: games.reviewScore,
      reviewCount: games.reviewCount,
      reviewDescription: games.reviewDescription,
      hltbMain: games.hltbMain,
      hltbMainExtra: games.hltbMainExtra,
      hltbCompletionist: games.hltbCompletionist,
      hltbManual: games.hltbManual,
      steamPlaytimeMedian: games.steamPlaytimeMedian,
      steamPlaytimeSampleSize: games.steamPlaytimeSampleSize,
      isCoop: games.isCoop,
      isMultiplayer: games.isMultiplayer,
      isReleased: games.isReleased,
      isEarlyAccess: games.isEarlyAccess,
      source: games.source,
      reviewLastUpdated: games.reviewLastUpdated,
      hltbLastUpdated: games.hltbLastUpdated,
      metadataLastUpdated: games.metadataLastUpdated,
      isOwned: userGames.isOwned,
      isWishlisted: userGames.isWishlisted,
      isWatchlisted: userGames.isWatchlisted,
      isIgnored: userGames.isIgnored,
      wishlistedLocally: userGames.wishlistedLocally,
      autoAlertDisabled: userGames.autoAlertDisabled,
      playtimeMinutes: userGames.playtimeMinutes,
      personalInterest: userGames.personalInterest,
      playtimeSource: userGames.playtimeSource,
      playtimeSourceChosenAt: userGames.playtimeSourceChosenAt,
      lastPlayed: userGames.lastPlayed,
      completionStatus: userGames.completionStatus,
      backlogState: userGames.backlogState,
      priority: userGames.priority,
      startedAt: userGames.startedAt,
      abandonedAt: userGames.abandonedAt,
    })
    .from(games)
    .innerJoin(userGames, eq(games.id, userGames.gameId))
    .where(
      and(
        eq(userGames.userId, userId),
        eq(userGames.isWishlisted, true),
        or(eq(games.isReleased, false), isNull(games.isReleased)),
      )
    )
    .orderBy(asc(games.title))
    .all();

  const gameIds = results.map((r) => r.id);

  // Batch-fetch tags
  const tagRows =
    gameIds.length > 0
      ? db
          .select({ gameId: gameTags.gameId, name: tags.name, type: tags.type })
          .from(gameTags)
          .innerJoin(tags, eq(gameTags.tagId, tags.id))
          .where(inArray(gameTags.gameId, gameIds))
          .all()
      : [];

  const tagsByGame = groupTagsByGame(tagRows);

  return results.map((r) => {
    const game = mapBaseEnrichedGame(r, tagsByGame.get(r.id) ?? EMPTY_TAG_BUCKET);
    game.hltbManual = r.hltbManual ?? undefined;
    return game;
  });
}

/**
 * Lightweight variant of getUnreleasedWishlistGames for callers (e.g. the
 * dashboard's "upcoming releases" card) that only need id/title/releaseDate.
 * Skips the tag join and full EnrichedGame enrichment.
 */
export function getUnreleasedWishlistTitles(
  userId: string,
): { id: number; title: string; releaseDate: string | undefined }[] {
  const db = getDb();
  const rows = db
    .select({
      id: games.id,
      title: games.title,
      releaseDate: games.releaseDate,
    })
    .from(games)
    .innerJoin(userGames, eq(games.id, userGames.gameId))
    .where(
      and(
        eq(userGames.userId, userId),
        eq(userGames.isWishlisted, true),
        or(eq(games.isReleased, false), isNull(games.isReleased)),
      )
    )
    .orderBy(asc(games.title))
    .all();
  return rows.map((r) => ({ id: r.id, title: r.title, releaseDate: r.releaseDate ?? undefined }));
}

/**
 * Count unreleased wishlisted games (for dashboard/crosslinks).
 */
export function getUnreleasedCount(userId: string): number {
  const db = getDb();
  const row = db
    .select({ count: sql<number>`count(*)` })
    .from(games)
    .innerJoin(userGames, eq(games.id, userGames.gameId))
    .where(
      and(
        eq(userGames.userId, userId),
        eq(userGames.isWishlisted, true),
        or(eq(games.isReleased, false), isNull(games.isReleased)),
      )
    )
    .get();
  return row?.count ?? 0;
}

/**
 * Get games whose isReleased status needs checking (for release status sync).
 * Wishlisted games are checked whenever their release status is unresolved
 * (false OR unknown/NULL) — wishlist.ts sets isReleased when it imports a
 * game, so NULL there just means "not yet synced."
 * Owned-only games are checked ONLY when isReleased is explicitly false, NOT
 * when it's NULL: library.ts's sync never sets isReleased at all, so NULL is
 * the steady-state for most owned games and is not a staleness signal.
 * Measured against a real dev DB: widening owned-only admission to NULL too
 * (rather than gating on isReleased=false) would have grown this query's
 * result from 194 to 541 rows to reach a single genuinely-stale case — nearly
 * 3x the twice-daily Steam API budget for +346 rows that were never stale.
 * Previously this scoped to isWishlisted only, so an OWNED (non-wishlisted)
 * game with a stale-false isReleased flag was never re-checked.
 * Watchlist-only games are also checked ONLY when isReleased is explicitly
 * false. getGamesForPriceSync leaves those out and the metadata refresh does
 * not cover the watchlist, so this check is what gets them priced after launch.
 * Watchlist-only games with a NULL status are priced already and stay out.
 */
export function getGamesForReleaseCheck(): Array<{ id: number; steamAppId: number; title: string }> {
  const db = getDb();
  return db
    .selectDistinct({
      id: games.id,
      steamAppId: games.steamAppId,
      title: games.title,
    })
    .from(games)
    .innerJoin(userGames, eq(games.id, userGames.gameId))
    .where(
      and(
        or(eq(games.isReleased, false), isNull(games.isReleased)),
        or(
          eq(userGames.isWishlisted, true),
          and(eq(userGames.isOwned, true), eq(games.isReleased, false)),
          and(eq(userGames.isWatchlisted, true), eq(games.isReleased, false)),
        ),
      )
    )
    .all();
}

/**
 * Mark a game as released.
 */
export function markGameAsReleased(gameId: number): void {
  const db = getDb();
  db.update(games)
    .set({ isReleased: true, updatedAt: new Date().toISOString() })
    .where(eq(games.id, gameId))
    .run();
  // Launch can move the purchase basis (the automatic basis may take the
  // reviewer median from now on), so keep the stored sort key in step.
  recomputeLatestSnapshotDealScore(gameId);
}

/**
 * Refresh a game's release status from Steam. Updates the `releaseDate` string
 * whenever provided (Steam tightens the date as launch approaches — e.g.
 * "later in 2026" → "Jul 7, 2026") and flips `isReleased` to true on launch.
 */
/**
 * Column updates that clear the HLTB and Steam-playtime miss counters when a
 * game goes from not-released to released. Misses before launch say nothing
 * about whether the data will exist after it. SQLite evaluates every SET
 * expression against the pre-update row, so this reads the old `is_released`
 * even when the same statement sets it to 1.
 */
function missCountResetOnLaunch(): Record<string, unknown> {
  return {
    hltbMissCount: sql`CASE WHEN ${games.isReleased} IS NOT 1 THEN 0 ELSE ${games.hltbMissCount} END`,
    steamPlaytimeMissCount: sql`CASE WHEN ${games.isReleased} IS NOT 1 THEN 0 ELSE ${games.steamPlaytimeMissCount} END`,
  };
}

export function updateReleaseStatus(
  gameId: number,
  patch: { isReleased: boolean; releaseDate?: string | null },
): void {
  const db = getDb();
  const set: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  if (patch.isReleased) Object.assign(set, missCountResetOnLaunch(), { isReleased: true });
  // Only overwrite with a non-empty string. Guards against a Steam blip returning
  // `{ coming_soon: true, date: "" }` and wiping a previously-known good date.
  if (patch.releaseDate) set.releaseDate = patch.releaseDate;
  db.update(games)
    .set(set)
    .where(eq(games.id, gameId))
    .run();
  // Launch alone can move the purchase basis; refresh the stored sort key.
  if (patch.isReleased) recomputeLatestSnapshotDealScore(gameId);
}

// ============================================
// Metadata Refresh
// ============================================

/**
 * Read just the current Early Access flag for a game. Returns the raw value
 * (true/false/null) so callers can distinguish "was EA → now released" from
 * "was unknown" before deciding whether to fire a graduation notification.
 */
export function getEarlyAccessSnapshot(gameId: number): boolean | null {
  const db = getDb();
  const row = db
    .select({ isEarlyAccess: games.isEarlyAccess })
    .from(games)
    .where(eq(games.id, gameId))
    .get();
  return row?.isEarlyAccess ?? null;
}

/**
 * Get games due for a Steam metadata refresh. Drains in LRU order so the
 * least-recently-checked games are picked up first; NULL `metadataLastUpdated`
 * (never refreshed) sorts before any timestamped row.
 *
 * Young games are pulled to the front (see {@link prioritizeMetadataRefresh}).
 *
 * Scope: wishlisted or owned by the given user only. Watchlist-only and
 * lookup-mode (search) games are intentionally excluded.
 */
export function getGamesForMetadataRefresh(
  userId: string,
  batchSize: number,
  now: Date = new Date(),
): Array<{ id: number; steamAppId: number; title: string; metadataLastUpdated: string | null }> {
  const db = getDb();
  const rows = db
    .selectDistinct({
      id: games.id,
      steamAppId: games.steamAppId,
      title: games.title,
      metadataLastUpdated: games.metadataLastUpdated,
      isReleased: games.isReleased,
      releaseDate: games.releaseDate,
    })
    .from(games)
    .innerJoin(userGames, eq(games.id, userGames.gameId))
    .where(
      and(
        eq(userGames.userId, userId),
        or(eq(userGames.isWishlisted, true), eq(userGames.isOwned, true)),
      ),
    )
    // NULLS FIRST is the SQLite default for ASC. Be explicit anyway so a future
    // engine swap (or someone reading this query) sees the intent immediately.
    .orderBy(sql`${games.metadataLastUpdated} IS NULL DESC`, asc(games.metadataLastUpdated))
    .all();

  // Young games (launched within 90 days) jump the queue once their data is a
  // day old: their review counts move daily, and the LRU cycle alone can leave
  // a fresh launch showing zero reviews for most of a week.
  return prioritizeMetadataRefresh(rows, now, batchSize).map(
    ({ id, steamAppId, title, metadataLastUpdated }) => ({ id, steamAppId, title, metadataLastUpdated }),
  );
}

/**
 * Write a fresh batch of Steam metadata to a game and stamp `metadataLastUpdated`.
 *
 * Always advances the timestamp so the LRU drain rotates even when Steam returns
 * `null` for the row (delisted, rate-limited). `releaseDate` only overwrites
 * with a truthy string (same guard as `updateReleaseStatus` — a Steam blip
 * returning `""` must not wipe a known good date). `isReleased` never flips
 * back to false: once released, always released.
 */
export function updateGameMetadata(
  gameId: number,
  patch: {
    releaseDate?: string | null;
    isReleased?: boolean | null;
    isEarlyAccess?: boolean | null;
    reviewScore?: number | null;
    reviewCount?: number | null;
    reviewDescription?: string | null;
  },
): void {
  const db = getDb();
  const set: Record<string, unknown> = {
    metadataLastUpdated: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  if (patch.releaseDate) set.releaseDate = patch.releaseDate;
  if (patch.isReleased === true) Object.assign(set, missCountResetOnLaunch(), { isReleased: true });
  if (patch.isEarlyAccess !== undefined && patch.isEarlyAccess !== null) {
    set.isEarlyAccess = patch.isEarlyAccess;
  }
  if (patch.reviewScore !== undefined && patch.reviewScore !== null) {
    set.reviewScore = patch.reviewScore;
  }
  if (patch.reviewCount !== undefined && patch.reviewCount !== null) {
    set.reviewCount = patch.reviewCount;
  }
  if (patch.reviewDescription !== undefined && patch.reviewDescription !== null) {
    set.reviewDescription = patch.reviewDescription;
  }
  // A review summary came back: stamp review freshness, which Data Status shows.
  // Left alone when the review request failed, so stale reviews never read as fresh.
  if (patch.reviewCount !== undefined && patch.reviewCount !== null) {
    set.reviewLastUpdated = new Date().toISOString();
  }
  db.update(games).set(set).where(eq(games.id, gameId)).run();

  // A new review % shifts the review component of the deal score, and launch
  // can move the purchase basis; keep the stored sort key in step with the live
  // badge (as updateGameReviewData does).
  if ((patch.reviewScore !== undefined && patch.reviewScore !== null) || patch.isReleased === true) {
    recomputeLatestSnapshotDealScore(gameId);
  }
}

// ============================================
// Triage (Interest Rating)
// ============================================

export interface TriageGame {
  id: number;
  steamAppId: number;
  title: string;
  headerImageUrl: string | null;
  developer: string | null;
  reviewScore: number | null;
  reviewDescription: string | null;
  hltbMain: number | null;
  hltbMainExtra: number | null;
  hltbCompletionist: number | null;
  hltbManual: boolean | null;
  steamPlaytimeMedian: number | null;
  steamPlaytimeSampleSize: number | null;
  steamPlaytimeMissCount: number | null;
  playtimeSource: PlaytimePreference;
  playtimeSourceChosenAt: string | null;
  currentPrice: number | null;
  personalInterest: number;
  interestRatedAt: string | null;
  enjoymentRating: number | null;
  enjoymentRatedAt: string | null;
}

export function getGamesForTriage(view: 'library' | 'wishlist' | 'missing-hltb' | 'value' | undefined, userId: string): TriageGame[] {
  const db = getDb();

  interface RawRow {
    id: number;
    steamAppId: number;
    title: string;
    headerImageUrl: string | null;
    developer: string | null;
    reviewScore: number | null;
    reviewDescription: string | null;
    hltbMain: number | null;
    hltbMainExtra: number | null;
    hltbCompletionist: number | null;
    hltbManual: boolean | null;
    steamPlaytimeMedian: number | null;
    steamPlaytimeSampleSize: number | null;
    steamPlaytimeMissCount: number | null;
    playtimeSource: string | null;
    playtimeSourceChosenAt: string | null;
    personalInterest: number;
    interestRatedAt: string | null;
    enjoymentRating: number | null;
    enjoymentRatedAt: string | null;
    currentPrice: number | null;
  }

  // 'value' = owned + actually played + not yet rated — the opt-in backfill pool
  // for "was it worth it?". Settled (rated) games are intentionally excluded.
  // Done (is_ignored) games stay in the value view so a finished game can still be
  // rated; every other view leaves them out.
  const viewFilter = view === 'library'
    ? sql`AND ug.is_owned = 1`
    : view === 'wishlist'
      ? sql`AND ug.is_wishlisted = 1`
      : view === 'missing-hltb'
        ? sql`AND g.hltb_main IS NULL`
        : view === 'value'
          ? sql`AND ug.is_owned = 1 AND ug.playtime_minutes > 0 AND ug.enjoyment_rating IS NULL`
          : sql``;

  const rows = db.all(sql`
    SELECT
      g.id,
      g.steam_app_id as steamAppId,
      g.title,
      g.header_image_url as headerImageUrl,
      g.developer,
      g.review_score as reviewScore,
      g.review_description as reviewDescription,
      g.hltb_main as hltbMain,
      g.hltb_main_extra as hltbMainExtra,
      g.hltb_completionist as hltbCompletionist,
      g.hltb_manual as hltbManual,
      g.steam_playtime_median as steamPlaytimeMedian,
      g.steam_playtime_sample_size as steamPlaytimeSampleSize,
      g.steam_playtime_miss_count as steamPlaytimeMissCount,
      ug.playtime_source as playtimeSource,
      ug.playtime_source_chosen_at as playtimeSourceChosenAt,
      ug.personal_interest as personalInterest,
      ug.interest_rated_at as interestRatedAt,
      ug.enjoyment_rating as enjoymentRating,
      ug.enjoyment_rated_at as enjoymentRatedAt,
      (SELECT ps.price_current FROM price_snapshots ps
       WHERE ps.id = ${latestSnapshotIdSql(sql`g.id`)}) as currentPrice
    FROM user_games ug
    INNER JOIN games g ON ug.game_id = g.id
    WHERE ug.user_id = ${userId}
      ${view === 'value' ? sql`` : sql`AND (ug.is_ignored IS NULL OR ug.is_ignored = 0)`}
      ${viewFilter}
    ORDER BY
      CASE WHEN ${view === 'value' ? sql`ug.enjoyment_rated_at` : sql`ug.interest_rated_at`} IS NULL THEN 0 ELSE 1 END,
      g.title ASC
  `) as RawRow[];

  return rows.map((r) => ({
    id: r.id,
    steamAppId: r.steamAppId,
    title: r.title,
    headerImageUrl: r.headerImageUrl,
    developer: r.developer,
    reviewScore: r.reviewScore,
    reviewDescription: r.reviewDescription,
    hltbMain: r.hltbMain,
    hltbMainExtra: r.hltbMainExtra,
    hltbCompletionist: r.hltbCompletionist,
    hltbManual: r.hltbManual === null ? null : Boolean(r.hltbManual),
    steamPlaytimeMedian: r.steamPlaytimeMedian,
    steamPlaytimeSampleSize: r.steamPlaytimeSampleSize,
    steamPlaytimeMissCount: r.steamPlaytimeMissCount,
    playtimeSource: normalizePlaytimePreference(r.playtimeSource),
    playtimeSourceChosenAt: r.playtimeSourceChosenAt,
    currentPrice: r.currentPrice,
    personalInterest: r.personalInterest ?? 3,
    interestRatedAt: r.interestRatedAt,
    enjoymentRating: r.enjoymentRating,
    enjoymentRatedAt: r.enjoymentRatedAt,
  }));
}

export function getMissingHltbCount(userId: string): number {
  const db = getDb();
  const result = db.all(sql`
    SELECT COUNT(*) as count
    FROM user_games ug
    INNER JOIN games g ON ug.game_id = g.id
    WHERE ug.user_id = ${userId}
      AND g.hltb_main IS NULL
  `) as Array<{ count: number }>;
  return result[0]?.count ?? 0;
}

// ============================================
// Price Alerts
// ============================================

export interface PriceAlertRow {
  id: number;
  gameId: number;
  targetPrice: number | null;
  notifyOnAllTimeLow: boolean;
  notifyOnThreshold: boolean;
  isActive: boolean;
  lastNotifiedAt: string | null;
  createdAt: string;
}

export interface ActiveAlertRow extends PriceAlertRow {
  title: string;
  headerImageUrl: string | null;
  steamAppId: number;
  // The link these prices were read with. An alert is dropped when the game has another one by the time it is sent.
  itadGameId?: string | null;
  reviewDescription: string | null;
  hltbMain: number | null;
  // Purchase-basis inputs: the alert's $/hr uses the same basis as its score.
  hltbManual: boolean | null;
  steamPlaytimeMedian: number | null;
  steamPlaytimeSampleSize: number | null;
  playtimeSource: string | null;
  isReleased: boolean | null;
  // Latest price snapshot
  currentPrice: number;
  regularPrice: number;
  discountPercent: number;
  historicalLowPrice: number | null;
  isHistoricalLow: boolean;
  store: string;
  storeUrl: string | null;
  // Previous snapshot's ATL for new-vs-still-at-ATL classification
  prevHistoricalLowPrice: number | null;
  // Stored prices of the current link (gate against firing alerts on too little history)
  snapshotCount: number;
  // created_at of the picked latest-price row. Rewritten only when the row takes the
  // place of a price of an earlier link, so a repeated read of that snapshot keeps the
  // same identity.
  latestSnapshotAt: string | null;
  // Price announced by the last individual alert, with legacy reconstruction
  // for pre-migration stamps. Only a strictly lower current price is new.
  notifiedLowPrice: number | null;
  // Launch (Steam free-text) and the earliest stored snapshot day — the inputs to
  // the short-history check that replaces an ATL claim the history can't back.
  releaseDate: string | null;
  earliestSnapshotDate: string | null;
}

export interface AlertWithGame extends PriceAlertRow {
  title: string;
  headerImageUrl: string | null;
  steamAppId: number;
  currentPrice: number | null;
  regularPrice: number | null;
  discountPercent: number | null;
  historicalLowPrice: number | null;
  // Stale-price rule (price-age.ts). False and null when there is no price.
  priceIsStale: boolean;
  priceAgeHours: number | null;
}

export function upsertPriceAlert(
  gameId: number,
  data: Partial<{
    targetPrice: number;
    notifyOnAllTimeLow: boolean;
    notifyOnThreshold: boolean;
    isActive: boolean;
  }>,
  userId: string
): number {
  const db = getDb();

  const result = db
    .insert(priceAlerts)
    .values({
      userId,
      gameId,
      targetPrice: data.targetPrice,
      notifyOnAllTimeLow: data.notifyOnAllTimeLow ?? true,
      notifyOnThreshold: data.notifyOnThreshold ?? true,
      isActive: data.isActive ?? true,
    })
    .onConflictDoUpdate({
      target: [priceAlerts.userId, priceAlerts.gameId],
      set: {
        // Always set isActive to avoid Drizzle "No values to set" error on empty set
        isActive: data.isActive ?? true,
        ...(data.targetPrice !== undefined && { targetPrice: data.targetPrice }),
        ...(data.notifyOnAllTimeLow !== undefined && { notifyOnAllTimeLow: data.notifyOnAllTimeLow }),
        ...(data.notifyOnThreshold !== undefined && { notifyOnThreshold: data.notifyOnThreshold }),
      },
    })
    .returning({ id: priceAlerts.id })
    .get();

  return result.id;
}

export function getPriceAlertForGame(gameId: number, userId: string): PriceAlertRow | null {
  const db = getDb();

  const row = db
    .select({
      id: priceAlerts.id,
      gameId: priceAlerts.gameId,
      targetPrice: priceAlerts.targetPrice,
      notifyOnAllTimeLow: priceAlerts.notifyOnAllTimeLow,
      notifyOnThreshold: priceAlerts.notifyOnThreshold,
      isActive: priceAlerts.isActive,
      lastNotifiedAt: priceAlerts.lastNotifiedAt,
      createdAt: priceAlerts.createdAt,
    })
    .from(priceAlerts)
    .where(and(eq(priceAlerts.gameId, gameId), eq(priceAlerts.userId, userId)))
    .get();

  if (!row) return null;

  return {
    id: row.id,
    gameId: row.gameId,
    targetPrice: row.targetPrice,
    notifyOnAllTimeLow: row.notifyOnAllTimeLow ?? true,
    notifyOnThreshold: row.notifyOnThreshold ?? true,
    isActive: row.isActive ?? true,
    lastNotifiedAt: row.lastNotifiedAt,
    createdAt: row.createdAt,
  };
}

/**
 * Active explicit alerts with their latest price. A game whose latest price is
 * stale at `now` (price-age.ts) is left out, so no alert or digest treats an
 * old price as a current deal.
 */
export function getActivePriceAlerts(userId: string, now: Date = new Date()): ActiveAlertRow[] {
  const db = getDb();

  // Raw SQL for the complex join with latest snapshot subquery
  interface RawAlertRow {
    alertId: number;
    gameId: number;
    targetPrice: number | null;
    notifyOnAllTimeLow: number;
    notifyOnThreshold: number;
    lastNotifiedAt: string | null;
    createdAt: string;
    title: string;
    headerImageUrl: string | null;
    steamAppId: number;
    itadGameId: string | null;
    reviewDescription: string | null;
    hltbMain: number | null;
    hltbManual: number | null;
    steamPlaytimeMedian: number | null;
    steamPlaytimeSampleSize: number | null;
    playtimeSource: string | null;
    isReleased: number | null;
    currentPrice: number;
    regularPrice: number;
    discountPercent: number;
    historicalLowPrice: number | null;
    isHistoricalLow: number;
    store: string;
    storeUrl: string | null;
    prevHistoricalLowPrice: number | null;
    snapshotCount: number;
    latestSnapshotAt: string | null;
    notifiedLowPrice: number | null;
    releaseDate: string | null;
    earliestSnapshotDate: string | null;
  }

  const rows = db.all(sql`
    SELECT
      pa.id as alertId,
      pa.game_id as gameId,
      pa.target_price as targetPrice,
      pa.notify_on_all_time_low as notifyOnAllTimeLow,
      pa.notify_on_threshold as notifyOnThreshold,
      pa.last_notified_at as lastNotifiedAt,
      pa.created_at as createdAt,
      g.title,
      g.header_image_url as headerImageUrl,
      g.steam_app_id as steamAppId,
      g.itad_game_id as itadGameId,
      g.review_description as reviewDescription,
      g.hltb_main as hltbMain,
      g.hltb_manual as hltbManual,
      g.steam_playtime_median as steamPlaytimeMedian,
      g.steam_playtime_sample_size as steamPlaytimeSampleSize,
      ug.playtime_source as playtimeSource,
      g.is_released as isReleased,
      ps.price_current as currentPrice,
      ps.price_regular as regularPrice,
      ps.discount_percent as discountPercent,
      ps.historical_low_price as historicalLowPrice,
      ps.is_historical_low as isHistoricalLow,
      ps.store,
      ps.url as storeUrl,
      (SELECT ps_prev.historical_low_price
       FROM price_snapshots ps_prev
       WHERE ps_prev.id = ${previousSnapshotIdSql(sql`g.id`, sql`ps.snapshot_date`, sql`ps.observed_at`)}
      ) as prevHistoricalLowPrice,
      (SELECT COUNT(*) FROM price_snapshots ps_all WHERE ps_all.game_id = g.id AND ${currentLinkSql(sql`ps_all`)}) as snapshotCount,
      ps.created_at as latestSnapshotAt,
      ${notifiedLowPriceSql(sql`g.id`, sql`pa.last_notified_at`, sql`pa.notified_price`)} as notifiedLowPrice,
      g.release_date as releaseDate,
      (SELECT MIN(ps_first.snapshot_date) FROM price_snapshots ps_first WHERE ps_first.game_id = g.id AND ${currentLinkSql(sql`ps_first`)}) as earliestSnapshotDate
    FROM price_alerts pa
    INNER JOIN games g ON pa.game_id = g.id
    INNER JOIN user_games ug ON g.id = ug.game_id AND ug.user_id = ${userId}
    INNER JOIN price_snapshots ps ON ps.id = ${latestSnapshotIdSql(sql`g.id`)}
    WHERE pa.is_active = 1
      AND pa.user_id = ${userId}
      AND ug.is_watchlisted = 1
      AND ${freshPriceSql(sql`ps.observed_at`, sql`ps.snapshot_date`, now)}
  `) as RawAlertRow[];

  return rows.map((r) => ({
    id: r.alertId,
    gameId: r.gameId,
    targetPrice: r.targetPrice,
    notifyOnAllTimeLow: Boolean(r.notifyOnAllTimeLow),
    notifyOnThreshold: Boolean(r.notifyOnThreshold),
    isActive: true as const,
    lastNotifiedAt: r.lastNotifiedAt,
    createdAt: r.createdAt,
    title: r.title,
    headerImageUrl: r.headerImageUrl,
    steamAppId: r.steamAppId,
    itadGameId: r.itadGameId,
    reviewDescription: r.reviewDescription,
    hltbMain: r.hltbMain,
    hltbManual: r.hltbManual === null ? null : Boolean(r.hltbManual),
    steamPlaytimeMedian: r.steamPlaytimeMedian,
    steamPlaytimeSampleSize: r.steamPlaytimeSampleSize,
    playtimeSource: r.playtimeSource,
    isReleased: r.isReleased === null ? null : Boolean(r.isReleased),
    currentPrice: r.currentPrice,
    regularPrice: r.regularPrice,
    discountPercent: r.discountPercent,
    historicalLowPrice: r.historicalLowPrice,
    isHistoricalLow: Boolean(r.isHistoricalLow),
    store: r.store,
    storeUrl: r.storeUrl,
    prevHistoricalLowPrice: r.prevHistoricalLowPrice,
    snapshotCount: r.snapshotCount,
    latestSnapshotAt: r.latestSnapshotAt,
    notifiedLowPrice: r.notifiedLowPrice,
    releaseDate: r.releaseDate,
    earliestSnapshotDate: r.earliestSnapshotDate,
  }));
}

export function getAllPriceAlertsWithGames(userId: string, now: Date = new Date()): AlertWithGame[] {
  const db = getDb();

  interface RawRow {
    id: number;
    gameId: number;
    targetPrice: number | null;
    notifyOnAllTimeLow: number;
    notifyOnThreshold: number;
    isActive: number;
    lastNotifiedAt: string | null;
    createdAt: string;
    title: string;
    headerImageUrl: string | null;
    steamAppId: number;
    currentPrice: number | null;
    regularPrice: number | null;
    discountPercent: number | null;
    historicalLowPrice: number | null;
    snapshotDate: string | null;
    observedAt: string | null;
  }

  const rows = db.all(sql`
    SELECT
      pa.id,
      pa.game_id as gameId,
      pa.target_price as targetPrice,
      pa.notify_on_all_time_low as notifyOnAllTimeLow,
      pa.notify_on_threshold as notifyOnThreshold,
      pa.is_active as isActive,
      pa.last_notified_at as lastNotifiedAt,
      pa.created_at as createdAt,
      g.title,
      g.header_image_url as headerImageUrl,
      g.steam_app_id as steamAppId,
      ps.price_current as currentPrice,
      ps.price_regular as regularPrice,
      ps.discount_percent as discountPercent,
      ps.historical_low_price as historicalLowPrice,
      ps.snapshot_date as snapshotDate,
      ps.observed_at as observedAt
    FROM price_alerts pa
    INNER JOIN games g ON pa.game_id = g.id
    LEFT JOIN price_snapshots ps ON ps.id = ${latestSnapshotIdSql(sql`g.id`)}
    WHERE pa.user_id = ${userId}
    ORDER BY pa.is_active DESC, g.title ASC
  `) as RawRow[];

  return rows.map((r) => {
    const priced = r.currentPrice !== null;
    const age = { snapshotDate: r.snapshotDate, observedAt: r.observedAt };
    return {
      id: r.id,
      gameId: r.gameId,
      targetPrice: r.targetPrice,
      notifyOnAllTimeLow: Boolean(r.notifyOnAllTimeLow),
      notifyOnThreshold: Boolean(r.notifyOnThreshold),
      isActive: Boolean(r.isActive),
      lastNotifiedAt: r.lastNotifiedAt,
      createdAt: r.createdAt,
      title: r.title,
      headerImageUrl: r.headerImageUrl,
      steamAppId: r.steamAppId,
      currentPrice: r.currentPrice,
      regularPrice: r.regularPrice,
      discountPercent: r.discountPercent,
      historicalLowPrice: r.historicalLowPrice,
      priceIsStale: priced && isStalePrice(age, now),
      priceAgeHours: priced ? priceAgeHours(age, now) : null,
    };
  });
}

export function updateAlertLastNotified(alertId: number, notifiedPrice?: number): void {
  const db = getDb();
  db.update(priceAlerts)
    .set({ lastNotifiedAt: new Date().toISOString(), notifiedPrice })
    .where(eq(priceAlerts.id, alertId))
    .run();
}

export function updatePriceAlert(
  alertId: number,
  updates: Partial<{
    targetPrice: number;
    notifyOnAllTimeLow: boolean;
    notifyOnThreshold: boolean;
    isActive: boolean;
  }>,
  userId: string
): boolean {
  const db = getDb();
  const result = db
    .update(priceAlerts)
    .set(updates)
    .where(and(eq(priceAlerts.id, alertId), eq(priceAlerts.userId, userId)))
    .run();
  return result.changes > 0;
}

export function deletePriceAlert(alertId: number, userId: string): boolean {
  const db = getDb();
  const result = db
    .delete(priceAlerts)
    .where(and(eq(priceAlerts.id, alertId), eq(priceAlerts.userId, userId)))
    .run();
  return result.changes > 0;
}

export function getAlertStats(userId: string): { activeCount: number; recentlyTriggered: number } {
  const db = getDb();

  const activeRow = db
    .select({ count: sql<number>`count(*)` })
    .from(priceAlerts)
    .where(and(eq(priceAlerts.userId, userId), eq(priceAlerts.isActive, true)))
    .get();

  const weekAgo = new Date();
  weekAgo.setDate(weekAgo.getDate() - 7);

  const triggeredRow = db
    .select({ count: sql<number>`count(*)` })
    .from(priceAlerts)
    .where(
      and(
        eq(priceAlerts.userId, userId),
        sql`${priceAlerts.lastNotifiedAt} IS NOT NULL AND ${priceAlerts.lastNotifiedAt} >= ${weekAgo.toISOString()}`
      )
    )
    .get();

  return {
    activeCount: activeRow?.count ?? 0,
    recentlyTriggered: triggeredRow?.count ?? 0,
  };
}

// ===========================================
// Auto ATL Deal Alerts
// ===========================================

export interface AutoAlertCandidate {
  gameId: number;
  title: string;
  headerImageUrl: string | null;
  steamAppId: number;
  // The link these prices were read with. An alert is dropped when the game has another one by the time it is sent.
  itadGameId?: string | null;
  reviewDescription: string | null;
  hltbMain: number | null;
  // Purchase-basis inputs: the alert's $/hr uses the same basis as its score.
  hltbManual: boolean | null;
  steamPlaytimeMedian: number | null;
  steamPlaytimeSampleSize: number | null;
  playtimeSource: string | null;
  isReleased: boolean | null;
  currentPrice: number;
  regularPrice: number;
  discountPercent: number;
  historicalLowPrice: number | null;
  dealScore: number;
  store: string;
  storeUrl: string | null;
  lastAutoAlertAt: string | null;
  // Previous snapshot's ATL for new-vs-still-at-ATL classification
  prevHistoricalLowPrice: number | null;
  // Stored prices of the current link (gate against firing alerts on too little history)
  snapshotCount: number;
  // created_at of the picked latest-price row. Rewritten only when the row takes the
  // place of a price of an earlier link, so a repeated read of that snapshot keeps the
  // same identity.
  latestSnapshotAt: string | null;
  // Price announced by the last individual auto alert, with the same legacy
  // fallback as ActiveAlertRow.notifiedLowPrice.
  notifiedLowPrice: number | null;
  // Launch (Steam free-text) and the earliest stored snapshot day — the inputs to
  // the short-history check that replaces an ATL claim the history can't back.
  releaseDate: string | null;
  earliestSnapshotDate: string | null;
}

/**
 * Get wishlisted, released games at ATL with deal score >= minScore
 * that don't have an active price alert and haven't opted out.
 * An inactive row (unwatch deactivates, it does not delete) does not exclude.
 * A game whose latest price is stale at `now` (price-age.ts) is left out.
 */
export function getAutoAlertCandidates(userId: string, minDealScore: number, now: Date = new Date()): AutoAlertCandidate[] {
  const db = getDb();

  interface RawRow {
    gameId: number;
    title: string;
    headerImageUrl: string | null;
    steamAppId: number;
    itadGameId: string | null;
    reviewDescription: string | null;
    hltbMain: number | null;
    hltbManual: number | null;
    steamPlaytimeMedian: number | null;
    steamPlaytimeSampleSize: number | null;
    playtimeSource: string | null;
    isReleased: number | null;
    currentPrice: number;
    regularPrice: number;
    discountPercent: number;
    historicalLowPrice: number | null;
    dealScore: number;
    store: string;
    storeUrl: string | null;
    lastAutoAlertAt: string | null;
    prevHistoricalLowPrice: number | null;
    snapshotCount: number;
    latestSnapshotAt: string | null;
    notifiedLowPrice: number | null;
    releaseDate: string | null;
    earliestSnapshotDate: string | null;
  }

  const rows = db.all(sql`
    SELECT
      g.id as gameId,
      g.title,
      g.header_image_url as headerImageUrl,
      g.steam_app_id as steamAppId,
      g.itad_game_id as itadGameId,
      g.review_description as reviewDescription,
      g.hltb_main as hltbMain,
      g.hltb_manual as hltbManual,
      g.steam_playtime_median as steamPlaytimeMedian,
      g.steam_playtime_sample_size as steamPlaytimeSampleSize,
      ug.playtime_source as playtimeSource,
      g.is_released as isReleased,
      ps.price_current as currentPrice,
      ps.price_regular as regularPrice,
      ps.discount_percent as discountPercent,
      ps.historical_low_price as historicalLowPrice,
      ps.deal_score as dealScore,
      ps.store,
      ps.url as storeUrl,
      ug.last_auto_alert_at as lastAutoAlertAt,
      (SELECT ps_prev.historical_low_price
       FROM price_snapshots ps_prev
       WHERE ps_prev.id = ${previousSnapshotIdSql(sql`g.id`, sql`ps.snapshot_date`, sql`ps.observed_at`)}
      ) as prevHistoricalLowPrice,
      (SELECT COUNT(*) FROM price_snapshots ps_all WHERE ps_all.game_id = g.id AND ${currentLinkSql(sql`ps_all`)}) as snapshotCount,
      ps.created_at as latestSnapshotAt,
      ${notifiedLowPriceSql(sql`g.id`, sql`ug.last_auto_alert_at`, sql`ug.last_auto_alert_price`)} as notifiedLowPrice,
      g.release_date as releaseDate,
      (SELECT MIN(ps_first.snapshot_date) FROM price_snapshots ps_first WHERE ps_first.game_id = g.id AND ${currentLinkSql(sql`ps_first`)}) as earliestSnapshotDate
    FROM user_games ug
    INNER JOIN games g ON ug.game_id = g.id
    INNER JOIN price_snapshots ps ON ps.id = ${latestSnapshotIdSql(sql`g.id`)}
    WHERE ug.user_id = ${userId}
      AND ug.is_wishlisted = 1
      AND (ug.auto_alert_disabled = 0 OR ug.auto_alert_disabled IS NULL)
      AND g.is_released = 1
      AND ps.is_historical_low = 1
      AND (ps.deal_score >= ${minDealScore} OR ps.price_current = 0)
      AND ${freshPriceSql(sql`ps.observed_at`, sql`ps.snapshot_date`, now)}
      AND NOT EXISTS (
        SELECT 1 FROM price_alerts pa
        WHERE pa.game_id = g.id AND pa.user_id = ${userId} AND pa.is_active = 1
      )
  `) as RawRow[];

  return rows.map((r) => ({
    ...r,
    hltbManual: r.hltbManual === null ? null : Boolean(r.hltbManual),
    isReleased: r.isReleased === null ? null : Boolean(r.isReleased),
  }));
}

export function updateAutoAlertLastNotified(gameId: number, userId: string, notifiedPrice?: number): void {
  const db = getDb();
  db.update(userGames)
    .set({ lastAutoAlertAt: new Date().toISOString(), lastAutoAlertPrice: notifiedPrice })
    .where(and(eq(userGames.gameId, gameId), eq(userGames.userId, userId)))
    .run();
}

// ============================================
// Dashboard Charts
// ============================================

/**
 * Top genres across all user games (owned + wishlisted), counted by game.
 * Returns top N genres sorted by count descending.
 */
export function getGenreDistribution(userId: string, limit = 8): Array<{ name: string; count: number }> {
  const db = getDb();
  const rows = db.all(sql`
    SELECT t.name, COUNT(DISTINCT gt.game_id) as count
    FROM tags t
    JOIN game_tags gt ON gt.tag_id = t.id
    JOIN user_games ug ON ug.game_id = gt.game_id
    WHERE t.type = 'genre'
      AND ug.user_id = ${userId}
      AND (ug.is_owned = 1 OR (ug.is_wishlisted = 1 AND ug.wishlist_removed_at IS NULL))
    GROUP BY t.name
    ORDER BY count DESC
    LIMIT ${limit}
  `) as Array<{ name: string; count: number }>;
  return rows;
}

/**
 * Distribution of deal scores across user's games with active pricing.
 * Uses getLatestPriceSnapshots (the same function game cards use) to guarantee
 * the chart buckets match what's displayed on wishlist/library pages.
 */
export function getDealScoreDistribution(userId: string): Array<{ bucket: string; count: number }> {
  const db = getDb();
  const { weights, thresholds } = getScoringConfig();

  // Get all user game IDs (owned or wishlisted)
  const userGameRows = db.all(sql`
    SELECT ug.game_id as gameId, ug.personal_interest as personalInterest,
           ug.playtime_source as playtimeSource,
           g.review_score as reviewScore, g.hltb_main as hltbMain,
           g.hltb_manual as hltbManual,
           g.steam_playtime_median as steamPlaytimeMedian,
           g.steam_playtime_sample_size as steamPlaytimeSampleSize,
           g.is_released as isReleased
    FROM user_games ug
    JOIN games g ON g.id = ug.game_id
    WHERE ug.user_id = ${userId}
      AND (ug.is_owned = 1 OR (ug.is_wishlisted = 1 AND ug.wishlist_removed_at IS NULL))
  `) as Array<{
    gameId: number;
    personalInterest: number | null;
    playtimeSource: string | null;
    reviewScore: number | null;
    hltbMain: number | null;
    hltbManual: number | null;
    steamPlaytimeMedian: number | null;
    steamPlaytimeSampleSize: number | null;
    isReleased: number | null;
  }>;

  if (userGameRows.length === 0) return [];

  // Use the exact same snapshot function that game cards use
  const gameIds = userGameRows.map((r) => r.gameId);
  const snapshots = getLatestPriceSnapshots(gameIds);
  const gameDataMap = new Map(userGameRows.map((r) => [r.gameId, r]));

  const buckets: Record<string, number> = { Poor: 0, Okay: 0, Good: 0, Great: 0, Excellent: 0 };

  for (const [gameId, snapshot] of snapshots) {
    if (snapshot.priceCurrent <= 0) continue;
    const gameData = gameDataMap.get(gameId);
    if (!gameData) continue;

    const score = calculateDealScore({
      currentPrice: snapshot.priceCurrent,
      regularPrice: snapshot.priceRegular,
      historicalLow: snapshot.historicalLowPrice ?? snapshot.priceCurrent,
      reviewPercent: gameData.reviewScore,
      hltbMainHours: resolvePurchaseBasis({
        playtimePreference: gameData.playtimeSource,
        hltbMain: gameData.hltbMain,
        hltbManual: gameData.hltbManual == null ? null : gameData.hltbManual === 1,
        steamPlaytimeMedian: gameData.steamPlaytimeMedian,
        steamPlaytimeSampleSize: gameData.steamPlaytimeSampleSize,
        isReleased: gameData.isReleased == null ? null : gameData.isReleased === 1,
      }).hours,
      personalInterest: gameData.personalInterest ?? 3,
    }, weights, thresholds);

    // Thresholds match getScoreRating() in scoring/engine.ts
    if (score.overall >= 85) buckets.Excellent++;
    else if (score.overall >= 70) buckets.Great++;
    else if (score.overall >= 55) buckets.Good++;
    else if (score.overall >= 40) buckets.Okay++;
    else buckets.Poor++;
  }

  return Object.entries(buckets).map(([bucket, count]) => ({ bucket, count }));
}

export type ValueReceivedBucket = ValueReceivedTier | 'none';

export interface ValueReceivedOverview {
  /** Owned-game counts per value tier, plus a "none" bucket (no baseline to grade). */
  distribution: Array<{ bucket: ValueReceivedBucket; count: number }>;
  stats: {
    totalSpent: number; // sum of recorded price_paid across owned games (USD)
    pricedGames: number; // owned games with a recorded price
    totalHours: number; // total hours played across owned games
    blendedDollarsPerHour: number | null; // totalSpent(money-lens) / hours(money-lens)
    expectedValueHits: number; // money-lens games that reached/exceeded expected value
    moneyLensGames: number; // owned games graded on the money lens (priced + played)
  };
}

/**
 * Rollup of Value Received across a set of owned games. Computes each game's
 * tier in JS via {@link calculateValueReceived} (the score has no stored column), so
 * the donut and the stat tile stay in lockstep with the per-card badges.
 *
 * `filters` is optional; omitted, it reproduces the original unfiltered "every owned
 * game" query, which the Dashboard relies on for its library-wide numbers. The Library
 * page passes its own `GameFilters` (the same object `getEnrichedGames` uses for the
 * grid) via the shared `buildGameFilterConditions`, so these cards can't drift from the
 * grid beneath them. `valueReceivedTier` is matched against `vr.tier` in the loop below
 * instead of re-deriving the SQL ordinal.
 */
export function getValueReceivedOverview(userId: string, filters?: GameFilters): ValueReceivedOverview {
  const db = getDb();
  const { thresholds } = getScoringConfig();

  const conditions = filters
    ? buildGameFilterConditions(filters, userId)
    : [eq(userGames.userId, userId), eq(userGames.isOwned, true)];

  if (filters?.earlyAccess === true) {
    conditions.push(sql`${games.isEarlyAccess} = 1`);
  } else if (filters?.earlyAccess === false) {
    conditions.push(sql`(${games.isEarlyAccess} IS NULL OR ${games.isEarlyAccess} = 0)`);
  }

  const rows = db
    .select({
      playtimeMinutes: userGames.playtimeMinutes,
      pricePaid: userGames.pricePaid,
      playtimeSource: userGames.playtimeSource,
      reviewScore: games.reviewScore,
      hltbMain: games.hltbMain,
      steamPlaytimeMedian: games.steamPlaytimeMedian,
      // Pass release status into getEffectivePlaytimeHours below so the donut can't
      // silently disagree with the grid's effectiveHoursExpr / the per-card badge
      // on an unreleased, HLTB-less game.
      isReleased: games.isReleased,
    })
    .from(games)
    .innerJoin(userGames, eq(games.id, userGames.gameId))
    .where(and(...conditions))
    .all();

  const buckets: Record<ValueReceivedBucket, number> = {
    exceeded: 0,
    realized: 0,
    approaching: 0,
    unrealized: 0,
    none: 0,
  };

  let totalSpent = 0;
  let pricedGames = 0;
  let totalMinutes = 0;
  let moneyLensSpent = 0;
  let moneyLensMinutes = 0;
  let expectedValueHits = 0;
  let moneyLensGames = 0;

  for (const r of rows) {
    const vr = calculateValueReceived(
      {
        playtimeMinutes: r.playtimeMinutes ?? 0,
        hltbMainHours: getEffectivePlaytimeHours({ ...r, isReleased: r.isReleased ?? null }),
        reviewPercent: r.reviewScore,
        pricePaid: r.pricePaid,
      },
      thresholds,
    );

    // Value-tier filter is applied here, against the tier this same call just computed,
    // rather than re-deriving the SQL ordinal — one source of truth per game, no drift.
    if (filters?.valueReceivedTier && (vr.lens === 'none' || vr.tier !== filters.valueReceivedTier)) {
      continue;
    }

    buckets[vr.lens === 'none' ? 'none' : vr.tier]++;
    totalMinutes += Math.max(0, r.playtimeMinutes ?? 0);
    if (r.pricePaid != null && r.pricePaid > 0) {
      totalSpent += r.pricePaid;
      pricedGames++;
    }
    if (vr.lens === 'money') {
      // Money lens implies pricePaid > 0 and playtime > 0 (see calculateValueReceived).
      moneyLensGames++;
      moneyLensSpent += r.pricePaid ?? 0;
      moneyLensMinutes += Math.max(0, r.playtimeMinutes ?? 0);
      if (vr.receivedExpectedValue) expectedValueHits++;
    }
  }

  const moneyLensHours = moneyLensMinutes / 60;
  const blendedDollarsPerHour =
    moneyLensHours > 0 ? Math.round((moneyLensSpent / moneyLensHours) * 100) / 100 : null;

  return {
    distribution: (Object.keys(buckets) as ValueReceivedBucket[]).map((bucket) => ({
      bucket,
      count: buckets[bucket],
    })),
    stats: {
      totalSpent: Math.round(totalSpent * 100) / 100,
      pricedGames,
      totalHours: Math.round(totalMinutes / 60),
      blendedDollarsPerHour,
      expectedValueHits,
      moneyLensGames,
    },
  };
}

/**
 * Per-game inputs for the Deal Outcomes report (`getDealOutcomeInputs`'s consumer,
 * see {@link DealOutcomeInput}) — joins purchase-time context (store/discount/deal
 * score, from the price_snapshot nearest to, on or before, the recorded purchase
 * date) and genre tags onto the owned+priced games `getValueReceivedOverview`
 * already scores. Only owned games with a recorded price qualify — pricePaid is
 * the one fact every "was this deal worth it" comparison needs, and we never
 * fabricate one (mirrors the honest-boundary convention in
 * capturePricePaidSuggestions).
 *
 * The purchase-time snapshot is the shared latest-price pick on or before the
 * confirmed purchase date `purchasedAt` (latestSnapshotIdSql with asOf).
 * Store/discount/deal score are null whenever the purchase date is unknown or
 * the game has no earlier price history; the caller buckets those as "Unknown"
 * rather than guessing. `pricePaidAt` records data entry, not purchase time.
 */
export function getDealOutcomeInputs(userId: string): DealOutcomeInput[] {
  const db = getDb();

  const rows = db.all(sql`
    SELECT ug.game_id as gameId,
           g.title as title,
           ug.price_paid as pricePaid,
           ug.purchased_at as purchasedAt,
           ug.playtime_minutes as playtimeMinutes,
           ug.playtime_source as playtimeSource,
           g.hltb_main as hltbMain,
           g.hltb_manual as hltbManual,
           g.steam_playtime_median as steamPlaytimeMedian,
           g.steam_playtime_sample_size as steamPlaytimeSampleSize,
           g.review_score as reviewScore,
           ug.enjoyment_rating as enjoymentRating,
           ug.completion_status as completionStatus,
           g.is_released as isReleased
    FROM user_games ug
    JOIN games g ON g.id = ug.game_id
    WHERE ug.user_id = ${userId} AND ug.is_owned = 1
      AND ug.price_paid IS NOT NULL AND ug.price_paid > 0
  `) as Array<{
    gameId: number;
    title: string;
    pricePaid: number;
    purchasedAt: string | null;
    playtimeMinutes: number | null;
    playtimeSource: string | null;
    hltbMain: number | null;
    hltbManual: number | null;
    steamPlaytimeMedian: number | null;
    steamPlaytimeSampleSize: number | null;
    reviewScore: number | null;
    enjoymentRating: number | null;
    completionStatus: string;
    // Raw SQLite integer (0/1) or null — normalized to boolean|null below, same
    // as every other isReleased read site in this file.
    isReleased: number | null;
  }>;

  if (rows.length === 0) return [];

  const gameIds = rows.map((r) => r.gameId);

  // Genre tags — a game may carry several; the aggregation layer attributes the
  // outcome to each (same multi-attribution convention as getGenreDistribution).
  const genreRows = db
    .select({ gameId: gameTags.gameId, name: tags.name })
    .from(gameTags)
    .innerJoin(tags, eq(tags.id, gameTags.tagId))
    .where(and(eq(tags.type, 'genre'), inArray(gameTags.gameId, gameIds)))
    .all();
  const genresByGame = new Map<number, string[]>();
  for (const r of genreRows) {
    const list = genresByGame.get(r.gameId);
    if (list) list.push(r.name);
    else genresByGame.set(r.gameId, [r.name]);
  }

  // Purchase-time snapshot — the shared latest-price row on or before
  // purchasedAt. One query per priced game (bounded by the owned+priced
  // library); unknown purchase date or no snapshot ⇒ left null.
  const snapshotByGame = new Map<
    number,
    { store: string; discountPercent: number | null; dealScore: number | null }
  >();
  for (const r of rows) {
    if (!r.purchasedAt) continue;
    const purchaseDate = r.purchasedAt.slice(0, 10); // normalize to YYYY-MM-DD
    const snap = db
      .select({
        store: priceSnapshots.store,
        discountPercent: priceSnapshots.discountPercent,
        dealScore: priceSnapshots.dealScore,
      })
      .from(priceSnapshots)
      .where(sql`${priceSnapshots.id} = ${latestSnapshotIdSql(sql`${r.gameId}`, purchaseDate)}`)
      .get();
    if (snap) {
      snapshotByGame.set(r.gameId, {
        store: snap.store,
        discountPercent: snap.discountPercent ?? null,
        dealScore: snap.dealScore ?? null,
      });
    }
  }

  return rows.map((r) => {
    const snap = snapshotByGame.get(r.gameId) ?? null;
    return {
      gameId: r.gameId,
      title: r.title,
      pricePaid: r.pricePaid,
      playtimeMinutes: r.playtimeMinutes ?? 0,
      playtimeSource: r.playtimeSource,
      hltbMain: r.hltbMain,
      hltbManual: r.hltbManual === null ? null : r.hltbManual === 1,
      steamPlaytimeMedian: r.steamPlaytimeMedian,
      steamPlaytimeSampleSize: r.steamPlaytimeSampleSize,
      reviewPercent: r.reviewScore,
      enjoymentRating: r.enjoymentRating,
      completionStatus: r.completionStatus,
      genres: genresByGame.get(r.gameId) ?? [],
      store: snap?.store ?? null,
      discountPercent: snap?.discountPercent ?? null,
      dealScore: snap?.dealScore ?? null,
      // Pass release status into computeDealOutcome's
      // getEffectivePlaytimeHours call so an unreleased HLTB-less purchase reads
      // 'unknown', not a Steam-median-derived hit/miss.
      isReleased: r.isReleased === null ? null : r.isReleased === 1,
    };
  });
}

/**
 * Inputs for the purchase-outcomes tables (see `computePurchaseOutcomes` in
 * scoring/purchaseOutcomes.ts): every owned game with a recorded price above
 * zero, with its confirmed purchase date (or null), lifetime Steam minutes and
 * enjoyment rating, plus how many owned games have no price for the coverage
 * line. A zero or unknown price never reaches a table, as in
 * `getDealOutcomeInputs`; `pricePaidAt` (when a price was typed in) is never
 * read as a purchase date.
 */
export function getPurchaseOutcomeInputs(userId: string): PurchaseOutcomeInputs {
  const db = getDb();

  const rows = db.all(sql`
    SELECT ug.game_id as gameId,
           g.title as title,
           ug.price_paid as pricePaid,
           ug.purchased_at as purchasedAt,
           ug.playtime_minutes as playtimeMinutes,
           ug.enjoyment_rating as enjoymentRating
    FROM user_games ug
    JOIN games g ON g.id = ug.game_id
    WHERE ug.user_id = ${userId} AND ug.is_owned = 1
      AND ug.price_paid IS NOT NULL AND ug.price_paid > 0
    ORDER BY ug.game_id
  `) as Array<{
    gameId: number;
    title: string;
    pricePaid: number;
    purchasedAt: string | null;
    playtimeMinutes: number | null;
    enjoymentRating: number | null;
  }>;

  const unpriced = db.get(sql`
    SELECT COUNT(*) as n
    FROM user_games ug
    WHERE ug.user_id = ${userId} AND ug.is_owned = 1
      AND (ug.price_paid IS NULL OR ug.price_paid <= 0)
  `) as { n: number } | undefined;

  return {
    games: rows.map((r) => ({
      gameId: r.gameId,
      title: r.title,
      pricePaid: r.pricePaid,
      purchasedAt: r.purchasedAt,
      playtimeMinutes: r.playtimeMinutes ?? 0,
      enjoymentRating: r.enjoymentRating,
    })),
    unpricedOwnedCount: unpriced?.n ?? 0,
  };
}

export type ActivityType = 'wishlisted' | 'played' | 'new_atl';

export interface ActivityEvent {
  type: ActivityType;
  gameId: number;
  title: string;
  detail: string;
  date: string;
}

/**
 * Recently wishlisted games (the "New Wishlisted" activity tab).
 *
 * Ordered by the true Steam wishlist-add date (`wishlisted_at`) when known,
 * falling back to Hoard's `created_at` for Hoard-only/local entries and rows
 * predating that column. Only currently-wishlisted games (not removed locally)
 * qualify — a game you've since unwishlisted is no longer news.
 */
export function getRecentWishlisted(userId: string, limit = 10): ActivityEvent[] {
  const db = getDb();

  const rows = db.all(sql`
    SELECT
      g.id as game_id,
      g.title,
      SUBSTR(COALESCE(ug.wishlisted_at, ug.created_at), 1, 10) as date
    FROM user_games ug
    JOIN games g ON g.id = ug.game_id
    WHERE ug.user_id = ${userId}
      AND ug.is_wishlisted = 1
      AND ug.wishlist_removed_at IS NULL
    ORDER BY COALESCE(ug.wishlisted_at, ug.created_at) DESC
    LIMIT ${limit}
  `) as Array<{ game_id: number; title: string; date: string }>;

  return rows.map((r) => ({
    type: 'wishlisted' as const,
    gameId: r.game_id,
    title: r.title,
    detail: 'Added to wishlist',
    date: r.date,
  }));
}

/**
 * Recently played games (the "Played" activity tab). Owned games with a
 * `last_played` timestamp and non-zero playtime, most-recently-played first.
 * Deal/price events live on the New ATLs tab via {@link getRecentAtlEvents}.
 */
export function getRecentPlayed(userId: string, limit = 10): ActivityEvent[] {
  const db = getDb();

  const rows = db.all(sql`
    SELECT
      g.id as game_id,
      g.title,
      ROUND(ug.playtime_minutes / 60.0, 1) || 'h played' as detail,
      ug.last_played as date
    FROM user_games ug
    JOIN games g ON g.id = ug.game_id
    WHERE ug.user_id = ${userId}
      AND ug.is_owned = 1
      AND ug.last_played IS NOT NULL
      AND ug.playtime_minutes > 0
    ORDER BY ug.last_played DESC
    LIMIT ${limit}
  `) as Array<{ game_id: number; title: string; detail: string; date: string }>;

  return rows.map((r) => ({
    type: 'played' as const,
    gameId: r.game_id,
    title: r.title,
    detail: r.detail,
    date: r.date,
  }));
}

/**
 * New all-time-low events from the past N days. A NEW ATL is a snapshot where
 * is_historical_low=1 AND the game has prices from earlier days (including backfilled
 * history) AND none of them is equal to or lower than this one. Filters out games
 * sitting at a previously-known ATL, and first prices — those are not news.
 *
 * One event per game: its newest qualifying day, and the cheapest store when
 * several qualify that day (equal prices: the lowest snapshot id). The text prints
 * dollars, so a low in another currency is never picked; a missing currency counts
 * as USD. Newest events first; games tied on the date go by highest game id.
 */
export function getRecentAtlEvents(
  userId: string,
  daysBack = 14,
  limit = 10,
): ActivityEvent[] {
  const db = getDb();

  // MATERIALIZED keeps the pick at one run per game: the prior-low check reads a
  // game's history, so running it again for every qualifying row blocks the app.
  const rows = db.all(sql`
    WITH newest AS MATERIALIZED (
      SELECT
        g.id AS game_id,
        g.title AS title,
        (
          SELECT ps_new.id FROM price_snapshots ps_new
          WHERE ps_new.game_id = g.id
            AND ps_new.is_historical_low = 1
            AND ps_new.snapshot_date >= date('now', '-' || ${daysBack} || ' days')
            AND COALESCE(ps_new.currency, 'USD') = 'USD'
            AND ${currentLinkSql(sql`ps_new`)}
            AND ${newLowSql(sql`ps_new.game_id`, sql`ps_new.snapshot_date`, sql`ps_new.price_current`)}
          ORDER BY ps_new.snapshot_date DESC, ps_new.price_current ASC, ps_new.id ASC
          LIMIT 1
        ) AS snapshot_id
      FROM user_games ug
      JOIN games g ON g.id = ug.game_id
      WHERE ug.user_id = ${userId}
        AND (ug.is_owned = 1 OR (ug.is_wishlisted = 1 AND ug.wishlist_removed_at IS NULL))
    )
    SELECT
      newest.game_id,
      newest.title,
      ps.price_current as price_current,
      ps.discount_percent as discount_percent,
      ps.snapshot_date as date
    FROM newest
    JOIN price_snapshots ps ON ps.id = newest.snapshot_id
    ORDER BY ps.snapshot_date DESC, newest.game_id DESC
    LIMIT ${limit}
  `) as Array<{ game_id: number; title: string; price_current: number; discount_percent: number; date: string }>;

  return rows.map((r) => ({
    type: 'new_atl' as const,
    gameId: r.game_id,
    title: r.title,
    detail: r.discount_percent > 0
      ? `$${r.price_current.toFixed(2)} (-${r.discount_percent}%) new low`
      : `$${r.price_current.toFixed(2)} new low`,
    date: r.date,
  }));
}
