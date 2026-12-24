import { describe, it, expect, beforeEach, afterEach, vi, afterAll } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import * as schema from './schema';
import { createTestDb, seedGame, seedUserGame, seedPriceSnapshot, seedPriceAlert, seedSetting, seedUser, seedGenre } from './test-helpers';
import type { TestDb } from './test-helpers';
import { SECRET_SETTING_KEYS } from '@/lib/validations';
import { __resetSecretsCryptoStateForTests } from '@/lib/settings/secrets';
import { calculateValueReceived } from '../scoring/valueReceived';
import { calculateDealScore, getEffectivePlaytimeHours } from '../scoring/engine';
import { computeDealOutcome } from '../scoring/dealOutcomes';
import { analyzePriceRecurrence } from '../scoring/priceRecurrence';

// Mock getDb to return our test database
let testDb: TestDb;

vi.mock('./index', async () => {
  const actualSchema = await vi.importActual('./schema');
  return {
    getDb: () => testDb,
    schema: actualSchema,
  };
});

// Import queries AFTER the mock is set up
import {
  getSetting,
  setSetting,
  getAllSettings,
  getScoringConfig,
  getNotificationPreferences,
  upsertGameFromSteam,
  getExistingGamesByAppIds,
  upsertUserGame,
  updateUserGame,
  capturePricePaidSuggestions,
  getPendingPricePaidSuggestions,
  getPendingPricePaidSuggestionsIfEnabled,
  arePricePaidSuggestionsEnabled,
  bulkConfirmPricePaidSuggestions,
  upsertTags,
  getEnrichedGames,
  getEnrichedGameById,
  getDashboardStats,
  getValueReceivedOverview,
  getDealOutcomeInputs,
  createSyncLog,
  completeSyncLog,
  getRecentSyncLogs,
  insertPriceSnapshot,
  bulkInsertPriceSnapshots,
  getLatestPriceSnapshots,
  getPriceHistory,
  getDealsCount,
  upsertPriceAlert,
  getPriceAlertForGame,
  getActivePriceAlerts,
  getAllPriceAlertsWithGames,
  updatePriceAlert,
  deletePriceAlert,
  updateAlertLastNotified,
  getAlertStats,
  getAllGenres,
  getBacklogStats,
  countGames,
  getBacklogThreshold,
  getPlayAgainCompletionPct,
  getPlayAgainDormantMonths,
  getGamesForPriceSync,
  getGamesByIdsForPriceFetch,
  countOwnedGames,
  reconcileOwnership,
  getRecentSyncStats,
  getLastSuccessfulSyncBySource,
  getFirstUserId,
  getUnreleasedCount,
  getGamesForReleaseCheck,
  markGameAsReleased,
  updateReleaseStatus,
  getGamesForMetadataRefresh,
  updateGameMetadata,
  getEarlyAccessSnapshot,
  getAutoAlertCandidates,
  cascadePurchaseCleanup,
  getPreOwnershipState,
  getGamesForTriage,
  getDealScoreDistribution,
  updateGameSteamPlaytime,
  updateManualHltbData,
  setPlaytimeSource,
  recomputeLatestSnapshotDealScore,
  recomputeAllLatestDealScores,
  getPriceRecurrence,
  getPriceRecurrenceInputs,
  noEarlierRowAtOrUnderSql,
  getRecentAtlEvents,
  markPriceHistoryBackfilled,
  incrementPriceHistoryMissCount,
} from './queries';
import { evaluateExplicitAlerts, evaluateAutoAlertCandidates } from '@/lib/sync/alerts';

beforeEach(() => {
  testDb = createTestDb();
});

// ============================================
// Settings
// ============================================

describe('settings', () => {
  it('roundtrips a setting value', () => {
    setSetting('test_key', 'test_value');
    expect(getSetting('test_key')).toBe('test_value');
  });

  it('returns null for missing key', () => {
    expect(getSetting('nonexistent')).toBeNull();
  });

  it('overwrites existing value', () => {
    setSetting('key', 'original');
    setSetting('key', 'updated');
    expect(getSetting('key')).toBe('updated');
  });

  it('getAllSettings returns all entries', () => {
    setSetting('key1', 'value1');
    setSetting('key2', 'value2');
    const all = getAllSettings();
    expect(all).toEqual({ key1: 'value1', key2: 'value2' });
  });

  it('getAllSettings returns empty object when no settings', () => {
    expect(getAllSettings()).toEqual({});
  });
});

// ============================================
// Settings — secret encryption at rest
// ============================================
describe('settings secret encryption (non-bricking)', () => {
  // Read the raw on-disk value, bypassing the decrypt in getSetting.
  function rawStored(key: string): string | undefined {
    return testDb
      .select({ value: schema.settings.value })
      .from(schema.settings)
      .where(eq(schema.settings.key, key))
      .get()?.value;
  }

  afterEach(() => {
    __resetSecretsCryptoStateForTests();
    delete process.env.HOARD_SECRETS_KEY;
    delete process.env.SETTINGS_ENCRYPTION_KEY;
  });

  it('with a key set: secret keys are stored as enc:v1: ciphertext but read back decrypted', () => {
    process.env.HOARD_SECRETS_KEY = 'integration-test-key';
    __resetSecretsCryptoStateForTests();

    setSetting('steam_api_key', 'MY-REAL-STEAM-KEY');

    const stored = rawStored('steam_api_key');
    expect(stored?.startsWith('enc:v1:')).toBe(true); // encrypted at rest
    expect(stored).not.toContain('MY-REAL-STEAM-KEY'); // no plaintext on disk
    expect(getSetting('steam_api_key')).toBe('MY-REAL-STEAM-KEY'); // decrypts on read
    expect(getAllSettings()['steam_api_key']).toBe('MY-REAL-STEAM-KEY');
  });

  it('reads a LEGACY PLAINTEXT secret row verbatim (pre-encryption data)', () => {
    process.env.HOARD_SECRETS_KEY = 'integration-test-key';
    __resetSecretsCryptoStateForTests();

    // Simulate an existing plaintext row written before this feature shipped.
    seedSetting(testDb, 'itad_api_key', 'legacy-plaintext-itad-key');

    expect(rawStored('itad_api_key')).toBe('legacy-plaintext-itad-key');
    expect(getSetting('itad_api_key')).toBe('legacy-plaintext-itad-key');
    expect(getAllSettings()['itad_api_key']).toBe('legacy-plaintext-itad-key');
  });

  it('NON-secret keys are never encrypted (stored verbatim)', () => {
    process.env.HOARD_SECRETS_KEY = 'integration-test-key';
    __resetSecretsCryptoStateForTests();

    setSetting('scoring_weights', '{"priceWeight":0.5}');
    expect(rawStored('scoring_weights')).toBe('{"priceWeight":0.5}');
    expect(getSetting('scoring_weights')).toBe('{"priceWeight":0.5}');
  });

  it('with NO key: secret writes degrade to plaintext (transition-safe, no crash)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    delete process.env.HOARD_SECRETS_KEY;
    delete process.env.SETTINGS_ENCRYPTION_KEY;
    __resetSecretsCryptoStateForTests();

    setSetting('discord_webhook_url', 'https://discord.com/api/webhooks/1/tok');
    expect(rawStored('discord_webhook_url')).toBe('https://discord.com/api/webhooks/1/tok');
    expect(getSetting('discord_webhook_url')).toBe('https://discord.com/api/webhooks/1/tok');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('every SECRET_SETTING_KEYS entry round-trips through encryption', () => {
    process.env.HOARD_SECRETS_KEY = 'integration-test-key';
    __resetSecretsCryptoStateForTests();

    for (const key of SECRET_SETTING_KEYS) {
      const value = `secret-value-for-${key}`;
      setSetting(key, value);
      expect(rawStored(key)?.startsWith('enc:v1:')).toBe(true);
      expect(getSetting(key)).toBe(value);
    }
  });

  it('FAILS CLOSED at the helper: a WRONG-KEY secret reads back as absent (empty), not ciphertext', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Written under one key…
    process.env.HOARD_SECRETS_KEY = 'key-A';
    __resetSecretsCryptoStateForTests();
    setSetting('steam_api_key', 'REAL-STEAM-KEY');
    const ciphertext = rawStored('steam_api_key');
    expect(ciphertext?.startsWith('enc:v1:')).toBe(true);

    // …read under a different key → cannot decrypt → helper returns '' (fail-closed).
    process.env.HOARD_SECRETS_KEY = 'key-B';
    __resetSecretsCryptoStateForTests();
    expect(getSetting('steam_api_key')).toBe('');
    expect(getAllSettings()['steam_api_key']).toBe('');
    // The raw ciphertext is untouched on disk (a supervised re-key can still recover it).
    expect(rawStored('steam_api_key')).toBe(ciphertext);
    err.mockRestore();
  });
});

// ============================================
// Scoring Config
// ============================================

describe('getScoringConfig', () => {
  // The scoring config has a 60s in-memory cache keyed on Date.now().
  // To bust it between tests, we advance Date.now by >60s each time.
  let timeOffset = 0;
  const realDateNow = Date.now;

  beforeEach(() => {
    timeOffset += 61_000; // advance past TTL
    vi.spyOn(Date, 'now').mockImplementation(() => realDateNow() + timeOffset);
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  it('returns defaults when no DB settings exist', () => {
    const config = getScoringConfig();
    expect(config.weights.priceWeight).toBe(0.30);
    expect(config.weights.reviewWeight).toBe(0.25);
    expect(config.thresholds.maxDollarsPerHour.overwhelminglyPositive).toBe(4.00);
  });

  it('returns custom weights from DB', () => {
    seedSetting(testDb, 'scoring_weights', JSON.stringify({ priceWeight: 0.5 }));
    const config = getScoringConfig();
    expect(config.weights.priceWeight).toBe(0.5);
    // Other weights should still be defaults
    expect(config.weights.reviewWeight).toBe(0.25);
  });

  it('merges partial threshold overrides with defaults', () => {
    seedSetting(testDb, 'scoring_thresholds', JSON.stringify({
      maxDollarsPerHour: { overwhelminglyPositive: 6.0 },
    }));
    const config = getScoringConfig();
    expect(config.thresholds.maxDollarsPerHour.overwhelminglyPositive).toBe(6.0);
    expect(config.thresholds.maxDollarsPerHour.veryPositive).toBe(3.00); // default
  });
});

describe('getNotificationPreferences', () => {
  // 60s in-memory cache keyed on Date.now() — advance past TTL between tests.
  let timeOffset = 0;
  const realDateNow = Date.now;

  beforeEach(() => {
    timeOffset += 61_000;
    vi.spyOn(Date, 'now').mockImplementation(() => realDateNow() + timeOffset);
    // The throttle / digest-hour seeds fall back to these env vars — pin them empty
    // for determinism so the built-in defaults apply unless a test seeds a setting.
    vi.stubEnv('ALERT_THROTTLE_HOURS', '');
    vi.stubEnv('ATL_DIGEST_HOUR', '');
  });

  afterAll(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('returns defaults when no settings exist', () => {
    const prefs = getNotificationPreferences();
    expect(prefs.frequency.throttleHours).toBe(24);
    expect(prefs.frequency.digestHour).toBe(12);
    expect(prefs.categories['deal-individual']).toEqual({ inApp: true, discord: true });
    expect(prefs.quietHours.enabled).toBe(false);
  });

  it('reads a custom digest hour from the blob', () => {
    seedSetting(testDb, 'notification_preferences', JSON.stringify({ frequency: { throttleHours: 24, digestHour: 7 } }));
    expect(getNotificationPreferences().frequency.digestHour).toBe(7);
  });

  it('seeds the digest hour from the ATL_DIGEST_HOUR env when the blob omits it', () => {
    vi.stubEnv('ATL_DIGEST_HOUR', '20');
    expect(getNotificationPreferences().frequency.digestHour).toBe(20);
  });

  it('clamps an out-of-range digest hour back to the default', () => {
    seedSetting(testDb, 'notification_preferences', JSON.stringify({ frequency: { throttleHours: 24, digestHour: 99 } }));
    expect(getNotificationPreferences().frequency.digestHour).toBe(12);
  });

  it('seeds throttle from the legacy alert_throttle_hours setting', () => {
    seedSetting(testDb, 'alert_throttle_hours', '48');
    expect(getNotificationPreferences().frequency.throttleHours).toBe(48);
  });

  it('prefers the new blob throttle over the legacy setting', () => {
    seedSetting(testDb, 'alert_throttle_hours', '48');
    seedSetting(testDb, 'notification_preferences', JSON.stringify({ frequency: { throttleHours: 6 } }));
    expect(getNotificationPreferences().frequency.throttleHours).toBe(6);
  });

  it('merges partial category routing over defaults', () => {
    seedSetting(
      testDb,
      'notification_preferences',
      JSON.stringify({ categories: { 'deal-individual': { inApp: false, discord: true } } }),
    );
    const prefs = getNotificationPreferences();
    expect(prefs.categories['deal-individual']).toEqual({ inApp: false, discord: true });
    expect(prefs.categories['milestone']).toEqual({ inApp: true, discord: true }); // untouched → default
  });

  it('reads custom quiet hours', () => {
    seedSetting(
      testDb,
      'notification_preferences',
      JSON.stringify({ quietHours: { enabled: true, start: 23, end: 7 } }),
    );
    expect(getNotificationPreferences().quietHours).toEqual({ enabled: true, start: 23, end: 7 });
  });

  it('falls back to defaults on malformed JSON', () => {
    seedSetting(testDb, 'notification_preferences', '{not valid json');
    const prefs = getNotificationPreferences();
    expect(prefs.frequency.throttleHours).toBe(24);
    expect(prefs.categories['deal-individual']).toEqual({ inApp: true, discord: true });
  });
});

// ============================================
// Game Upserts
// ============================================

describe('upsertGameFromSteam', () => {
  it('creates a new game', () => {
    const id = upsertGameFromSteam({ steamAppId: 440, title: 'Team Fortress 2' });
    expect(id).toBeGreaterThan(0);
  });

  it('updates existing game by steamAppId', () => {
    const id1 = upsertGameFromSteam({ steamAppId: 440, title: 'TF2' });
    const id2 = upsertGameFromSteam({ steamAppId: 440, title: 'Team Fortress 2' });
    expect(id2).toBe(id1);
  });

  it('returns game ID', () => {
    const id = upsertGameFromSteam({ steamAppId: 570, title: 'Dota 2' });
    expect(typeof id).toBe('number');
  });

  it('stores null header image when none is provided (no legacy URL fabrication)', () => {
    const id = upsertGameFromSteam({ steamAppId: 440, title: 'TF2' });
    const game = getEnrichedGameById(id, 'default');
    expect(game?.headerImageUrl).toBeFalsy();
  });

  it('preserves an existing header image URL on conflict-update with no new URL', () => {
    upsertGameFromSteam({
      steamAppId: 440,
      title: 'TF2',
      headerImageUrl: 'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/440/hash/header.jpg?t=1',
    });
    // Library sync would call this again without an image URL
    const id = upsertGameFromSteam({ steamAppId: 440, title: 'TF2' });
    const game = getEnrichedGameById(id, 'default');
    expect(game?.headerImageUrl).toContain('shared.akamai.steamstatic.com');
  });
});

describe('getExistingGamesByAppIds', () => {
  it('returns map of existing games', () => {
    seedGame(testDb, { steamAppId: 100, title: 'Game A' });
    seedGame(testDb, { steamAppId: 200, title: 'Game B' });

    const result = getExistingGamesByAppIds([100, 200, 300]);
    expect(result.size).toBe(2);
    expect(result.get(100)?.title).toBe('Game A');
    expect(result.get(200)?.title).toBe('Game B');
    expect(result.has(300)).toBe(false);
  });

  it('returns empty map for empty input', () => {
    const result = getExistingGamesByAppIds([]);
    expect(result.size).toBe(0);
  });
});

// ============================================
// User Game Operations
// ============================================

describe('upsertUserGame', () => {
  it('creates a user_game record', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    upsertUserGame(gameId, { isOwned: true, playtimeMinutes: 120 }, 'default');

    const enriched = getEnrichedGameById(gameId, 'default');
    expect(enriched?.isOwned).toBe(true);
    expect(enriched?.playtimeMinutes).toBe(120);
  });

  it('updates existing record on conflict', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    upsertUserGame(gameId, { isOwned: true, playtimeMinutes: 100 }, 'default');
    upsertUserGame(gameId, { playtimeMinutes: 200 }, 'default');

    const enriched = getEnrichedGameById(gameId, 'default');
    expect(enriched?.playtimeMinutes).toBe(200);
  });

  it('reconciles a Hoard-only entry by clearing wishlistedLocally on conflict', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    // Hoard-only wishlist entry…
    upsertUserGame(gameId, { isWishlisted: true, wishlistedLocally: true }, 'default');
    // …then it shows up on the Steam wishlist sync (mirrors syncWishlist's reconcile call).
    upsertUserGame(gameId, { isWishlisted: true, wishlistedLocally: false }, 'default');

    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.isWishlisted).toBe(true);
    expect(row?.wishlistedLocally).toBe(false);
  });

  it('captures wishlistedAt set-if-null: keeps the earliest date, never overwrites', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    // First sync records the true Steam wishlist-add date.
    upsertUserGame(gameId, { isWishlisted: true, wishlistedAt: '2023-11-14T22:13:20.000Z' }, 'default');
    // A later sync reports a different date_added — must NOT overwrite the stored value.
    upsertUserGame(gameId, { isWishlisted: true, wishlistedAt: '2025-01-01T00:00:00.000Z' }, 'default');

    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.wishlistedAt).toBe('2023-11-14T22:13:20.000Z');
  });

  it('backfills wishlistedAt when the stored value is null', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    // Pre-existing row with no captured date (e.g. predates the column).
    upsertUserGame(gameId, { isWishlisted: true }, 'default');
    // Next sync supplies the date — fills the null.
    upsertUserGame(gameId, { isWishlisted: true, wishlistedAt: '2023-11-14T22:13:20.000Z' }, 'default');

    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.wishlistedAt).toBe('2023-11-14T22:13:20.000Z');
  });
});

describe('updateUserGame', () => {
  it('patches user game fields', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isOwned: true });

    const result = updateUserGame(gameId, { personalInterest: 5 }, 'default');
    expect(result).toBe(true);
  });

  it('returns false for non-existent game', () => {
    const result = updateUserGame(99999, { personalInterest: 5 }, 'default');
    expect(result).toBe(false);
  });

  it('creates alert when watchlisted', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isOwned: true });

    updateUserGame(gameId, { isWatchlisted: true }, 'default');
    const alert = getPriceAlertForGame(gameId, 'default');
    expect(alert).not.toBeNull();
    expect(alert?.isActive).toBe(true);
  });

  it('deactivates alert when unwatchlisted', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isOwned: true, isWatchlisted: true });
    seedPriceAlert(testDb, gameId);

    updateUserGame(gameId, { isWatchlisted: false }, 'default');
    const alert = getPriceAlertForGame(gameId, 'default');
    expect(alert?.isActive).toBe(false);
  });

  it('upserts alert when priceThreshold changes', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isOwned: true, isWatchlisted: true });

    updateUserGame(gameId, { priceThreshold: 9.99 }, 'default');
    const alert = getPriceAlertForGame(gameId, 'default');
    expect(alert).not.toBeNull();
    expect(alert?.targetPrice).toBe(9.99);
  });

  it('sets wishlistedLocally (Hoard-only wishlist add)', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, {});

    updateUserGame(gameId, { isWishlisted: true, wishlistedLocally: true }, 'default');
    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.isWishlisted).toBe(true);
    expect(row?.wishlistedLocally).toBe(true);
  });

  it('clears wishlistedLocally when unwishlisting', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isWishlisted: true, wishlistedLocally: true });

    updateUserGame(gameId, { isWishlisted: false }, 'default');
    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.isWishlisted).toBe(false);
    expect(row?.wishlistedLocally).toBe(false);
  });

  it('persists pricePaid and stamps pricePaidAt', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isOwned: true, playtimeMinutes: 600 });

    updateUserGame(gameId, { pricePaid: 19.99 }, 'default');
    const game = getEnrichedGameById(gameId, 'default');
    expect(game?.pricePaid).toBe(19.99);
    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.pricePaidAt).not.toBeNull();
  });

  it('clears pricePaid and pricePaidAt when set to null', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isOwned: true });

    updateUserGame(gameId, { pricePaid: 30 }, 'default');
    updateUserGame(gameId, { pricePaid: null }, 'default');
    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.pricePaid).toBeNull();
    expect(row?.pricePaidAt).toBeNull();
  });

  it('clears a pending suggestion when a real price is confirmed', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isOwned: true, pricePaidSuggested: 14.99 });

    updateUserGame(gameId, { pricePaid: 14.99 }, 'default');
    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.pricePaid).toBe(14.99);
    expect(row?.pricePaidSuggested).toBeNull();
  });

  it('stamps pricePaidSuggestionDismissedAt on dismiss without writing a price', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isOwned: true, pricePaidSuggested: 14.99 });

    updateUserGame(gameId, { dismissPriceSuggestion: true }, 'default');
    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.pricePaidSuggestionDismissedAt).not.toBeNull();
    expect(row?.pricePaid).toBeNull();
    expect(row?.pricePaidSuggested).toBe(14.99); // retained, just dismissed
  });

  // --- Extraction-fidelity: setPriceAlertActive / syncAlertForUserGameChange ---
  // These lock in branch/edge behavior of the plan-29 Phase 3 split of updateUserGame
  // (setPriceAlertActive + syncAlertForUserGameChange), exercised through the public
  // updateUserGame entry point since the helpers are intentionally module-private.

  it('cascade: deactivates an existing active alert when unwishlisting', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isWishlisted: true, isWatchlisted: true, wishlistedLocally: true });
    const alertId = seedPriceAlert(testDb, gameId, { isActive: true });

    updateUserGame(gameId, { isWishlisted: false }, 'default');

    const alert = getPriceAlertForGame(gameId, 'default');
    expect(alert?.id).toBe(alertId);
    expect(alert?.isActive).toBe(false);
  });

  it('cascade: unwishlisting with no existing alert is a no-op (does not create one)', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isWishlisted: true });

    expect(() => updateUserGame(gameId, { isWishlisted: false }, 'default')).not.toThrow();
    expect(getPriceAlertForGame(gameId, 'default')).toBeNull();
  });

  it('unwatchlisting with no existing alert is a no-op (does not create one)', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isWatchlisted: true });

    expect(() => updateUserGame(gameId, { isWatchlisted: false }, 'default')).not.toThrow();
    expect(getPriceAlertForGame(gameId, 'default')).toBeNull();
  });

  it('re-watchlisting reactivates the existing (inactive) alert rather than creating a new one', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isWatchlisted: false });
    const alertId = seedPriceAlert(testDb, gameId, { isActive: false, targetPrice: 12.5 });

    updateUserGame(gameId, { isWatchlisted: true }, 'default');

    const alert = getPriceAlertForGame(gameId, 'default');
    expect(alert?.id).toBe(alertId); // same row reactivated, not a new one
    expect(alert?.isActive).toBe(true);
    expect(alert?.targetPrice).toBe(12.5); // untouched by the reactivate path
  });

  it('watchlisting with no existing alert creates one seeded from the current priceThreshold', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isWatchlisted: false, priceThreshold: 24.99 });

    updateUserGame(gameId, { isWatchlisted: true }, 'default');

    const alert = getPriceAlertForGame(gameId, 'default');
    expect(alert).not.toBeNull();
    expect(alert?.isActive).toBe(true);
    expect(alert?.targetPrice).toBe(24.99);
  });

  it('threshold boundary: a priceThreshold of 0 (falsy but defined) still upserts the alert', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isWatchlisted: true });

    updateUserGame(gameId, { priceThreshold: 0 }, 'default');

    const alert = getPriceAlertForGame(gameId, 'default');
    expect(alert).not.toBeNull();
    expect(alert?.targetPrice).toBe(0);
  });

  it('unwishlisting cascades isWatchlisted/wishlistedLocally to false even without an alert row', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isWishlisted: true, isWatchlisted: true, wishlistedLocally: true });

    updateUserGame(gameId, { isWishlisted: false }, 'default');

    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.isWatchlisted).toBe(false);
    expect(row?.wishlistedLocally).toBe(false);
  });
});

// ============================================
// Tags
// ============================================

describe('upsertTags', () => {
  it('creates tags and associations', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isOwned: true });
    upsertTags(gameId, ['Action', 'FPS'], 'genre');

    const game = getEnrichedGameById(gameId, 'default');
    expect(game?.genres).toContain('Action');
    expect(game?.genres).toContain('FPS');
  });
});

// ============================================
// Enriched Game Queries
// ============================================

describe('getEnrichedGames', () => {
  beforeEach(() => {
    // Seed some games with user_games
    const game1 = seedGame(testDb, { steamAppId: 100, title: 'Alpha Game', reviewScore: 90 });
    const game2 = seedGame(testDb, { steamAppId: 200, title: 'Beta Game', reviewScore: 70 });
    const game3 = seedGame(testDb, { steamAppId: 300, title: 'Charlie Game', reviewScore: 85 });

    seedUserGame(testDb, game1, { isOwned: true, playtimeMinutes: 600 });
    seedUserGame(testDb, game2, { isOwned: true, isWishlisted: true, playtimeMinutes: 0 });
    seedUserGame(testDb, game3, { isOwned: false, isWishlisted: true, playtimeMinutes: 30 });
  });

  it('returns all games with no filters', () => {
    const result = getEnrichedGames({}, undefined, undefined, 'default');
    expect(result.games).toHaveLength(3);
    expect(result.total).toBe(3);
  });

  it('filters by search term', () => {
    const result = getEnrichedGames({ search: 'Alpha' }, undefined, undefined, 'default');
    expect(result.games).toHaveLength(1);
    expect(result.games[0].title).toBe('Alpha Game');
  });

  it('filters by owned view', () => {
    const result = getEnrichedGames({ view: 'library' }, undefined, undefined, 'default');
    expect(result.games).toHaveLength(2);
  });

  it('filters by wishlist view', () => {
    const result = getEnrichedGames({ view: 'wishlist' }, undefined, undefined, 'default');
    expect(result.games).toHaveLength(2);
  });

  it('paginates correctly', () => {
    const page1 = getEnrichedGames({}, 1, 2, 'default');
    expect(page1.games).toHaveLength(2);
    expect(page1.total).toBe(3);

    const page2 = getEnrichedGames({}, 2, 2, 'default');
    expect(page2.games).toHaveLength(1);
    expect(page2.total).toBe(3);
  });

  it('sorts by title ascending by default', () => {
    const result = getEnrichedGames({}, undefined, undefined, 'default');
    expect(result.games[0].title).toBe('Alpha Game');
    expect(result.games[2].title).toBe('Charlie Game');
  });

  it('sorts by title descending', () => {
    const result = getEnrichedGames({ sortBy: 'title', sortOrder: 'desc' }, undefined, undefined, 'default');
    expect(result.games[0].title).toBe('Charlie Game');
  });

  it('sorts by review score', () => {
    const result = getEnrichedGames({ sortBy: 'review', sortOrder: 'desc' }, undefined, undefined, 'default');
    expect(result.games[0].reviewScore).toBe(90);
  });
});

describe('getEnrichedGames — Done flag (is_ignored) and hideDone', () => {
  let doneUnplayed: number;
  let doneUnder: number;
  let openUnplayed: number;
  let openUnder: number;

  beforeEach(() => {
    // 30 min against a 10h estimate is under 1 hour and inside the 10% backlog threshold.
    doneUnplayed = seedGame(testDb, { steamAppId: 4100, title: 'Done Unplayed', hltbMain: 10, reviewScore: 80 });
    seedUserGame(testDb, doneUnplayed, { isOwned: true, isIgnored: true, playtimeMinutes: 0 });
    doneUnder = seedGame(testDb, { steamAppId: 4101, title: 'Done Under', hltbMain: 10, reviewScore: 80 });
    seedUserGame(testDb, doneUnder, { isOwned: true, isIgnored: true, playtimeMinutes: 30 });
    openUnplayed = seedGame(testDb, { steamAppId: 4102, title: 'Open Unplayed', hltbMain: 10, reviewScore: 80 });
    seedUserGame(testDb, openUnplayed, { isOwned: true, playtimeMinutes: 0 });
    openUnder = seedGame(testDb, { steamAppId: 4103, title: 'Open Under', hltbMain: 10, reviewScore: 80 });
    seedUserGame(testDb, openUnder, { isOwned: true, playtimeMinutes: 30 });
  });

  const idsFor = (filters: Parameters<typeof getEnrichedGames>[0]): number[] =>
    getEnrichedGames(filters, 1, 100, 'default').games.map((g) => g.id).sort((x, y) => x - y);

  it.each(['unplayed', 'underplayed', 'backlog'] as const)(
    'leaves Done games out under playtimeStatus=%s with hideDone',
    (playtimeStatus) => {
      const expected = {
        unplayed: [openUnplayed],
        underplayed: [openUnder],
        backlog: [openUnplayed, openUnder],
      }[playtimeStatus];
      const filters = { view: 'library' as const, playtimeStatus, hideDone: true };
      expect(idsFor(filters)).toEqual(expected);
      expect(countGames(filters, 'default')).toBe(expected.length);
    },
  );

  it('keeps Done games in the library view without hideDone', () => {
    expect(idsFor({ view: 'library' })).toEqual([doneUnplayed, doneUnder, openUnplayed, openUnder]);
  });

  it('without hideDone, a non-backlog playtime filter still lists Done games (library behaviour unchanged)', () => {
    expect(idsFor({ view: 'library', playtimeStatus: 'unplayed' })).toEqual([doneUnplayed, openUnplayed]);
  });
});

describe('getEnrichedGames — requireCompleteData (deal-ready gate)', () => {
  // The wishlist's default gate: a game is "deal-ready" when it has a price to
  // judge and a review to anchor quality. HLTB is optional — a priced, reviewed
  // deal must not be hidden just because HLTB has no match (it surfaces with a
  // low-confidence badge instead, driven by dataCompleteness).
  it('shows a priced + reviewed game that is missing HLTB, flagged not-full', () => {
    const id = seedGame(testDb, { steamAppId: 900, title: 'No HLTB Deal', reviewScore: 92, hltbMain: null });
    seedUserGame(testDb, id, { isWishlisted: true });
    seedPriceSnapshot(testDb, id, { priceCurrent: 9.99, discountPercent: 60 });

    const result = getEnrichedGames({ view: 'wishlist', requireCompleteData: true }, undefined, undefined, 'default');
    expect(result.games.map((g) => g.title)).toContain('No HLTB Deal');
    const game = result.games.find((g) => g.title === 'No HLTB Deal');
    expect(game?.dataCompleteness).not.toBe('full'); // drives the low-confidence badge
  });

  it('hides a wishlisted game with no price snapshot under the gate', () => {
    const id = seedGame(testDb, { steamAppId: 901, title: 'No Price', reviewScore: 88, hltbMain: 12 });
    seedUserGame(testDb, id, { isWishlisted: true });

    const result = getEnrichedGames({ view: 'wishlist', requireCompleteData: true }, undefined, undefined, 'default');
    expect(result.games.map((g) => g.title)).not.toContain('No Price');
  });

  it('hides a priced game with no review under the gate', () => {
    const id = seedGame(testDb, { steamAppId: 902, title: 'No Review', reviewScore: null, hltbMain: 12 });
    seedUserGame(testDb, id, { isWishlisted: true });
    seedPriceSnapshot(testDb, id, { priceCurrent: 19.99 });

    const result = getEnrichedGames({ view: 'wishlist', requireCompleteData: true }, undefined, undefined, 'default');
    expect(result.games.map((g) => g.title)).not.toContain('No Review');
  });
});

describe('recomputeLatestSnapshotDealScore (deal-score sort key ↔ live badge)', () => {
  it('refreshes a stale stored score to match the live badge when story time is entered after the snapshot', () => {
    const id = seedGame(testDb, { steamAppId: 910, title: 'Late story time', reviewScore: 95, hltbMain: null });
    seedUserGame(testDb, id, { isWishlisted: true, personalInterest: 3 });
    // Snapshot written before the story time existed — store a deliberately stale, value-neutral score.
    seedPriceSnapshot(testDb, id, {
      priceCurrent: 6.49, priceRegular: 9.99, historicalLowPrice: 6.49, isHistoricalLow: true, dealScore: 50,
    });

    // Entered later; the wired update path recomputes the latest snapshot's stored score.
    updateManualHltbData(id, { hltbMain: 2.44 });

    const live = getEnrichedGames({ view: 'wishlist' }, undefined, undefined, 'default').games.find((g) => g.id === id);
    const stored = getLatestPriceSnapshots([id]).get(id);
    expect(stored?.dealScore).toBe(live?.dealScore); // sort key now equals the badge
    expect(stored?.dealScore).not.toBe(50); // no longer the stale value
  });

  it('recomputeAllLatestDealScores returns the count of games whose stored score changed', () => {
    const stale = seedGame(testDb, { steamAppId: 911, title: 'Stale', reviewScore: 90, hltbMain: 5 });
    seedUserGame(testDb, stale, { isWishlisted: true });
    seedPriceSnapshot(testDb, stale, {
      priceCurrent: 5, priceRegular: 10, historicalLowPrice: 5, isHistoricalLow: true, dealScore: 1,
    });

    const fresh = seedGame(testDb, { steamAppId: 912, title: 'Fresh', reviewScore: 90, hltbMain: 5 });
    seedUserGame(testDb, fresh, { isWishlisted: true });
    seedPriceSnapshot(testDb, fresh, {
      priceCurrent: 5, priceRegular: 10, historicalLowPrice: 5, isHistoricalLow: true, dealScore: 1,
    });
    recomputeLatestSnapshotDealScore(fresh); // already fresh going in

    expect(recomputeAllLatestDealScores()).toBe(1); // only the stale game changes
  });
});

describe('playtime-source toggle ($/hour basis ↔ stored deal score)', () => {
  // Price $20; HLTB 10h → $2.00/h; Steam median 40h → $0.50/h. The two bases give
  // clearly different $/hour so we can prove the toggle calculates against the
  // right value each way.
  function seedToggleGame() {
    const id = seedGame(testDb, {
      steamAppId: 920,
      title: 'Toggle Me',
      reviewScore: 90,
      hltbMain: 10,
      steamPlaytimeMedian: 40,
      steamPlaytimeSampleSize: 150,
    });
    seedUserGame(testDb, id, { isWishlisted: true, personalInterest: 3 });
    seedPriceSnapshot(testDb, id, {
      priceCurrent: 20, priceRegular: 40, historicalLowPrice: 20, isHistoricalLow: true, dealScore: 0,
    });
    return id;
  }

  it('defaults to the HLTB basis for $/hour', () => {
    const id = seedToggleGame();
    const game = getEnrichedGameById(id, 'default');
    expect(game?.playtimeSource).toBe('hltb');
    expect(game?.dollarsPerHour).toBeCloseTo(2.0, 5); // 20 / 10h
  });

  it('switches $/hour to the Steam-review median when toggled to steam_reviews', () => {
    const id = seedToggleGame();
    setPlaytimeSource(id, 'steam_reviews', 'default');
    const game = getEnrichedGameById(id, 'default');
    expect(game?.playtimeSource).toBe('steam_reviews');
    expect(game?.dollarsPerHour).toBeCloseTo(0.5, 5); // 20 / 40h
  });

  it('reverts $/hour to HLTB when toggled back, and the stored deal score round-trips', () => {
    const id = seedToggleGame();

    // Live HLTB-basis score (the seeded stored dealScore is a deliberately stale 0).
    const hltbScore = getEnrichedGameById(id, 'default')?.dealScore;

    setPlaytimeSource(id, 'steam_reviews', 'default');
    const steamGame = getEnrichedGameById(id, 'default');
    const steamStored = getLatestPriceSnapshots([id]).get(id)?.dealScore;
    expect(steamGame?.dollarsPerHour).toBeCloseTo(0.5, 5);
    // The basis change shifts the value component → a different score, and the
    // stored sort key tracks the live badge after the toggle.
    expect(steamStored).toBe(steamGame?.dealScore);
    expect(steamGame?.dealScore).not.toBe(hltbScore);

    setPlaytimeSource(id, 'hltb', 'default');
    const backGame = getEnrichedGameById(id, 'default');
    const backStored = getLatestPriceSnapshots([id]).get(id)?.dealScore;
    expect(backGame?.playtimeSource).toBe('hltb');
    expect(backGame?.dollarsPerHour).toBeCloseTo(2.0, 5);
    expect(backGame?.dealScore).toBe(hltbScore); // live score round-tripped to the original
    expect(backStored).toBe(backGame?.dealScore); // stored sort key tracks the badge
  });

  it('falls back to the Steam median for $/hour when HLTB is missing (gap-fill, default source)', () => {
    const id = seedGame(testDb, {
      steamAppId: 921, title: 'No HLTB', reviewScore: 90,
      hltbMain: null, steamPlaytimeMedian: 25, steamPlaytimeSampleSize: 80,
    });
    seedUserGame(testDb, id, { isWishlisted: true });
    seedPriceSnapshot(testDb, id, { priceCurrent: 20, priceRegular: 40, historicalLowPrice: 20, isHistoricalLow: true });

    const game = getEnrichedGameById(id, 'default');
    expect(game?.playtimeSource).toBe('hltb'); // preference untouched...
    expect(game?.dollarsPerHour).toBeCloseTo(0.8, 5); // ...but $/hour falls back to 20 / 25h
  });

  it('does NOT borrow the review median for an unreleased game (no HLTB, isReleased=false)', () => {
    const id = seedGame(testDb, {
      steamAppId: 923, title: 'Not Out Yet', reviewScore: 90,
      hltbMain: null, steamPlaytimeMedian: 25, steamPlaytimeSampleSize: 80, isReleased: false,
    });
    seedUserGame(testDb, id, { isWishlisted: true });
    seedPriceSnapshot(testDb, id, { priceCurrent: 20, priceRegular: 40, historicalLowPrice: 20, isHistoricalLow: true });

    // Fallback suppressed for an unreleased game → no usable hours → no $/hour figure.
    expect(getEnrichedGameById(id, 'default')?.dollarsPerHour).toBeUndefined();
  });

  it('updateGameSteamPlaytime recompute lifts the stored score for a steam_reviews game once a median lands', () => {
    const id = seedGame(testDb, {
      steamAppId: 922, title: 'Median Later', reviewScore: 90,
      hltbMain: 10, steamPlaytimeMedian: null,
    });
    seedUserGame(testDb, id, { isWishlisted: true, playtimeSource: 'steam_reviews' });
    seedPriceSnapshot(testDb, id, { priceCurrent: 20, priceRegular: 40, historicalLowPrice: 20, isHistoricalLow: true, dealScore: 0 });

    // Source is steam_reviews but no median yet → falls back to HLTB (10h → $2/h).
    const before = getEnrichedGameById(id, 'default');
    expect(before?.dollarsPerHour).toBeCloseTo(2.0, 5);

    // Median lands; the writer recomputes the stored score against the new basis.
    updateGameSteamPlaytime(id, { medianHours: 40, sampleSize: 150 });
    const after = getEnrichedGameById(id, 'default');
    const stored = getLatestPriceSnapshots([id]).get(id)?.dealScore;
    expect(after?.dollarsPerHour).toBeCloseTo(0.5, 5); // now 20 / 40h
    expect(stored).toBe(after?.dealScore);
  });
});

describe('value received (owned games)', () => {
  it('populates the time-lens tier for an owned game with no recorded price', () => {
    const gameId = seedGame(testDb, { steamAppId: 700, title: 'Hades', reviewScore: 96, hltbMain: 22 });
    seedUserGame(testDb, gameId, { isOwned: true, playtimeMinutes: 2640 }); // 44h / 22h = 2.0

    const game = getEnrichedGameById(gameId, 'default');
    expect(game?.valueReceivedTier).toBe('exceeded');
    expect(game?.valueReceivedLens).toBe('time');
    expect(game?.completionRatio).toBe(2);
    expect(game?.realizedDollarsPerHour).toBeUndefined();
  });

  it('switches to the money lens once a price is recorded', () => {
    const gameId = seedGame(testDb, { steamAppId: 701, title: 'Celeste', reviewScore: 96, hltbMain: 8 });
    seedUserGame(testDb, gameId, { isOwned: true, playtimeMinutes: 2460, pricePaid: 24.99 }); // 41h

    const game = getEnrichedGameById(gameId, 'default');
    expect(game?.valueReceivedLens).toBe('money');
    expect(game?.pricePaid).toBe(24.99);
    expect(game?.realizedDollarsPerHour).toBe(0.61);
    expect(game?.valueReceivedTier).toBe('exceeded');
    expect(game?.receivedExpectedValue).toBe(true);
  });

  it('does not compute value received for non-owned (wishlist) games', () => {
    const gameId = seedGame(testDb, { steamAppId: 702, title: 'Hollow Knight', reviewScore: 95, hltbMain: 27 });
    seedUserGame(testDb, gameId, { isOwned: false, isWishlisted: true, playtimeMinutes: 0 });

    const game = getEnrichedGameById(gameId, 'default');
    expect(game?.valueReceivedTier).toBeUndefined();
    expect(game?.valueReceivedLens).toBeUndefined();
  });

  it('surfaces value received through the list query as well', () => {
    const gameId = seedGame(testDb, { steamAppId: 703, title: 'Stardew Valley', reviewScore: 98, hltbMain: 52 });
    seedUserGame(testDb, gameId, { isOwned: true, playtimeMinutes: 312 }); // 5.2h / 52h = 0.1 → unrealized

    const result = getEnrichedGames({ view: 'library' }, undefined, undefined, 'default');
    const sv = result.games.find((g) => g.title === 'Stardew Valley');
    expect(sv?.valueReceivedTier).toBe('unrealized');
    expect(sv?.valueReceivedLens).toBe('time');
  });

  it('reports the "none" lens for a played game with no HLTB and no price (no honest baseline)', () => {
    const gameId = seedGame(testDb, { steamAppId: 704, title: 'Age of Empires II', reviewScore: 95, hltbMain: null });
    seedUserGame(testDb, gameId, { isOwned: true, playtimeMinutes: 6000 }); // 100h, no duration, no price

    const game = getEnrichedGameById(gameId, 'default');
    expect(game?.valueReceivedLens).toBe('none');
    // Tier carries an inert placeholder; the UI keys off the 'none' lens, not the tier.
    expect(game?.realizedDollarsPerHour).toBeUndefined();
  });

  // Regression: an owned+played+unreleased game with no HLTB estimate must
  // never be graded on a Steam-review-median "playtime" — that data is noise for a
  // game that isn't out (see engine.ts's resolveEffectivePlaytime doc on
  // `isReleased`). This has to hold at every surface the Dashboard reads:
  //  - the grid's SQL tier filter (effectiveHoursExpr in queries.ts), which already
  //    gates on isReleased and excludes this game from every tier;
  //  - the per-card badge (valueReceivedTier/Lens, computed in JS), which — before
  //    this fix — never passed isReleased into getEffectivePlaytimeHours, so it
  //    silently graded the game "Value Exceeded" off the borrowed median while the
  //    grid filter excluded the very same game. The card and filter must agree;
  //  - the Dashboard donut (getValueReceivedOverview), the same JS path as the badge;
  //  - and Deal Outcomes (getDealOutcomeInputs + computeDealOutcome), which must
  //    report an honest 'unknown' verdict rather than predicting $/hr or hit/miss
  //    from the suppressed Steam median.
  //
  // Hand-worked expectation, independent of any implementation: Nebula Frontier is
  // unreleased, has no HLTB main-story estimate, but does have a Steam
  // playtime-median of 10h and 11h (660min) of recorded playtime. Per the documented
  // release-gating contract, a not-yet-released game gets NO honest playtime
  // baseline — hltbMain is null AND the median fallback is suppressed — so
  // calculateValueReceived's own "no baseline" branch applies: lens 'none', not a
  // real tier, regardless of the 11h/10h ratio a naive read would compute.
  //
  // A second unreleased/no-HLTB/median game, Nebula Frontier Early Bundle, adds a
  // recorded price ($22) purely to exercise Deal Outcomes (which only grades
  // priced purchases) — hand-worked: at $22 paid, 11h played, that's a real
  // realized $/hr of $2.00 regardless of this fix (money lens never needs an hours
  // estimate). The PREDICTED side is what the fix changes: with no honest basis,
  // predictedDollarsPerHour must be null and the verdict must be 'unknown' — never
  // a $22/10h = $2.20/hr "hit" borrowed from the same suppressed Steam median.
  it('grid, per-card badge, donut, and Deal Outcomes agree on an unreleased owned game with no HLTB (AY11 regression)', () => {
    const gameId = seedGame(testDb, {
      steamAppId: 950,
      title: 'Nebula Frontier',
      reviewScore: 85,
      hltbMain: null,
      steamPlaytimeMedian: 10,
      isReleased: false,
    });
    seedUserGame(testDb, gameId, { isOwned: true, playtimeMinutes: 660, playtimeSource: 'hltb' });

    // Grid: filtering the library to the 'exceeded' tier must exclude this game — it
    // has no honest baseline to grade against, unreleased or not.
    const exceededFiltered = getEnrichedGames(
      { view: 'library', valueReceivedTier: 'exceeded' }, 1, 50, 'default',
    );
    expect(exceededFiltered.games.map((g) => g.title)).not.toContain('Nebula Frontier');

    // Per-card badge: the SAME game, unfiltered, must not claim the 'exceeded' tier
    // the grid filter just denied it — and must report lens 'none', matching the
    // hand-worked "no baseline" expectation above.
    const unfiltered = getEnrichedGames({ view: 'library' }, 1, 50, 'default');
    const badge = unfiltered.games.find((g) => g.title === 'Nebula Frontier');
    expect(badge).toBeDefined();
    expect(badge!.valueReceivedTier).not.toBe('exceeded');
    expect(badge!.valueReceivedLens).toBe('none');

    // The Dashboard donut is another consumer of this same basis — it must bucket
    // the game under 'none' too, not silently count it toward 'exceeded' while the
    // grid disagrees.
    const overview = getValueReceivedOverview('default');
    const counts = Object.fromEntries(overview.distribution.map((d) => [d.bucket, d.count]));
    expect(counts.exceeded ?? 0).toBe(0);
    expect(counts.none ?? 0).toBe(1);

    // Third surface: Deal Outcomes. Needs a priced purchase to be included at all
    // (getDealOutcomeInputs only selects owned+priced rows), so a second,
    // otherwise-identical game carries a recorded price.
    const bundleId = seedGame(testDb, {
      steamAppId: 951,
      title: 'Nebula Frontier Early Bundle',
      reviewScore: 85,
      hltbMain: null,
      steamPlaytimeMedian: 10,
      isReleased: false,
    });
    seedUserGame(testDb, bundleId, {
      isOwned: true,
      playtimeMinutes: 660,
      playtimeSource: 'hltb',
      pricePaid: 22,
      pricePaidAt: '2024-01-01',
    });

    const inputs = getDealOutcomeInputs('default');
    const bundleInput = inputs.find((i) => i.title === 'Nebula Frontier Early Bundle');
    expect(bundleInput).toBeDefined();
    const outcome = computeDealOutcome(bundleInput!);
    // Realized $/hr is real (money lens needs no hours estimate) — the bug is
    // specifically about the PREDICTED side and the verdict it drives.
    expect(outcome.realizedDollarsPerHour).toBe(2);
    expect(outcome.predictedDollarsPerHour).toBeNull();
    expect(outcome.verdict).toBe('unknown');
  });
});

describe('capturePricePaidSuggestions (price-paid suggestion capture)', () => {
  it('writes a suggestion from the latest snapshot for a newly-owned game with no recorded price', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isOwned: true });
    seedPriceSnapshot(testDb, gameId, { priceCurrent: 8.99, snapshotDate: '2026-05-01' });

    const captured = capturePricePaidSuggestions([gameId], 'default');
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ gameId, title: 'TF2', suggested: 8.99, asOf: '2026-05-01' });
    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.pricePaidSuggested).toBe(8.99);
  });

  it('when observed_at ties, picks the cheaper price on the newest date', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isOwned: true });
    // The cheaper row is seeded first, so the id DESC fallback alone would pick
    // the dearer one: only the price_current ASC tiebreak picks 9.5.
    const observedAt = '2026-05-02T10:00:00.000Z';
    seedPriceSnapshot(testDb, gameId, { store: 'gog', priceCurrent: 9.5, snapshotDate: '2026-05-02', observedAt });
    seedPriceSnapshot(testDb, gameId, { store: 'steam', priceCurrent: 12.0, snapshotDate: '2026-05-02', observedAt });
    // An older, cheaper snapshot must be ignored — only the latest date counts.
    seedPriceSnapshot(testDb, gameId, { store: 'humble', priceCurrent: 4.0, snapshotDate: '2026-04-01' });

    const captured = capturePricePaidSuggestions([gameId], 'default');
    expect(captured[0].suggested).toBe(9.5);
  });

  it('makes no suggestion when the game has no price snapshot (honest boundary)', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isOwned: true });

    const captured = capturePricePaidSuggestions([gameId], 'default');
    expect(captured).toHaveLength(0);
    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.pricePaidSuggested).toBeNull();
  });

  it('makes no suggestion for a free/$0 snapshot', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isOwned: true });
    seedPriceSnapshot(testDb, gameId, { priceCurrent: 0, priceRegular: 0, discountPercent: 0 });

    const captured = capturePricePaidSuggestions([gameId], 'default');
    expect(captured).toHaveLength(0);
    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.pricePaidSuggested).toBeNull();
  });

  it('never clobbers a price the user already recorded', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isOwned: true, pricePaid: 59.99 });
    seedPriceSnapshot(testDb, gameId, { priceCurrent: 8.99 });

    const captured = capturePricePaidSuggestions([gameId], 'default');
    expect(captured).toHaveLength(0);
    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.pricePaid).toBe(59.99);
    expect(row?.pricePaidSuggested).toBeNull();
  });

  it('clears a stale dismissal when a fresh suggestion is captured', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, {
      isOwned: true,
      pricePaidSuggestionDismissedAt: '2026-01-01T00:00:00.000Z',
    });
    seedPriceSnapshot(testDb, gameId, { priceCurrent: 8.99 });

    capturePricePaidSuggestions([gameId], 'default');
    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.pricePaidSuggested).toBe(8.99);
    expect(row?.pricePaidSuggestionDismissedAt).toBeNull();
  });
});

describe('getPendingPricePaidSuggestions (bulk-confirm backlog listing)', () => {
  it('returns exactly the games with a suggestion and no confirmed pricePaid', () => {
    const pending = seedGame(testDb, { steamAppId: 1, title: 'Pending Game' });
    seedUserGame(testDb, pending, { isOwned: true, pricePaidSuggested: 8.99 });

    const confirmed = seedGame(testDb, { steamAppId: 2, title: 'Confirmed Game' });
    seedUserGame(testDb, confirmed, { isOwned: true, pricePaid: 19.99, pricePaidSuggested: null });

    const untouched = seedGame(testDb, { steamAppId: 3, title: 'No Suggestion Game' });
    seedUserGame(testDb, untouched, { isOwned: true });

    const result = getPendingPricePaidSuggestions('default');
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ gameId: pending, title: 'Pending Game', pricePaidSuggested: 8.99 });
  });

  it('excludes a game whose suggestion was dismissed', () => {
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Dismissed Game' });
    seedUserGame(testDb, gameId, {
      isOwned: true,
      pricePaidSuggested: 8.99,
      pricePaidSuggestionDismissedAt: '2026-05-01T00:00:00.000Z',
    });

    expect(getPendingPricePaidSuggestions('default')).toHaveLength(0);
  });

  it('is scoped to the requesting user', () => {
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Other User Game' });
    seedUserGame(testDb, gameId, { userId: 'someone-else', isOwned: true, pricePaidSuggested: 8.99 });

    expect(getPendingPricePaidSuggestions('default')).toHaveLength(0);
  });

  it('excludes a game that is no longer owned (refund / Family Sharing change)', () => {
    // Suggestion was captured while owned; ownership was later revoked by a sync.
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Refunded Game' });
    seedUserGame(testDb, gameId, { isOwned: false, pricePaidSuggested: 8.99 });

    expect(getPendingPricePaidSuggestions('default')).toHaveLength(0);
  });
});

describe('price-paid suggestions feature toggle (price_paid_suggestions_enabled)', () => {
  it('arePricePaidSuggestionsEnabled defaults to true when the setting is unset', () => {
    expect(arePricePaidSuggestionsEnabled()).toBe(true);
  });

  it('arePricePaidSuggestionsEnabled is false only for an explicit "false"', () => {
    setSetting('price_paid_suggestions_enabled', 'false');
    expect(arePricePaidSuggestionsEnabled()).toBe(false);
    setSetting('price_paid_suggestions_enabled', 'true');
    expect(arePricePaidSuggestionsEnabled()).toBe(true);
  });

  it('getPendingPricePaidSuggestionsIfEnabled suppresses the backlog when the setting is OFF, even with pending rows', () => {
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Pending Game' });
    seedUserGame(testDb, gameId, { isOwned: true, pricePaidSuggested: 8.99 });
    // Sanity: the row IS pending (so this proves the gate, not an empty DB).
    expect(getPendingPricePaidSuggestions('default')).toHaveLength(1);

    setSetting('price_paid_suggestions_enabled', 'false');
    // Banner + page both read this — OFF ⇒ nothing surfaced.
    expect(getPendingPricePaidSuggestionsIfEnabled('default')).toEqual([]);
  });

  it('getPendingPricePaidSuggestionsIfEnabled returns the backlog when the setting is ON (and when unset)', () => {
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Pending Game' });
    seedUserGame(testDb, gameId, { isOwned: true, pricePaidSuggested: 8.99 });

    // Unset (default ON).
    expect(getPendingPricePaidSuggestionsIfEnabled('default')).toHaveLength(1);

    // Explicitly ON.
    setSetting('price_paid_suggestions_enabled', 'true');
    const shown = getPendingPricePaidSuggestionsIfEnabled('default');
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ gameId, title: 'Pending Game', pricePaidSuggested: 8.99 });
  });

  it('does not delete the underlying rows when disabled — they reappear if re-enabled', () => {
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Pending Game' });
    seedUserGame(testDb, gameId, { isOwned: true, pricePaidSuggested: 8.99 });

    setSetting('price_paid_suggestions_enabled', 'false');
    expect(getPendingPricePaidSuggestionsIfEnabled('default')).toEqual([]);
    // Row is untouched in the DB.
    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.pricePaidSuggested).toBe(8.99);

    setSetting('price_paid_suggestions_enabled', 'true');
    expect(getPendingPricePaidSuggestionsIfEnabled('default')).toHaveLength(1);
  });
});

describe('bulkConfirmPricePaidSuggestions (bulk accept/adjust)', () => {
  it('confirm: writes the stored suggestion into pricePaid when no value is supplied', () => {
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Game A' });
    seedUserGame(testDb, gameId, { isOwned: true, pricePaidSuggested: 12.5 });

    const result = bulkConfirmPricePaidSuggestions([{ gameId }], 'default');
    expect(result.applied).toEqual([gameId]);
    expect(result.skipped).toEqual([]);

    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.pricePaid).toBe(12.5);
    expect(row?.pricePaidSuggested).toBeNull();
    expect(row?.pricePaidAt).not.toBeNull();
  });

  it('adjust: writes the caller-supplied value instead of the stored suggestion', () => {
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Game A' });
    seedUserGame(testDb, gameId, { isOwned: true, pricePaidSuggested: 12.5 });

    const result = bulkConfirmPricePaidSuggestions([{ gameId, value: 4.99 }], 'default');
    expect(result.applied).toEqual([gameId]);

    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.pricePaid).toBe(4.99);
    expect(row?.pricePaidSuggested).toBeNull();
  });

  it('accept-all/accept-selected: applies only to the entries passed in, leaving other pending games untouched', () => {
    const gameA = seedGame(testDb, { steamAppId: 1, title: 'Game A' });
    seedUserGame(testDb, gameA, { isOwned: true, pricePaidSuggested: 10 });
    const gameB = seedGame(testDb, { steamAppId: 2, title: 'Game B' });
    seedUserGame(testDb, gameB, { isOwned: true, pricePaidSuggested: 20 });

    const result = bulkConfirmPricePaidSuggestions([{ gameId: gameA }], 'default');
    expect(result.applied).toEqual([gameA]);

    const rowA = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameA)).get();
    const rowB = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameB)).get();
    expect(rowA?.pricePaid).toBe(10);
    expect(rowB?.pricePaid).toBeNull();
    expect(rowB?.pricePaidSuggested).toBe(20);
  });

  it('idempotency: confirming an already-confirmed game is skipped, not double-applied', () => {
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Game A' });
    seedUserGame(testDb, gameId, { isOwned: true, pricePaidSuggested: 12.5 });

    const first = bulkConfirmPricePaidSuggestions([{ gameId }], 'default');
    expect(first.applied).toEqual([gameId]);

    // Re-run the exact same request (double-click / retry).
    const second = bulkConfirmPricePaidSuggestions([{ gameId }], 'default');
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual([gameId]);

    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.pricePaid).toBe(12.5); // unchanged
  });

  it('never clobbers a manually-set pricePaid', () => {
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Game A' });
    // A manual price was entered through some other path; no suggestion was ever
    // captured for it (capturePricePaidSuggestions itself guards this), but a
    // stale/racy bulk request naming it should still refuse to overwrite it.
    seedUserGame(testDb, gameId, { isOwned: true, pricePaid: 59.99, pricePaidSuggested: null });

    const result = bulkConfirmPricePaidSuggestions([{ gameId, value: 4.99 }], 'default');
    expect(result.applied).toEqual([]);
    expect(result.skipped).toEqual([gameId]);

    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.pricePaid).toBe(59.99);
  });

  it('skips a dismissed suggestion rather than resurrecting it', () => {
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Game A' });
    seedUserGame(testDb, gameId, {
      isOwned: true,
      pricePaidSuggested: 12.5,
      pricePaidSuggestionDismissedAt: '2026-05-01T00:00:00.000Z',
    });

    const result = bulkConfirmPricePaidSuggestions([{ gameId }], 'default');
    expect(result.applied).toEqual([]);
    expect(result.skipped).toEqual([gameId]);
  });

  it('skips an unknown gameId', () => {
    const result = bulkConfirmPricePaidSuggestions([{ gameId: 999999 }], 'default');
    expect(result.applied).toEqual([]);
    expect(result.skipped).toEqual([999999]);
  });

  it('skips a game that is no longer owned — never records a price for a non-library game', () => {
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Refunded Game' });
    // Pending suggestion, but ownership was revoked (refund / Family Sharing change).
    seedUserGame(testDb, gameId, { isOwned: false, pricePaidSuggested: 12.5 });

    const result = bulkConfirmPricePaidSuggestions([{ gameId }], 'default');
    expect(result.applied).toEqual([]);
    expect(result.skipped).toEqual([gameId]);

    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, gameId)).get();
    expect(row?.pricePaid).toBeNull(); // changes:0 — nothing written
    expect(row?.pricePaidSuggested).toBe(12.5);
  });

  it('is scoped to the requesting user — cannot confirm another user\'s pending suggestion', () => {
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Game A' });
    seedUserGame(testDb, gameId, { userId: 'someone-else', isOwned: true, pricePaidSuggested: 12.5 });

    const result = bulkConfirmPricePaidSuggestions([{ gameId }], 'default');
    expect(result.applied).toEqual([]);
    expect(result.skipped).toEqual([gameId]);
  });
});

describe('getEnrichedGame — hasPricePaidSuggestion flag', () => {
  it('is true for an owned game with an un-dismissed suggestion and no recorded price', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isOwned: true, pricePaidSuggested: 8.99 });

    const game = getEnrichedGameById(gameId, 'default');
    expect(game?.hasPricePaidSuggestion).toBe(true);
    expect(game?.pricePaidSuggested).toBe(8.99);
  });

  it('is false once a real price is recorded', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isOwned: true, pricePaid: 8.99, pricePaidSuggested: 8.99 });

    const game = getEnrichedGameById(gameId, 'default');
    expect(game?.hasPricePaidSuggestion).toBe(false);
  });

  it('is false once the suggestion is dismissed', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, {
      isOwned: true,
      pricePaidSuggested: 8.99,
      pricePaidSuggestionDismissedAt: '2026-05-01T00:00:00.000Z',
    });

    const game = getEnrichedGameById(gameId, 'default');
    expect(game?.hasPricePaidSuggestion).toBe(false);
  });

  it('surfaces the flag through the list query too', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isOwned: true, pricePaidSuggested: 8.99 });

    const result = getEnrichedGames({ view: 'library' }, undefined, undefined, 'default');
    const g = result.games.find((x) => x.id === gameId);
    expect(g?.hasPricePaidSuggestion).toBe(true);
  });
});

describe('getEnrichedGames — "Most Value Waiting" sort (valueWaiting)', () => {
  it('ranks highly-rated, lots-unplayed games above played-through and unsized ones', () => {
    // All owned, default interest (3); review held constant so remaining unplayed
    // content drives the order: remaining = (1 − min(1, played/hltb)) × hltb.
    const gem = seedGame(testDb, { steamAppId: 800, title: 'Unplayed Gem', reviewScore: 95, hltbMain: 40 });
    seedUserGame(testDb, gem, { isOwned: true, playtimeMinutes: 0 }); // 40h remaining → highest

    const half = seedGame(testDb, { steamAppId: 801, title: 'Half Played', reviewScore: 95, hltbMain: 40 });
    seedUserGame(testDb, half, { isOwned: true, playtimeMinutes: 1200 }); // 20h played → 20h remaining

    const done = seedGame(testDb, { steamAppId: 802, title: 'Finished', reviewScore: 95, hltbMain: 40 });
    seedUserGame(testDb, done, { isOwned: true, playtimeMinutes: 2400 }); // fully played → 0 remaining

    // No HLTB sizing → 0 remaining (we don't claim unplayed value we can't measure) → sorts last.
    const unsized = seedGame(testDb, { steamAppId: 803, title: 'No Duration', reviewScore: 95 });
    seedUserGame(testDb, unsized, { isOwned: true, playtimeMinutes: 0 });

    const result = getEnrichedGames(
      { view: 'library', sortBy: 'valueWaiting', sortOrder: 'desc' },
      undefined,
      undefined,
      'default'
    );
    const order = result.games.map((g) => g.title);

    expect(order[0]).toBe('Unplayed Gem');
    expect(order[1]).toBe('Half Played');
    // Both zero-remaining games (played-through and unsized) rank below the rest.
    expect(order.indexOf('Unplayed Gem')).toBeLessThan(order.indexOf('Finished'));
    expect(order.indexOf('Unplayed Gem')).toBeLessThan(order.indexOf('No Duration'));
    expect(order.indexOf('Half Played')).toBeLessThan(order.indexOf('Finished'));
  });

  it('weights review quality and personal interest, not just remaining hours', () => {
    // Identical remaining content (both unplayed, same HLTB); review × interest breaks the tie.
    const strong = seedGame(testDb, { steamAppId: 810, title: 'Strong Signal', reviewScore: 95, hltbMain: 20 });
    seedUserGame(testDb, strong, { isOwned: true, playtimeMinutes: 0, personalInterest: 5 });

    const weak = seedGame(testDb, { steamAppId: 811, title: 'Weak Signal', reviewScore: 60, hltbMain: 20 });
    seedUserGame(testDb, weak, { isOwned: true, playtimeMinutes: 0, personalInterest: 1 });

    const result = getEnrichedGames(
      { view: 'library', sortBy: 'valueWaiting', sortOrder: 'desc' },
      undefined,
      undefined,
      'default'
    );
    const order = result.games.map((g) => g.title);
    expect(order.indexOf('Strong Signal')).toBeLessThan(order.indexOf('Weak Signal'));
  });
});

describe('getEnrichedGames — Value Received sorts', () => {
  it('sorts by price paid (desc = most expensive first; unpriced last)', () => {
    const a = seedGame(testDb, { steamAppId: 820, title: 'Pricey' });
    seedUserGame(testDb, a, { isOwned: true, pricePaid: 59.99 });
    const b = seedGame(testDb, { steamAppId: 821, title: 'Cheap' });
    seedUserGame(testDb, b, { isOwned: true, pricePaid: 4.99 });
    const c = seedGame(testDb, { steamAppId: 822, title: 'Unpriced' });
    seedUserGame(testDb, c, { isOwned: true });

    const order = getEnrichedGames(
      { view: 'library', sortBy: 'pricePaid', sortOrder: 'desc' },
      undefined,
      undefined,
      'default'
    ).games.map((g) => g.title);

    expect(order[0]).toBe('Pricey');
    expect(order[1]).toBe('Cheap');
    expect(order.indexOf('Unpriced')).toBe(order.length - 1);
  });

  it('sorts by realized $/hr (asc = best ROI first)', () => {
    const cheap = seedGame(testDb, { steamAppId: 830, title: 'Great ROI', reviewScore: 90 });
    seedUserGame(testDb, cheap, { isOwned: true, pricePaid: 10, playtimeMinutes: 6000 }); // $0.10/hr
    const dear = seedGame(testDb, { steamAppId: 831, title: 'Poor ROI', reviewScore: 90 });
    seedUserGame(testDb, dear, { isOwned: true, pricePaid: 60, playtimeMinutes: 60 }); // $60/hr

    const order = getEnrichedGames(
      { view: 'library', sortBy: 'realizedDollarsPerHour', sortOrder: 'asc' },
      undefined,
      undefined,
      'default'
    ).games.map((g) => g.title);

    expect(order.indexOf('Great ROI')).toBeLessThan(order.indexOf('Poor ROI'));
  });

  it('sorts by completion ratio (desc = most finished first)', () => {
    const done = seedGame(testDb, { steamAppId: 840, title: 'Finished', hltbMain: 10 });
    seedUserGame(testDb, done, { isOwned: true, playtimeMinutes: 900 }); // 15h / 10h = 1.5
    const barely = seedGame(testDb, { steamAppId: 841, title: 'Barely Touched', hltbMain: 10 });
    seedUserGame(testDb, barely, { isOwned: true, playtimeMinutes: 60 }); // 1h / 10h = 0.1

    const order = getEnrichedGames(
      { view: 'library', sortBy: 'completionRatio', sortOrder: 'desc' },
      undefined,
      undefined,
      'default'
    ).games.map((g) => g.title);

    expect(order.indexOf('Finished')).toBeLessThan(order.indexOf('Barely Touched'));
  });

  it('sorts by value received tier (desc = exceeded first; no-baseline last)', () => {
    // Time lens: 2.0 ratio → exceeded.
    const exceeded = seedGame(testDb, { steamAppId: 850, title: 'Exceeded', reviewScore: 90, hltbMain: 10 });
    seedUserGame(testDb, exceeded, { isOwned: true, playtimeMinutes: 1200 });
    // Time lens: 0.1 ratio → unrealized.
    const unrealized = seedGame(testDb, { steamAppId: 851, title: 'Unrealized', reviewScore: 90, hltbMain: 10 });
    seedUserGame(testDb, unrealized, { isOwned: true, playtimeMinutes: 60 });
    // No HLTB, no price, played → no baseline → sorts last.
    const none = seedGame(testDb, { steamAppId: 852, title: 'No Baseline', reviewScore: 90, hltbMain: null });
    seedUserGame(testDb, none, { isOwned: true, playtimeMinutes: 600 });

    const order = getEnrichedGames(
      { view: 'library', sortBy: 'valueReceived', sortOrder: 'desc' },
      undefined,
      undefined,
      'default'
    ).games.map((g) => g.title);

    expect(order[0]).toBe('Exceeded');
    expect(order.indexOf('Exceeded')).toBeLessThan(order.indexOf('Unrealized'));
    expect(order.indexOf('No Baseline')).toBe(order.length - 1);
  });
});

describe('getEnrichedGames — library default sort leads with Value Received (R14)', () => {
  it('the /library default filters surface highest realized value first', () => {
    // Time lens 2.0 ratio → exceeded.
    const exceeded = seedGame(testDb, { steamAppId: 900, title: 'Got My Money Worth', reviewScore: 90, hltbMain: 10 });
    seedUserGame(testDb, exceeded, { isOwned: true, playtimeMinutes: 1200 });
    // Time lens 0.1 ratio → unrealized.
    const unrealized = seedGame(testDb, { steamAppId: 901, title: 'Barely Touched', reviewScore: 90, hltbMain: 10 });
    seedUserGame(testDb, unrealized, { isOwned: true, playtimeMinutes: 60 });

    // Exactly the default filter object the library page builds (no URL overrides).
    const order = getEnrichedGames(
      { view: 'library', sortBy: 'valueReceived', sortOrder: 'desc' },
      undefined,
      undefined,
      'default'
    ).games.map((g) => g.title);

    expect(order.indexOf('Got My Money Worth')).toBeLessThan(order.indexOf('Barely Touched'));
  });
});

describe('getEnrichedGames — Value Received filters (R14)', () => {
  it('filters by rated / unrated on the user post-play rating', () => {
    const rated = seedGame(testDb, { steamAppId: 910, title: 'Rated Game', reviewScore: 90, hltbMain: 10 });
    seedUserGame(testDb, rated, { isOwned: true, playtimeMinutes: 600, enjoymentRating: 5 });
    const alsoRated = seedGame(testDb, { steamAppId: 911, title: 'Disliked Game', reviewScore: 90, hltbMain: 10 });
    seedUserGame(testDb, alsoRated, { isOwned: true, playtimeMinutes: 600, enjoymentRating: 2 });
    const unrated = seedGame(testDb, { steamAppId: 912, title: 'Unrated Game', reviewScore: 90, hltbMain: 10 });
    seedUserGame(testDb, unrated, { isOwned: true, playtimeMinutes: 600 });

    const ratedTitles = getEnrichedGames({ view: 'library', rated: true }, undefined, undefined, 'default')
      .games.map((g) => g.title);
    expect(ratedTitles.sort()).toEqual(['Disliked Game', 'Rated Game']);

    const unratedTitles = getEnrichedGames({ view: 'library', rated: false }, undefined, undefined, 'default')
      .games.map((g) => g.title);
    expect(unratedTitles).toEqual(['Unrated Game']);
  });

  it('filters by Value Received tier, matching the donut bucketing exactly (incl. effective-playtime fallback)', () => {
    // Default thresholds (no settings seeded): review 90 → veryPositive $3.00/hr target.
    // Covers money + time lenses AND the effective-playtime path that the donut/badges use but the
    // SQL previously ignored: HLTB-less games fall back to steam_playtime_median, and a steam_reviews
    // basis grades off the median even when an HLTB value exists.
    const specs = [
      { appId: 920, title: 'MoneyExceeded',       review: 90, hltb: 10,   median: null, source: 'hltb',          price: 10,   mins: 6000 }, // $0.10/hr → exceeded (money)
      { appId: 921, title: 'MoneyUnrealized',     review: 90, hltb: 10,   median: null, source: 'hltb',          price: 60,   mins: 60   }, // $60/hr → unrealized (money)
      { appId: 922, title: 'TimeExceeded',        review: 90, hltb: 10,   median: null, source: 'hltb',          price: null, mins: 1200 }, // 20h/10h → exceeded (time, HLTB)
      { appId: 923, title: 'TimeUnrealized',      review: 90, hltb: 10,   median: null, source: 'hltb',          price: null, mins: 60   }, // 1h/10h → unrealized (time, HLTB)
      { appId: 924, title: 'MedianRealized',      review: 90, hltb: null, median: 20,   source: 'hltb',          price: null, mins: 1200 }, // HLTB NULL → median 20h; 20h/20h → realized
      { appId: 925, title: 'SteamBasisExceeded',  review: 90, hltb: 10,   median: 5,    source: 'steam_reviews', price: null, mins: 600  }, // steam basis → median 5h; 10h/5h → exceeded (HLTB would say realized)
      { appId: 926, title: 'NoBaseline',          review: 90, hltb: null, median: null, source: 'hltb',          price: null, mins: 600  }, // no HLTB, no median → 'none'
    ];
    for (const s of specs) {
      const g = seedGame(testDb, {
        steamAppId: s.appId,
        title: s.title,
        reviewScore: s.review,
        hltbMain: s.hltb,
        steamPlaytimeMedian: s.median,
      });
      seedUserGame(testDb, g, { isOwned: true, playtimeMinutes: s.mins, pricePaid: s.price, playtimeSource: s.source });
    }

    // Expected bucket per game via the DONUT's exact per-game logic (getValueReceivedOverview):
    // effective playtime hours via getEffectivePlaytimeHours, then calculateValueReceived →
    // lens/tier. This pins the SQL filter to the same computation the cards + donut show, so
    // they can never silently disagree. isReleased is omitted here (defaults to unset/released
    // in every spec above) — it only changes behaviour for an unreleased HLTB-less game, which
    // is covered separately by the unreleased-game regression test above.
    const donutBucket = (s: (typeof specs)[number]) => {
      const vr = calculateValueReceived({
        playtimeMinutes: s.mins,
        hltbMainHours: getEffectivePlaytimeHours({
          playtimeSource: s.source,
          hltbMain: s.hltb,
          steamPlaytimeMedian: s.median,
        }),
        reviewPercent: s.review,
        pricePaid: s.price,
      });
      return vr.lens === 'none' ? 'none' : vr.tier;
    };

    const expectedFor = (tier: 'exceeded' | 'realized' | 'approaching' | 'unrealized') =>
      specs.filter((s) => donutBucket(s) === tier).map((s) => s.title).sort();

    for (const tier of ['exceeded', 'realized', 'approaching', 'unrealized'] as const) {
      const got = getEnrichedGames({ view: 'library', valueReceivedTier: tier }, undefined, undefined, 'default')
        .games.map((g) => g.title)
        .sort();
      expect(got).toEqual(expectedFor(tier));
    }

    // Explicit guard for the previously-broken case: the median-fallback game is a real tier
    // (matching its card + donut slice), not silently dropped from every filter.
    expect(donutBucket(specs.find((s) => s.title === 'MedianRealized')!)).toBe('realized');
    expect(
      getEnrichedGames({ view: 'library', valueReceivedTier: 'realized' }, undefined, undefined, 'default')
        .games.map((g) => g.title),
    ).toContain('MedianRealized');

    // The no-baseline game is bucketed 'none' and therefore appears under no tier filter.
    const allTierMatches = (['exceeded', 'realized', 'approaching', 'unrealized'] as const).flatMap((tier) =>
      getEnrichedGames({ view: 'library', valueReceivedTier: tier }, undefined, undefined, 'default').games.map((g) => g.title),
    );
    expect(allTierMatches).not.toContain('NoBaseline');
  });
});

describe('getValueReceivedOverview', () => {
  it('buckets owned games by tier and rolls up spend/value stats', () => {
    // Money lens, $0.61/hr vs OP $4 target → exceeded, received expected value.
    const a = seedGame(testDb, { steamAppId: 860, title: 'Celeste', reviewScore: 96, hltbMain: 8 });
    seedUserGame(testDb, a, { isOwned: true, playtimeMinutes: 2460, pricePaid: 24.99 });
    // Time lens, 0.1 ratio → unrealized, no price.
    const b = seedGame(testDb, { steamAppId: 861, title: 'Backlog Item', reviewScore: 90, hltbMain: 50 });
    seedUserGame(testDb, b, { isOwned: true, playtimeMinutes: 300 });
    // No HLTB, no price, played → none bucket.
    const c = seedGame(testDb, { steamAppId: 862, title: 'Sandbox', reviewScore: 90, hltbMain: null });
    seedUserGame(testDb, c, { isOwned: true, playtimeMinutes: 6000 });
    // Wishlist-only game must be ignored entirely.
    const w = seedGame(testDb, { steamAppId: 863, title: 'Wishlisted', reviewScore: 90, hltbMain: 10 });
    seedUserGame(testDb, w, { isOwned: false, isWishlisted: true, playtimeMinutes: 0 });

    const overview = getValueReceivedOverview('default');
    const counts = Object.fromEntries(overview.distribution.map((d) => [d.bucket, d.count]));

    expect(counts.exceeded).toBe(1);
    expect(counts.unrealized).toBe(1);
    expect(counts.none).toBe(1);
    expect(overview.stats.pricedGames).toBe(1);
    expect(overview.stats.totalSpent).toBe(24.99);
    expect(overview.stats.moneyLensGames).toBe(1);
    expect(overview.stats.expectedValueHits).toBe(1);
    expect(overview.stats.blendedDollarsPerHour).toBe(0.61);
  });

  it('returns all-zero buckets and null blended $/hr for an empty library', () => {
    const overview = getValueReceivedOverview('default');
    expect(overview.distribution.every((d) => d.count === 0)).toBe(true);
    expect(overview.stats.blendedDollarsPerHour).toBeNull();
    expect(overview.stats.totalSpent).toBe(0);
  });

  // Cross-filter regression test (finding 5, hoard-user-review-2026-08.md): the Library
  // page passes its own GameFilters into getValueReceivedOverview so the value cards
  // describe the filtered grid on screen, not the whole owned library. Before the fix,
  // the second argument didn't exist and the Library silently rendered the same
  // unfiltered numbers as the Dashboard.
  it('computes stats from the filtered set — a genre filter changes the rollup, an unfiltered call (the Dashboard shape) does not', () => {
    // Two owned, priced-and-played games with deliberately lopsided realized $/hr so
    // including/excluding either one is unmistakable in the aggregate stats.
    const rpg = seedGame(testDb, { steamAppId: 870, title: 'RPG Gem', reviewScore: 90, hltbMain: 10 });
    seedGenre(testDb, rpg, 'RPG');
    seedUserGame(testDb, rpg, { isOwned: true, playtimeMinutes: 600, pricePaid: 5 }); // 10h @ $5 = $0.50/hr

    const action = seedGame(testDb, { steamAppId: 871, title: 'Action Blaster', reviewScore: 90, hltbMain: 10 });
    seedGenre(testDb, action, 'Action');
    seedUserGame(testDb, action, { isOwned: true, playtimeMinutes: 60, pricePaid: 60 }); // 1h @ $60 = $60/hr

    // No filters — the exact call shape the Dashboard uses. Both games must count.
    const unfiltered = getValueReceivedOverview('default');
    expect(unfiltered.stats.pricedGames).toBe(2);
    expect(unfiltered.stats.totalSpent).toBe(65);
    expect(unfiltered.stats.moneyLensGames).toBe(2);

    // Library, filtered to RPG only (mirrors ?genres=RPG on /library) — a filter that
    // provably shrinks the underlying set from 2 games to 1.
    const filtered = getValueReceivedOverview('default', { view: 'library', genres: ['RPG'] });
    expect(filtered.stats.pricedGames).toBe(1);
    expect(filtered.stats.totalSpent).toBe(5);
    expect(filtered.stats.moneyLensGames).toBe(1);
    expect(filtered.stats.blendedDollarsPerHour).toBe(0.5);
    const filteredGradedCount = filtered.distribution.reduce((sum, d) => sum + d.count, 0);
    expect(filteredGradedCount).toBe(1);

    // The Dashboard's own (unfiltered) call is unaffected — identical to the pre-filter run.
    expect(getValueReceivedOverview('default')).toEqual(unfiltered);
  });

  it('respects the valueReceivedTier filter (the donut-tier dropdown) without re-deriving the SQL ordinal', () => {
    // Money lens, well under target → exceeded.
    const good = seedGame(testDb, { steamAppId: 880, title: 'Great Deal', reviewScore: 90, hltbMain: 10 });
    seedUserGame(testDb, good, { isOwned: true, playtimeMinutes: 600, pricePaid: 1 }); // $0.10/hr
    // Money lens, way over target → unrealized.
    const bad = seedGame(testDb, { steamAppId: 881, title: 'Bad Deal', reviewScore: 90, hltbMain: 10 });
    seedUserGame(testDb, bad, { isOwned: true, playtimeMinutes: 60, pricePaid: 100 }); // $100/hr

    const exceededOnly = getValueReceivedOverview('default', { view: 'library', valueReceivedTier: 'exceeded' });
    expect(exceededOnly.stats.pricedGames).toBe(1);
    expect(exceededOnly.stats.totalSpent).toBe(1);

    const unrealizedOnly = getValueReceivedOverview('default', { view: 'library', valueReceivedTier: 'unrealized' });
    expect(unrealizedOnly.stats.pricedGames).toBe(1);
    expect(unrealizedOnly.stats.totalSpent).toBe(100);
  });

  // `earlyAccess` is the one grid dimension mirrored INTO this function by hand rather than
  // inherited from buildGameFilterConditions (getEnrichedGames applies it separately too), so
  // it is the dimension most likely to silently drift out of the rollup. Pin it explicitly:
  // deleting the mirror block leaves every other test in this file green.
  it('respects the earlyAccess filter, which is mirrored outside buildGameFilterConditions', () => {
    const ea = seedGame(testDb, { steamAppId: 890, title: 'Early Access Game', reviewScore: 90, hltbMain: 10, isEarlyAccess: true });
    seedUserGame(testDb, ea, { isOwned: true, playtimeMinutes: 600, pricePaid: 5 });
    const full = seedGame(testDb, { steamAppId: 891, title: 'Full Release Game', reviewScore: 90, hltbMain: 10, isEarlyAccess: false });
    seedUserGame(testDb, full, { isOwned: true, playtimeMinutes: 60, pricePaid: 60 });

    expect(getValueReceivedOverview('default', { view: 'library' }).stats.pricedGames).toBe(2);

    const eaOnly = getValueReceivedOverview('default', { view: 'library', earlyAccess: true });
    expect(eaOnly.stats.pricedGames).toBe(1);
    expect(eaOnly.stats.totalSpent).toBe(5);
    expect(eaOnly.distribution.reduce((sum, d) => sum + d.count, 0)).toBe(1);

    const nonEaOnly = getValueReceivedOverview('default', { view: 'library', earlyAccess: false });
    expect(nonEaOnly.stats.pricedGames).toBe(1);
    expect(nonEaOnly.stats.totalSpent).toBe(60);

    // The grid over the same filters agrees on population — the point of the fix.
    expect(getEnrichedGames({ view: 'library', earlyAccess: true }, 1, 50, 'default').total).toBe(1);
    expect(getEnrichedGames({ view: 'library', earlyAccess: false }, 1, 50, 'default').total).toBe(1);
  });

  // A no-baseline game (played, but no price and no HLTB/Steam-median to grade against)
  // comes back from calculateValueReceived with lens 'none' AND an INERT tier of
  // 'unrealized'. The grid's SQL ordinal is NULL for those rows and drops them from every
  // tier filter, so the loop guard must exclude them on `lens` — comparing `vr.tier` alone
  // would silently over-count the cards against the grid beneath them.
  it('excludes no-baseline (lens "none") games from a valueReceivedTier filter, matching the grid', () => {
    const noBaseline = seedGame(testDb, { steamAppId: 892, title: 'No Baseline Game', reviewScore: 60 });
    seedUserGame(testDb, noBaseline, { isOwned: true, playtimeMinutes: 300 });
    const shelfware = seedGame(testDb, { steamAppId: 893, title: 'Shelfware Game', reviewScore: 80, hltbMain: 12 });
    seedUserGame(testDb, shelfware, { isOwned: true, playtimeMinutes: 0 });

    // Unfiltered, the no-baseline game is counted — in the 'none' bucket, not a tier.
    const unfiltered = getValueReceivedOverview('default');
    expect(unfiltered.distribution.find((d) => d.bucket === 'none')?.count).toBe(1);
    expect(unfiltered.distribution.reduce((sum, d) => sum + d.count, 0)).toBe(2);

    const unrealizedOnly = getValueReceivedOverview('default', { view: 'library', valueReceivedTier: 'unrealized' });
    expect(unrealizedOnly.distribution.find((d) => d.bucket === 'none')?.count).toBe(0);
    expect(unrealizedOnly.distribution.reduce((sum, d) => sum + d.count, 0)).toBe(1);
    // The grid's SQL tier ordinal agrees: one game, not two.
    expect(getEnrichedGames({ view: 'library', valueReceivedTier: 'unrealized' }, 1, 50, 'default').total).toBe(1);
  });
});

describe('getDealOutcomeInputs', () => {
  it('only includes owned games with a recorded price', () => {
    const priced = seedGame(testDb, { steamAppId: 900, title: 'Priced', hltbMain: 10 });
    seedUserGame(testDb, priced, { isOwned: true, pricePaid: 20, pricePaidAt: '2024-01-15' });
    const unpriced = seedGame(testDb, { steamAppId: 901, title: 'Unpriced', hltbMain: 10 });
    seedUserGame(testDb, unpriced, { isOwned: true });
    const wishlisted = seedGame(testDb, { steamAppId: 902, title: 'Wishlisted', hltbMain: 10 });
    seedUserGame(testDb, wishlisted, { isOwned: false, isWishlisted: true, pricePaid: 20, pricePaidAt: '2024-01-15' });

    const rows = getDealOutcomeInputs('default');
    expect(rows.map((r) => r.title)).toEqual(['Priced']);
  });

  it('attaches the price_snapshot nearest to (on or before) purchasedAt, not a later one', () => {
    const gameId = seedGame(testDb, { steamAppId: 910, title: 'Snapshot Game', hltbMain: 10 });
    seedUserGame(testDb, gameId, { isOwned: true, pricePaid: 15, purchasedAt: '2024-01-15' });
    // Before purchase — the one that should be picked (closest prior date).
    seedPriceSnapshot(testDb, gameId, { store: 'steam', snapshotDate: '2024-01-10', discountPercent: 40, dealScore: 60 });
    // An even earlier one — should be ignored in favor of the closer 01-10 snapshot.
    seedPriceSnapshot(testDb, gameId, { store: 'gog', snapshotDate: '2024-01-01', discountPercent: 10, dealScore: 20 });
    // After purchase — must NOT be picked (it wasn't observed yet at purchase time).
    seedPriceSnapshot(testDb, gameId, { store: 'steam', snapshotDate: '2024-02-01', discountPercent: 90, dealScore: 95 });

    const [row] = getDealOutcomeInputs('default');
    expect(row.store).toBe('steam');
    expect(row.discountPercent).toBe(40);
    expect(row.dealScore).toBe(60);
  });

  it('picks the cheapest store on a same-date tie', () => {
    const gameId = seedGame(testDb, { steamAppId: 911, title: 'Tie Game', hltbMain: 10 });
    seedUserGame(testDb, gameId, { isOwned: true, pricePaid: 15, purchasedAt: '2024-01-15' });
    seedPriceSnapshot(testDb, gameId, { store: 'steam', snapshotDate: '2024-01-15', priceCurrent: 19.99, discountPercent: 50, dealScore: 70 });
    seedPriceSnapshot(testDb, gameId, { store: 'humble', snapshotDate: '2024-01-15', priceCurrent: 14.99, discountPercent: 60, dealScore: 80 });

    const [row] = getDealOutcomeInputs('default');
    expect(row.store).toBe('humble');
    expect(row.discountPercent).toBe(60);
  });

  it('uses the shared observed-price pick as of purchasedAt, not the price-entry date', () => {
    const gameId = seedGame(testDb, { steamAppId: 914, title: 'Observed purchase', hltbMain: 10 });
    seedUserGame(testDb, gameId, {
      isOwned: true,
      pricePaid: 15,
      purchasedAt: '2024-01-15',
      pricePaidAt: '2024-02-10T12:00:00.000Z',
    });
    seedPriceSnapshot(testDb, gameId, {
      store: 'early', snapshotDate: '2024-01-15', priceCurrent: 5,
      observedAt: '2024-01-15T08:00:00.000Z', discountPercent: 80, dealScore: 90,
    });
    seedPriceSnapshot(testDb, gameId, {
      store: 'latest-observed', snapshotDate: '2024-01-15', priceCurrent: 15,
      observedAt: '2024-01-15T12:00:00.000Z', discountPercent: 40, dealScore: 50,
    });
    seedPriceSnapshot(testDb, gameId, {
      store: 'backfill', snapshotDate: '2024-01-15', priceCurrent: 1, observedAt: null,
    });
    seedPriceSnapshot(testDb, gameId, {
      store: 'after-purchase', snapshotDate: '2024-02-01', priceCurrent: 2,
      observedAt: '2024-02-01T12:00:00.000Z',
    });

    expect(getDealOutcomeInputs('default')).toEqual([
      expect.objectContaining({
        gameId, store: 'latest-observed',
        discountPercent: 40, dealScore: 50,
      }),
    ]);
  });

  it('leaves store/discount/dealScore null when the purchase date is unknown, even with pricePaidAt set', () => {
    const gameId = seedGame(testDb, { steamAppId: 912, title: 'No Purchase Date', hltbMain: 10 });
    // pricePaidAt is when the price was typed in, not when the game was bought:
    // it must never stand in for a missing purchase date.
    seedUserGame(testDb, gameId, { isOwned: true, pricePaid: 15, pricePaidAt: '2024-01-15T12:00:00.000Z', purchasedAt: null });
    seedPriceSnapshot(testDb, gameId, { store: 'steam', snapshotDate: '2024-01-10', discountPercent: 40, dealScore: 60 });

    const [row] = getDealOutcomeInputs('default');
    expect(row.pricePaid).toBe(15);
    expect(row.store).toBeNull();
    expect(row.discountPercent).toBeNull();
    expect(row.dealScore).toBeNull();
  });

  it('leaves store/discount/dealScore null when no snapshot exists on or before the purchase date', () => {
    const gameId = seedGame(testDb, { steamAppId: 913, title: 'Too New', hltbMain: 10 });
    seedUserGame(testDb, gameId, { isOwned: true, pricePaid: 15, purchasedAt: '2024-01-01' });
    seedPriceSnapshot(testDb, gameId, { store: 'steam', snapshotDate: '2024-02-01' }); // after purchase only

    const [row] = getDealOutcomeInputs('default');
    expect(row.store).toBeNull();
  });

  it('collects all genre tags for a game (multi-genre)', () => {
    const gameId = seedGame(testDb, { steamAppId: 920, title: 'Multi Genre', hltbMain: 10 });
    seedUserGame(testDb, gameId, { isOwned: true, pricePaid: 20, pricePaidAt: '2024-01-15' });
    seedGenre(testDb, gameId, 'RPG');
    seedGenre(testDb, gameId, 'Indie');

    const [row] = getDealOutcomeInputs('default');
    expect(row.genres.sort()).toEqual(['Indie', 'RPG']);
  });

  it('returns an empty genres array for an untagged game', () => {
    const gameId = seedGame(testDb, { steamAppId: 921, title: 'Untagged', hltbMain: 10 });
    seedUserGame(testDb, gameId, { isOwned: true, pricePaid: 20, pricePaidAt: '2024-01-15' });

    const [row] = getDealOutcomeInputs('default');
    expect(row.genres).toEqual([]);
  });

  it('returns an empty array when there are no owned+priced games', () => {
    expect(getDealOutcomeInputs('default')).toEqual([]);
  });

  it('carries through playtime, enjoyment, and completion status for the report to grade', () => {
    const gameId = seedGame(testDb, { steamAppId: 930, title: 'Graded Game', hltbMain: 8, reviewScore: 88 });
    seedUserGame(testDb, gameId, {
      isOwned: true,
      pricePaid: 24.99,
      pricePaidAt: '2024-01-15',
      playtimeMinutes: 600,
      enjoymentRating: 4,
      completionStatus: 'completed',
    });

    const [row] = getDealOutcomeInputs('default');
    expect(row.playtimeMinutes).toBe(600);
    expect(row.enjoymentRating).toBe(4);
    expect(row.completionStatus).toBe('completed');
    expect(row.reviewPercent).toBe(88);
    expect(row.hltbMain).toBe(8);
  });
});

describe('getEnrichedGameById', () => {
  it('returns game for valid ID', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isOwned: true });
    const game = getEnrichedGameById(gameId, 'default');
    expect(game).not.toBeNull();
    expect(game?.title).toBe('TF2');
  });

  it('returns null for non-existent ID', () => {
    const game = getEnrichedGameById(99999, 'default');
    expect(game).toBeNull();
  });

  it('includes price data from snapshots', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isOwned: true });
    seedPriceSnapshot(testDb, gameId, {
      priceCurrent: 9.99,
      priceRegular: 19.99,
      discountPercent: 50,
    });

    const game = getEnrichedGameById(gameId, 'default');
    expect(game?.currentPrice).toBe(9.99);
    expect(game?.regularPrice).toBe(19.99);
    expect(game?.discountPercent).toBe(50);
  });
});

// ============================================
// Dashboard Stats
// ============================================

describe('getDashboardStats', () => {
  it('returns correct counts', () => {
    const g1 = seedGame(testDb, { steamAppId: 100, title: 'A' });
    const g2 = seedGame(testDb, { steamAppId: 200, title: 'B' });
    const g3 = seedGame(testDb, { steamAppId: 300, title: 'C' });

    seedUserGame(testDb, g1, { isOwned: true, playtimeMinutes: 120 });
    seedUserGame(testDb, g2, { isOwned: true, isWishlisted: true, playtimeMinutes: 60 });
    seedUserGame(testDb, g3, { isWishlisted: true, isWatchlisted: true });

    const stats = getDashboardStats('default');
    expect(stats.libraryCount).toBe(2);
    expect(stats.wishlistCount).toBe(2);
    expect(stats.watchlistCount).toBe(1);
    expect(stats.totalPlaytimeHours).toBe(3); // (120+60)/60 = 3
  });
});

// ============================================
// Sync Log
// ============================================

describe('sync log', () => {
  it('creates and completes a sync log', () => {
    const logId = createSyncLog('steam_library');
    expect(logId).toBeGreaterThan(0);

    completeSyncLog(logId, 'success', 42);
    const logs = getRecentSyncLogs(1);
    expect(logs).toHaveLength(1);
    expect(logs[0].status).toBe('success');
    expect(logs[0].itemsProcessed).toBe(42);
  });

  it('records error message on failure', () => {
    const logId = createSyncLog('itad_prices');
    completeSyncLog(logId, 'error', 0, 'API rate limited');

    const logs = getRecentSyncLogs(1);
    expect(logs[0].errorMessage).toBe('API rate limited');
  });
});

// ============================================
// Price Snapshots
// ============================================

describe('price snapshots', () => {
  it('inserts and retrieves latest snapshot', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2', itadGameId: 'link' });
    insertPriceSnapshot({
      gameId,
      fetchedItadId: 'link',
      store: 'steam',
      priceCurrent: 9.99,
      priceRegular: 19.99,
      discountPercent: 50,
      isHistoricalLow: true,
      historicalLowPrice: 9.99,
    });

    const snapshots = getLatestPriceSnapshots([gameId]);
    expect(snapshots.size).toBe(1);
    const snap = snapshots.get(gameId)!;
    expect(snap.priceCurrent).toBe(9.99);
    expect(snap.isHistoricalLow).toBe(true);
  });

  it('getPriceHistory returns ordered results', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedPriceSnapshot(testDb, gameId, { snapshotDate: '2025-01-01', priceCurrent: 20 });
    seedPriceSnapshot(testDb, gameId, { snapshotDate: '2025-02-01', priceCurrent: 15 });
    seedPriceSnapshot(testDb, gameId, { snapshotDate: '2025-03-01', priceCurrent: 10 });

    const history = getPriceHistory(gameId, 10);
    expect(history).toHaveLength(3);
    expect(history[0].snapshotDate).toBe('2025-03-01'); // Most recent first
    expect(history[2].snapshotDate).toBe('2025-01-01');
  });

  it('getDealsCount counts discounted games', () => {
    const g1 = seedGame(testDb, { steamAppId: 100, title: 'A' });
    const g2 = seedGame(testDb, { steamAppId: 200, title: 'B' });
    seedPriceSnapshot(testDb, g1, { discountPercent: 50 });
    seedPriceSnapshot(testDb, g2, { discountPercent: 0 });

    const count = getDealsCount();
    expect(count).toBe(1);
  });

  it('keeps the second same-day live write for one game and store', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2', itadGameId: 'link' });
    insertPriceSnapshot({
      gameId,
      fetchedItadId: 'link',
      store: 'steam',
      priceCurrent: 9.99,
      priceRegular: 19.99,
      discountPercent: 50,
      currency: 'USD',
      url: 'https://store.example/first',
      isHistoricalLow: false,
      historicalLowPrice: 8.99,
      dealScore: 40,
    });
    const first = testDb.select().from(schema.priceSnapshots).all();
    expect(first).toHaveLength(1);
    testDb
      .update(schema.priceSnapshots)
      .set({ createdAt: '2020-01-01 00:00:00' })
      .where(eq(schema.priceSnapshots.id, first[0].id))
      .run();

    insertPriceSnapshot({
      gameId,
      fetchedItadId: 'link',
      store: 'steam',
      priceCurrent: 4.99,
      priceRegular: 29.99,
      discountPercent: 75,
      currency: 'EUR',
      url: 'https://store.example/second',
      isHistoricalLow: true,
      historicalLowPrice: 4.99,
      dealScore: 90,
    });

    const rows = testDb.select().from(schema.priceSnapshots).all();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(first[0].id);
    expect(rows[0].createdAt).toBe('2020-01-01 00:00:00');
    expect(rows[0].gameId).toBe(gameId);
    expect(rows[0].store).toBe('steam');
    expect(rows[0].snapshotDate).toBe(first[0].snapshotDate);
    expect(rows[0].priceCurrent).toBe(4.99);
    expect(rows[0].priceRegular).toBe(29.99);
    expect(rows[0].discountPercent).toBe(75);
    expect(rows[0].currency).toBe('EUR');
    expect(rows[0].url).toBe('https://store.example/second');
    expect(rows[0].isHistoricalLow).toBe(true);
    expect(rows[0].historicalLowPrice).toBe(4.99);
    expect(rows[0].dealScore).toBe(90);
  });

  it('overwrites a same-day backfill row with the live write', () => {
    const gameId = seedGame(testDb, { steamAppId: 570, title: 'Dota 2', itadGameId: 'link' });
    const today = new Date().toISOString().split('T')[0];
    const backfill = bulkInsertPriceSnapshots([
      {
        gameId,
        store: 'steam',
        priceCurrent: 12,
        priceRegular: 20,
        discountPercent: 40,
        currency: 'GBP',
        snapshotDate: today,
      },
    ], 'link');
    expect(backfill).toEqual({ inserted: 1, skipped: 0 });

    insertPriceSnapshot({
      gameId,
      fetchedItadId: 'link',
      store: 'steam',
      priceCurrent: 5,
      priceRegular: 25,
      discountPercent: 80,
      currency: 'USD',
      url: 'https://store.example/live',
      isHistoricalLow: true,
      historicalLowPrice: 5,
      dealScore: 77,
    });

    const rows = testDb.select().from(schema.priceSnapshots).all();
    expect(rows).toHaveLength(1);
    expect(rows[0].snapshotDate).toBe(today);
    expect(rows[0].priceCurrent).toBe(5);
    expect(rows[0].priceRegular).toBe(25);
    expect(rows[0].discountPercent).toBe(80);
    expect(rows[0].currency).toBe('USD');
    expect(rows[0].url).toBe('https://store.example/live');
    expect(rows[0].isHistoricalLow).toBe(true);
    expect(rows[0].historicalLowPrice).toBe(5);
    expect(rows[0].dealScore).toBe(77);
  });

  it('does not let a same-day backfill overwrite a live row', () => {
    const gameId = seedGame(testDb, { steamAppId: 730, title: 'CS2', itadGameId: 'link' });
    const today = new Date().toISOString().split('T')[0];
    insertPriceSnapshot({
      gameId,
      fetchedItadId: 'link',
      store: 'steam',
      priceCurrent: 14.99,
      priceRegular: 19.99,
      discountPercent: 25,
      currency: 'USD',
      url: 'https://store.example/live',
      isHistoricalLow: true,
      historicalLowPrice: 14.99,
      dealScore: 61,
    });
    const before = testDb.select().from(schema.priceSnapshots).all();
    expect(before).toHaveLength(1);

    const backfill = bulkInsertPriceSnapshots([
      {
        gameId,
        store: 'steam',
        priceCurrent: 1,
        priceRegular: 2,
        discountPercent: 50,
        currency: 'JPY',
        snapshotDate: today,
      },
    ], 'link');
    expect(backfill).toEqual({ inserted: 0, skipped: 1 });

    const after = testDb.select().from(schema.priceSnapshots).all();
    expect(after).toEqual(before);
  });

  it('keeps same-day rows for different stores separate', () => {
    const gameId = seedGame(testDb, { steamAppId: 620, title: 'Portal 2', itadGameId: 'link' });
    insertPriceSnapshot({
      gameId,
      fetchedItadId: 'link',
      store: 'steam',
      priceCurrent: 4.99,
      priceRegular: 9.99,
      discountPercent: 50,
      currency: 'USD',
      url: 'https://store.example/steam',
      isHistoricalLow: true,
      historicalLowPrice: 4.99,
      dealScore: 80,
    });
    insertPriceSnapshot({
      gameId,
      fetchedItadId: 'link',
      store: 'gog',
      priceCurrent: 7.49,
      priceRegular: 9.99,
      discountPercent: 25,
      currency: 'EUR',
      url: 'https://store.example/gog',
      isHistoricalLow: false,
      historicalLowPrice: 6.99,
      dealScore: 55,
    });

    const rows = testDb.select().from(schema.priceSnapshots).all();
    expect(rows).toHaveLength(2);
    const steam = rows.find((row) => row.store === 'steam');
    const gog = rows.find((row) => row.store === 'gog');
    expect(steam?.priceCurrent).toBe(4.99);
    expect(steam?.priceRegular).toBe(9.99);
    expect(steam?.discountPercent).toBe(50);
    expect(steam?.currency).toBe('USD');
    expect(steam?.url).toBe('https://store.example/steam');
    expect(steam?.isHistoricalLow).toBe(true);
    expect(steam?.historicalLowPrice).toBe(4.99);
    expect(steam?.dealScore).toBe(80);
    expect(gog?.priceCurrent).toBe(7.49);
    expect(gog?.priceRegular).toBe(9.99);
    expect(gog?.discountPercent).toBe(25);
    expect(gog?.currency).toBe('EUR');
    expect(gog?.url).toBe('https://store.example/gog');
    expect(gog?.isHistoricalLow).toBe(false);
    expect(gog?.historicalLowPrice).toBe(6.99);
    expect(gog?.dealScore).toBe(55);
  });
});

// ============================================
// Price Alerts
// ============================================

describe('price alerts', () => {
  let gameId: number;

  beforeEach(() => {
    gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    seedUserGame(testDb, gameId, { isOwned: true, isWatchlisted: true });
  });

  it('upsertPriceAlert creates new alert', () => {
    const alertId = upsertPriceAlert(gameId, { targetPrice: 9.99 }, 'default');
    expect(alertId).toBeGreaterThan(0);
  });

  it('upsertPriceAlert updates existing alert (unique constraint)', () => {
    const id1 = upsertPriceAlert(gameId, { targetPrice: 9.99 }, 'default');
    const id2 = upsertPriceAlert(gameId, { targetPrice: 4.99 }, 'default');
    expect(id2).toBe(id1);

    const alert = getPriceAlertForGame(gameId, 'default');
    expect(alert?.targetPrice).toBe(4.99);
  });

  it('getPriceAlertForGame returns alert', () => {
    upsertPriceAlert(gameId, { targetPrice: 15.00, notifyOnAllTimeLow: false }, 'default');
    const alert = getPriceAlertForGame(gameId, 'default');
    expect(alert).not.toBeNull();
    expect(alert?.targetPrice).toBe(15.00);
    expect(alert?.notifyOnAllTimeLow).toBe(false);
  });

  it('getPriceAlertForGame returns null when no alert exists', () => {
    const alert = getPriceAlertForGame(gameId, 'default');
    expect(alert).toBeNull();
  });

  it('getActivePriceAlerts returns active alerts with price data', () => {
    upsertPriceAlert(gameId, { targetPrice: 10.00 }, 'default');
    seedPriceSnapshot(testDb, gameId, {
      priceCurrent: 9.99,
      priceRegular: 19.99,
      discountPercent: 50,
    });

    const alerts = getActivePriceAlerts('default');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].title).toBe('TF2');
    expect(alerts[0].currentPrice).toBe(9.99);
  });

  it('updatePriceAlert updates alert settings', () => {
    const alertId = upsertPriceAlert(gameId, { targetPrice: 10 }, 'default');
    const updated = updatePriceAlert(alertId, { isActive: false }, 'default');
    expect(updated).toBe(true);

    const alert = getPriceAlertForGame(gameId, 'default');
    expect(alert?.isActive).toBe(false);
  });

  it('updatePriceAlert returns false for non-existent alert', () => {
    const updated = updatePriceAlert(99999, { isActive: false }, 'default');
    expect(updated).toBe(false);
  });

  it('deletePriceAlert removes alert', () => {
    const alertId = upsertPriceAlert(gameId, { targetPrice: 10 }, 'default');
    const deleted = deletePriceAlert(alertId, 'default');
    expect(deleted).toBe(true);

    const alert = getPriceAlertForGame(gameId, 'default');
    expect(alert).toBeNull();
  });

  it('deletePriceAlert returns false for non-existent alert', () => {
    const deleted = deletePriceAlert(99999, 'default');
    expect(deleted).toBe(false);
  });

  it('updateAlertLastNotified sets timestamp', () => {
    const alertId = upsertPriceAlert(gameId, { targetPrice: 10 }, 'default');
    updateAlertLastNotified(alertId);

    const alert = getPriceAlertForGame(gameId, 'default');
    expect(alert?.lastNotifiedAt).not.toBeNull();
  });

  it('getAllPriceAlertsWithGames returns all alerts with game data', () => {
    upsertPriceAlert(gameId, { targetPrice: 10 }, 'default');
    const alerts = getAllPriceAlertsWithGames('default');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].title).toBe('TF2');
  });

  it('getAlertStats returns correct counts', () => {
    upsertPriceAlert(gameId, { targetPrice: 10 }, 'default');

    const g2 = seedGame(testDb, { steamAppId: 570, title: 'Dota 2' });
    seedUserGame(testDb, g2, { isOwned: true, isWatchlisted: true });
    const alertId2 = upsertPriceAlert(g2, { targetPrice: 5 }, 'default');
    updatePriceAlert(alertId2, { isActive: false }, 'default');

    const stats = getAlertStats('default');
    expect(stats.activeCount).toBe(1);
  });
});

// ============================================
// Backlog / Genre Queries
// ============================================

describe('genres and backlog', () => {
  it('getAllGenres returns genre names', () => {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'TF2' });
    upsertTags(gameId, ['Action', 'FPS'], 'genre');

    const genres = getAllGenres();
    expect(genres).toContain('Action');
    expect(genres).toContain('FPS');
  });

  it('getBacklogStats returns correct counts', () => {
    const g1 = seedGame(testDb, { steamAppId: 100, title: 'A' });
    const g2 = seedGame(testDb, { steamAppId: 200, title: 'B' });
    const g3 = seedGame(testDb, { steamAppId: 300, title: 'C' });

    seedUserGame(testDb, g1, { isOwned: true, playtimeMinutes: 0 });
    seedUserGame(testDb, g2, { isOwned: true, playtimeMinutes: 120 });
    seedUserGame(testDb, g3, { isOwned: true, playtimeMinutes: 0 });

    const stats = getBacklogStats('default');
    expect(stats.totalOwned).toBe(3);
    expect(stats.unplayedCount).toBe(2);
  });
});

// ============================================
// countGames
// ============================================

describe('countGames', () => {
  beforeEach(() => {
    const g1 = seedGame(testDb, { steamAppId: 100, title: 'Alpha', reviewScore: 90, hltbMain: 10 });
    const g2 = seedGame(testDb, { steamAppId: 200, title: 'Beta', reviewScore: null, hltbMain: 5 });
    const g3 = seedGame(testDb, { steamAppId: 300, title: 'Charlie', reviewScore: 60, hltbMain: 20 });

    seedUserGame(testDb, g1, { isOwned: true, playtimeMinutes: 600 });
    seedUserGame(testDb, g2, { isOwned: true, playtimeMinutes: 0 });
    seedUserGame(testDb, g3, { isOwned: true, playtimeMinutes: 0, isIgnored: true });

    // Add genres to g1 and g2
    upsertTags(g1, ['Action', 'RPG'], 'genre');
    upsertTags(g2, ['Puzzle'], 'genre');

    // Add price snapshots
    seedPriceSnapshot(testDb, g1, { priceCurrent: 9.99, priceRegular: 19.99, discountPercent: 50 });
    seedPriceSnapshot(testDb, g2, { priceCurrent: 4.99, priceRegular: 4.99, discountPercent: 0 });
    seedPriceSnapshot(testDb, g3, { priceCurrent: 14.99, priceRegular: 29.99, discountPercent: 50 });
  });

  it('no filters returns total count', () => {
    const count = countGames({}, 'default');
    expect(count).toBe(3);
  });

  it('playtimeStatus backlog excludes games with high playtime', () => {
    // g1 has 600 min playtime with 10h HLTB = 100% completion, not backlog
    // g2 has 0 playtime = backlog
    // g3 has 0 playtime but isIgnored = excluded from backlog
    const count = countGames({ playtimeStatus: 'backlog' }, 'default');
    expect(count).toBe(1); // only g2
  });

  it('minReview with strictFilters excludes NULL review games', () => {
    const count = countGames({ minReview: 70, strictFilters: true }, 'default');
    // g1 has 90 (passes), g2 has null (excluded by strict), g3 has 60 (below 70)
    expect(count).toBe(1);
  });

  it('genres filter only counts games with matching genre tags', () => {
    const count = countGames({ genres: ['Action'] }, 'default');
    expect(count).toBe(1); // only g1
  });

  it('maxPrice filter only counts games at or below threshold', () => {
    const count = countGames({ maxPrice: 5.00 }, 'default');
    expect(count).toBe(1); // only g2 at 4.99
  });

  it('isIgnored games excluded from backlog count', () => {
    // g3 is ignored with 0 playtime — would be backlog but isIgnored excludes it
    const count = countGames({ playtimeStatus: 'backlog' }, 'default');
    expect(count).toBe(1); // g2 only, g3 excluded by isIgnored
  });
});

// ============================================
// Settings-backed thresholds
// ============================================

describe('settings-backed thresholds', () => {
  // The backlog/play-again thresholds share a 60s in-memory cache keyed on
  // Date.now() — advance past the TTL between tests so each seeded setting is
  // re-read (mirrors the getScoringConfig test pattern).
  let timeOffset = 0;
  const realDateNow = Date.now;

  beforeEach(() => {
    timeOffset += 61_000;
    vi.spyOn(Date, 'now').mockImplementation(() => realDateNow() + timeOffset);
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  describe('getBacklogThreshold', () => {
    it('returns default when no setting exists', () => {
      expect(getBacklogThreshold()).toBe(10);
    });

    it('returns custom value when setting is present', () => {
      seedSetting(testDb, 'backlog_threshold_percent', '25');
      expect(getBacklogThreshold()).toBe(25);
    });
  });

  describe('getPlayAgainCompletionPct', () => {
    it('returns default when no setting exists', () => {
      expect(getPlayAgainCompletionPct()).toBe(50);
    });

    it('returns custom value when setting is present', () => {
      seedSetting(testDb, 'play_again_completion_pct', '75');
      expect(getPlayAgainCompletionPct()).toBe(75);
    });
  });

  describe('getPlayAgainDormantMonths', () => {
    it('returns default when no setting exists', () => {
      expect(getPlayAgainDormantMonths()).toBe(24);
    });

    it('returns custom value when setting is present', () => {
      seedSetting(testDb, 'play_again_dormant_months', '12');
      expect(getPlayAgainDormantMonths()).toBe(12);
    });
  });
});

// ============================================
// Sync-related queries
// ============================================

describe('sync-related queries', () => {
  describe('getGamesForPriceSync', () => {
    it('returns owned OR wishlisted games', () => {
      const g1 = seedGame(testDb, { steamAppId: 100, title: 'Owned Only' });
      const g2 = seedGame(testDb, { steamAppId: 200, title: 'Wishlisted Only' });
      const g3 = seedGame(testDb, { steamAppId: 300, title: 'Neither' });

      seedUserGame(testDb, g1, { isOwned: true, isWishlisted: false, isWatchlisted: true });
      seedUserGame(testDb, g2, { isOwned: false, isWishlisted: true });
      seedUserGame(testDb, g3, { isOwned: false, isWishlisted: false });

      const result = getGamesForPriceSync('default');
      const titles = result.map(g => g.title);
      // g1 is watchlisted, g2 is wishlisted — both should appear
      expect(titles).toContain('Owned Only');
      expect(titles).toContain('Wishlisted Only');
      expect(titles).not.toContain('Neither');
    });

    it('excludes unreleased games but keeps released and unknown-status games', () => {
      // ITAD reports preorder placeholders ($999) for unreleased games. We skip
      // them at the source. Games with NULL release status are still synced —
      // newly-tracked games may not have status until the release_check runs.
      const g1 = seedGame(testDb, { steamAppId: 100, title: 'Released' });
      const g2 = seedGame(testDb, { steamAppId: 200, title: 'Unreleased' });
      const g3 = seedGame(testDb, { steamAppId: 300, title: 'Unknown' });

      upsertGameFromSteam({ steamAppId: 100, title: 'Released', isReleased: true });
      upsertGameFromSteam({ steamAppId: 200, title: 'Unreleased', isReleased: false });
      // g3 keeps isReleased = null (unknown)

      seedUserGame(testDb, g1, { isWishlisted: true });
      seedUserGame(testDb, g2, { isWishlisted: true });
      seedUserGame(testDb, g3, { isWishlisted: true });

      const titles = getGamesForPriceSync('default').map(g => g.title);
      expect(titles).toContain('Released');
      expect(titles).toContain('Unknown');
      expect(titles).not.toContain('Unreleased');
    });
  });

  describe('countOwnedGames', () => {
    it('counts only owned games for the user', () => {
      const g1 = seedGame(testDb, { steamAppId: 100, title: 'Owned' });
      const g2 = seedGame(testDb, { steamAppId: 200, title: 'Wishlisted' });
      const g3 = seedGame(testDb, { steamAppId: 300, title: 'Owned 2' });
      seedUserGame(testDb, g1, { isOwned: true });
      seedUserGame(testDb, g2, { isOwned: false, isWishlisted: true });
      seedUserGame(testDb, g3, { isOwned: true });

      expect(countOwnedGames('default')).toBe(2);
    });

    it('returns 0 for a fresh library with no owned games', () => {
      const g1 = seedGame(testDb, { steamAppId: 100, title: 'Wishlisted' });
      seedUserGame(testDb, g1, { isOwned: false, isWishlisted: true });
      expect(countOwnedGames('default')).toBe(0);
    });
  });

  describe('reconcileOwnership', () => {
    it('unmarks a previously-owned game that is absent from the confirmed owned set', () => {
      const kept = seedGame(testDb, { steamAppId: 100, title: 'Still Owned' });
      const absent = seedGame(testDb, { steamAppId: 200, title: 'Refunded' });
      const keptId = seedUserGame(testDb, kept, { isOwned: true });
      const absentId = seedUserGame(testDb, absent, { isOwned: true });

      // Confirmed owned set from this sync contains only the kept game.
      const unmarked = reconcileOwnership([kept], 'default');

      expect(unmarked).toBe(1);
      const rows = testDb.select().from(schema.userGames).all();
      const keptRow = rows.find((r) => r.id === keptId);
      const absentRow = rows.find((r) => r.id === absentId);
      expect(keptRow?.isOwned).toBe(true); // present in the owned set → stays owned
      expect(absentRow?.isOwned).toBe(false); // absent → reconciled to unowned
    });

    it('does NOT unmark anything when the confirmed owned set is empty (transient-empty guard)', () => {
      const g1 = seedGame(testDb, { steamAppId: 100, title: 'Owned A' });
      const g2 = seedGame(testDb, { steamAppId: 200, title: 'Owned B' });
      seedUserGame(testDb, g1, { isOwned: true });
      seedUserGame(testDb, g2, { isOwned: true });

      // An empty set (a Steam hiccup returning []) must never wipe the library.
      const unmarked = reconcileOwnership([], 'default');

      expect(unmarked).toBe(0);
      expect(countOwnedGames('default')).toBe(2);
    });

    it('refuses to unmark more than half the library in one run (sanity cap)', () => {
      // 4 owned games; a (globally-wrong) confirmed set of just 1 would unown 3/4
      // = 75% > the 50% cap → the whole run is refused, nothing is unmarked.
      const kept = seedGame(testDb, { steamAppId: 100, title: 'Confirmed' });
      const a = seedGame(testDb, { steamAppId: 200, title: 'A' });
      const b = seedGame(testDb, { steamAppId: 300, title: 'B' });
      const c = seedGame(testDb, { steamAppId: 400, title: 'C' });
      seedUserGame(testDb, kept, { isOwned: true });
      seedUserGame(testDb, a, { isOwned: true });
      seedUserGame(testDb, b, { isOwned: true });
      seedUserGame(testDb, c, { isOwned: true });

      const unmarked = reconcileOwnership([kept], 'default');

      expect(unmarked).toBe(0);
      expect(countOwnedGames('default')).toBe(4); // library untouched
    });

    it('still unmarks at exactly the 50% boundary (cap is strictly greater-than)', () => {
      // 4 owned, confirmed set of 2 → unown 2/4 = 50%, which is NOT over the cap.
      const k1 = seedGame(testDb, { steamAppId: 100, title: 'K1' });
      const k2 = seedGame(testDb, { steamAppId: 200, title: 'K2' });
      const a = seedGame(testDb, { steamAppId: 300, title: 'A' });
      const b = seedGame(testDb, { steamAppId: 400, title: 'B' });
      seedUserGame(testDb, k1, { isOwned: true });
      seedUserGame(testDb, k2, { isOwned: true });
      seedUserGame(testDb, a, { isOwned: true });
      seedUserGame(testDb, b, { isOwned: true });

      const unmarked = reconcileOwnership([k1, k2], 'default');

      expect(unmarked).toBe(2);
      expect(countOwnedGames('default')).toBe(2);
    });

    it('scopes reconciliation to the given user', () => {
      seedUser(testDb, { id: 'other' });
      const mine = seedGame(testDb, { steamAppId: 100, title: 'Mine' });
      const theirs = seedGame(testDb, { steamAppId: 200, title: 'Theirs' });
      seedUserGame(testDb, mine, { isOwned: true, userId: 'default' });
      seedUserGame(testDb, theirs, { isOwned: true, userId: 'other' });

      // 'default' synced an owned set that includes none of their games — the
      // other user's ownership must be untouched.
      reconcileOwnership([mine], 'default');

      expect(countOwnedGames('default')).toBe(1);
      expect(countOwnedGames('other')).toBe(1);
    });
  });

  describe('getGamesByIdsForPriceFetch', () => {
    it('returns the given games regardless of wishlist/watchlist status', () => {
      const g1 = seedGame(testDb, { steamAppId: 100, title: 'Owned Only' });
      const g2 = seedGame(testDb, { steamAppId: 200, title: 'Skipped' });
      seedUserGame(testDb, g1, { isOwned: true, isWishlisted: false, isWatchlisted: false });
      seedUserGame(testDb, g2, { isOwned: true });

      const result = getGamesByIdsForPriceFetch([g1]);
      const titles = result.map((g) => g.title);
      expect(titles).toContain('Owned Only');
      expect(titles).not.toContain('Skipped');
    });

    it('returns an empty array for an empty id list', () => {
      expect(getGamesByIdsForPriceFetch([])).toEqual([]);
    });

    it('excludes unreleased games (ITAD preorder-placeholder guard)', () => {
      const g1 = seedGame(testDb, { steamAppId: 100, title: 'Released' });
      const g2 = seedGame(testDb, { steamAppId: 200, title: 'Unreleased' });
      upsertGameFromSteam({ steamAppId: 100, title: 'Released', isReleased: true });
      upsertGameFromSteam({ steamAppId: 200, title: 'Unreleased', isReleased: false });
      seedUserGame(testDb, g1, { isOwned: true });
      seedUserGame(testDb, g2, { isOwned: true });

      const titles = getGamesByIdsForPriceFetch([g1, g2]).map((g) => g.title);
      expect(titles).toContain('Released');
      expect(titles).not.toContain('Unreleased');
    });
  });

  describe('getRecentSyncStats', () => {
    it('returns only matching source logs', () => {
      const log1 = createSyncLog('steam_library');
      completeSyncLog(log1, 'success', 10);
      const log2 = createSyncLog('itad_prices');
      completeSyncLog(log2, 'success', 20);
      const log3 = createSyncLog('steam_library');
      completeSyncLog(log3, 'error', 0, 'Failed');

      const stats = getRecentSyncStats('steam_library');
      expect(stats).toHaveLength(2);
      expect(stats.every(s => s.source === 'steam_library')).toBe(true);
    });
  });

  describe('getLastSuccessfulSyncBySource', () => {
    it('returns map of source to completedAt', () => {
      const log1 = createSyncLog('steam_library');
      completeSyncLog(log1, 'success', 10);
      const log2 = createSyncLog('itad_prices');
      completeSyncLog(log2, 'success', 20);
      const log3 = createSyncLog('hltb_enrichment');
      completeSyncLog(log3, 'error', 0, 'Failed');

      const result = getLastSuccessfulSyncBySource();
      expect(result).toHaveProperty('steam_library');
      expect(result).toHaveProperty('itad_prices');
      expect(result).not.toHaveProperty('hltb_enrichment');
    });
  });

  describe('getFirstUserId', () => {
    it('returns user ID when user exists', () => {
      seedUser(testDb, { id: 'user-abc', name: 'Alice', email: 'alice@example.com' });
      expect(getFirstUserId()).toBe('user-abc');
    });

    it('throws when no users exist', () => {
      expect(() => getFirstUserId()).toThrow('No users found');
    });
  });
});

// ============================================
// Release queries
// ============================================

describe('release queries', () => {
  describe('getUnreleasedCount', () => {
    it('returns correct count of unreleased wishlisted games', () => {
      const g1 = seedGame(testDb, { steamAppId: 100, title: 'Unreleased A' });
      const g2 = seedGame(testDb, { steamAppId: 200, title: 'Released B' });
      const g3 = seedGame(testDb, { steamAppId: 300, title: 'Unreleased C' });

      // g1: wishlisted, isReleased = false
      upsertGameFromSteam({ steamAppId: 100, title: 'Unreleased A', isReleased: false });
      seedUserGame(testDb, g1, { isWishlisted: true });

      // g2: wishlisted, isReleased = true
      upsertGameFromSteam({ steamAppId: 200, title: 'Released B', isReleased: true });
      seedUserGame(testDb, g2, { isWishlisted: true });

      // g3: wishlisted, isReleased = null (unknown)
      seedUserGame(testDb, g3, { isWishlisted: true });

      const count = getUnreleasedCount('default');
      // g1 (false) + g3 (null) = 2
      expect(count).toBe(2);
    });
  });

  describe('getGamesForReleaseCheck', () => {
    it('re-syncs an owned game only when isReleased is explicitly stale-false, never when NULL/unresolved (AZ14 cross-state regression)', () => {
      // The WHERE clause used to scope to `userGames.isWishlisted = true`
      // only. An OWNED (not wishlisted) game whose `isReleased` flag went
      // stale-false was silently skipped forever — never re-synced, never
      // corrected, wrongly stuck in "None".
      //
      // Simply admitting all owned games would be too broad: library.ts's sync
      // never populates isReleased, so NULL is the steady-state for most owned
      // games, not a staleness signal. The owned leg must therefore require
      // isReleased = false explicitly — NULL stays excluded.
      //
      // The watchlist leg has the same isReleased = false gate: the price
      // check leaves those games out until this check marks them released, and
      // it already covers watchlisted games with a NULL status.
      //
      // This test seeds every relevant (isOwned, isWishlisted, isWatchlisted,
      // isReleased) combination and asserts the exact literal set of titles
      // returned.

      // Owned only, isReleased = false — the stale release-status regression: must
      // be included.
      const ownedStaleFalse = seedGame(testDb, { steamAppId: 100, title: 'Owned Stale-False', isReleased: false });
      seedUserGame(testDb, ownedStaleFalse, { isOwned: true, isWishlisted: false });

      // Owned only, isReleased = NULL (unresolved/never synced by library.ts)
      // — must stay EXCLUDED. Missing release status alone does not mean the
      // game was previously known to be unreleased.
      const ownedUnknown = seedGame(testDb, { steamAppId: 150, title: 'Owned Unknown' });
      seedUserGame(testDb, ownedUnknown, { isOwned: true, isWishlisted: false });

      // Wishlisted only, isReleased = false — pre-existing behavior, must
      // still work.
      const wishlistedStaleFalse = seedGame(testDb, { steamAppId: 200, title: 'Wishlisted Stale-False', isReleased: false });
      seedUserGame(testDb, wishlistedStaleFalse, { isOwned: false, isWishlisted: true });

      // Wishlisted only, isReleased = NULL — pre-existing behavior, must
      // still work: unlike the owned leg, the wishlisted leg has no
      // isReleased = false gate. The wishlist sync sets isReleased when it
      // imports a game, so NULL there means "not yet synced," not
      // "steady-state noise."
      const wishlistedUnknown = seedGame(testDb, { steamAppId: 250, title: 'Wishlisted Unknown' });
      seedUserGame(testDb, wishlistedUnknown, { isOwned: false, isWishlisted: true });

      // Owned, but already released — must be excluded regardless of tracking.
      const ownedReleased = seedGame(testDb, { steamAppId: 400, title: 'Owned Released', isReleased: true });
      seedUserGame(testDb, ownedReleased, { isOwned: true, isWishlisted: false });

      // Watchlist only, isReleased = false — must be included, or the game is
      // never found released and never priced.
      const watchlistOnly = seedGame(testDb, { steamAppId: 500, title: 'Watchlist Only Unreleased', isReleased: false });
      seedUserGame(testDb, watchlistOnly, { isOwned: false, isWishlisted: false, isWatchlisted: true });

      // Watchlist only, isReleased = NULL — must stay EXCLUDED: the price check
      // already covers it.
      const watchlistUnknown = seedGame(testDb, { steamAppId: 510, title: 'Watchlist Only Unknown' });
      seedUserGame(testDb, watchlistUnknown, { isOwned: false, isWishlisted: false, isWatchlisted: true });

      // Watchlist only, already released — nothing left to check.
      const watchlistReleased = seedGame(testDb, { steamAppId: 520, title: 'Watchlist Only Released', isReleased: true });
      seedUserGame(testDb, watchlistReleased, { isOwned: false, isWishlisted: false, isWatchlisted: true });

      // On no list at all — must stay excluded even though isReleased is false.
      const untracked = seedGame(testDb, { steamAppId: 530, title: 'Untracked Unreleased', isReleased: false });
      seedUserGame(testDb, untracked, { isOwned: false, isWishlisted: false, isWatchlisted: false });

      // Two different users tracking the same wishlisted+unreleased game —
      // the join produces two user_games rows for one game, so this is a
      // genuine (not merely structural) selectDistinct dedup case: swapping
      // selectDistinct for select on the query would make this game appear
      // twice in the result and fail the exact-array assertion below.
      const multiUserWishlisted = seedGame(testDb, { steamAppId: 600, title: 'Multi-User Wishlisted Unreleased', isReleased: false });
      seedUserGame(testDb, multiUserWishlisted, { userId: 'userAlpha', isOwned: false, isWishlisted: true });
      seedUserGame(testDb, multiUserWishlisted, { userId: 'userBeta', isOwned: false, isWishlisted: true });

      const titles = getGamesForReleaseCheck().map((g) => g.title).sort();

      expect(titles).toEqual(
        [
          'Owned Stale-False',
          'Wishlisted Stale-False',
          'Wishlisted Unknown',
          'Watchlist Only Unreleased',
          'Multi-User Wishlisted Unreleased',
        ].sort()
      );
    });

    it('hands a watchlist-only game to the price check once it is marked released', () => {
      const gameId = seedGame(testDb, { steamAppId: 100, title: 'Watched Launch', isReleased: false });
      seedUserGame(testDb, gameId, { isOwned: false, isWishlisted: false, isWatchlisted: true });

      expect(getGamesForReleaseCheck().map((g) => g.id)).toEqual([gameId]);
      expect(getGamesForPriceSync('default')).toEqual([]);

      updateReleaseStatus(gameId, { isReleased: true, releaseDate: 'Mar 15, 2026' });

      expect(getGamesForReleaseCheck()).toEqual([]);
      expect(getGamesForPriceSync('default').map((g) => g.id)).toEqual([gameId]);
    });
  });

  describe('markGameAsReleased', () => {
    it('sets isReleased to true', () => {
      const gameId = seedGame(testDb, { steamAppId: 100, title: 'Upcoming Game' });
      seedUserGame(testDb, gameId, { isWishlisted: true });

      // Initially not released
      const before = getEnrichedGameById(gameId, 'default');
      expect(before?.isReleased).toBeFalsy();

      markGameAsReleased(gameId);

      const after = getEnrichedGameById(gameId, 'default');
      expect(after?.isReleased).toBe(true);
    });
  });

  describe('updateReleaseStatus', () => {
    it('refreshes releaseDate string for an unreleased game', () => {
      // Repro of the Moonlight Peaks case: Steam tightened the date from
      // "later in 2026" to a concrete day, but the existing release check
      // never wrote the new string back.
      const gameId = seedGame(testDb, { steamAppId: 100, title: 'Moonlight Peaks' });
      upsertGameFromSteam({ steamAppId: 100, title: 'Moonlight Peaks', releaseDate: 'later in 2026', isReleased: false });
      seedUserGame(testDb, gameId, { isWishlisted: true });

      updateReleaseStatus(gameId, { isReleased: false, releaseDate: 'Jul 7, 2026' });

      const after = getEnrichedGameById(gameId, 'default');
      expect(after?.releaseDate).toBe('Jul 7, 2026');
      expect(after?.isReleased).toBeFalsy();
    });

    it('flips isReleased to true and updates the date on launch', () => {
      const gameId = seedGame(testDb, { steamAppId: 100, title: 'Launching Game' });
      upsertGameFromSteam({ steamAppId: 100, title: 'Launching Game', releaseDate: 'Coming Soon', isReleased: false });
      seedUserGame(testDb, gameId, { isWishlisted: true });

      updateReleaseStatus(gameId, { isReleased: true, releaseDate: 'Mar 15, 2026' });

      const after = getEnrichedGameById(gameId, 'default');
      expect(after?.isReleased).toBe(true);
      expect(after?.releaseDate).toBe('Mar 15, 2026');
    });

    it('never flips isReleased back to false', () => {
      // Guard: we only ever transition to released — never un-release a game.
      const gameId = seedGame(testDb, { steamAppId: 100, title: 'Released Game' });
      upsertGameFromSteam({ steamAppId: 100, title: 'Released Game', isReleased: true });
      seedUserGame(testDb, gameId, { isWishlisted: true });

      updateReleaseStatus(gameId, { isReleased: false, releaseDate: 'Jul 7, 2026' });

      const after = getEnrichedGameById(gameId, 'default');
      expect(after?.isReleased).toBe(true);
    });

    it('does not overwrite a known release date with an empty string', () => {
      // Guard against Steam blips returning { coming_soon: true, date: "" } —
      // the previously-known good string must survive.
      const gameId = seedGame(testDb, { steamAppId: 100, title: 'Moonlight Peaks' });
      upsertGameFromSteam({ steamAppId: 100, title: 'Moonlight Peaks', releaseDate: 'Jul 7, 2026', isReleased: false });
      seedUserGame(testDb, gameId, { isWishlisted: true });

      updateReleaseStatus(gameId, { isReleased: false, releaseDate: '' });

      const after = getEnrichedGameById(gameId, 'default');
      expect(after?.releaseDate).toBe('Jul 7, 2026');
    });
  });
});

// ============================================
// Metadata Refresh
// ============================================

describe('getGamesForMetadataRefresh', () => {
  it('orders NULL metadataLastUpdated first, then oldest-first', () => {
    const fresh = seedGame(testDb, { steamAppId: 1, title: 'Fresh', metadataLastUpdated: '2026-05-25T00:00:00.000Z' });
    const old = seedGame(testDb, { steamAppId: 2, title: 'Old', metadataLastUpdated: '2026-01-01T00:00:00.000Z' });
    const never = seedGame(testDb, { steamAppId: 3, title: 'Never' });
    seedUserGame(testDb, fresh, { isWishlisted: true });
    seedUserGame(testDb, old, { isWishlisted: true });
    seedUserGame(testDb, never, { isWishlisted: true });

    const result = getGamesForMetadataRefresh('default', 10);

    expect(result.map((g) => g.title)).toEqual(['Never', 'Old', 'Fresh']);
  });

  it('only returns wishlisted or owned games (not watchlist-only)', () => {
    const wishlisted = seedGame(testDb, { steamAppId: 1, title: 'Wishlisted' });
    const owned = seedGame(testDb, { steamAppId: 2, title: 'Owned' });
    const watchlistOnly = seedGame(testDb, { steamAppId: 3, title: 'Watchlist-only' });
    seedUserGame(testDb, wishlisted, { isWishlisted: true });
    seedUserGame(testDb, owned, { isOwned: true });
    seedUserGame(testDb, watchlistOnly, { isWatchlisted: true });

    const result = getGamesForMetadataRefresh('default', 10);

    expect(result.map((g) => g.title).sort()).toEqual(['Owned', 'Wishlisted']);
  });

  it('respects the batch size', () => {
    for (let i = 1; i <= 5; i++) {
      const id = seedGame(testDb, { steamAppId: i, title: `G${i}` });
      seedUserGame(testDb, id, { isWishlisted: true });
    }

    expect(getGamesForMetadataRefresh('default', 3)).toHaveLength(3);
  });

  it('scopes results to the requested user', () => {
    seedUser(testDb, { id: 'alice', email: 'a@example.com' });
    seedUser(testDb, { id: 'bob', email: 'b@example.com' });
    const aliceGame = seedGame(testDb, { steamAppId: 1, title: 'Alice Game' });
    const bobGame = seedGame(testDb, { steamAppId: 2, title: 'Bob Game' });
    seedUserGame(testDb, aliceGame, { userId: 'alice', isWishlisted: true });
    seedUserGame(testDb, bobGame, { userId: 'bob', isWishlisted: true });

    const result = getGamesForMetadataRefresh('alice', 10);

    expect(result.map((g) => g.title)).toEqual(['Alice Game']);
  });
});

describe('updateGameMetadata', () => {
  function readGame(gameId: number) {
    return testDb.select().from(schema.games).where(eq(schema.games.id, gameId)).get();
  }

  it('always stamps metadataLastUpdated', () => {
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Stamped' });

    updateGameMetadata(gameId, {});

    const after = readGame(gameId);
    expect(after?.metadataLastUpdated).toBeTruthy();
    expect(() => new Date(after!.metadataLastUpdated!).toISOString()).not.toThrow();
  });

  it('writes review fields and isEarlyAccess', () => {
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Early Access Game' });

    updateGameMetadata(gameId, {
      isEarlyAccess: true,
      reviewScore: 85,
      reviewCount: 1234,
      reviewDescription: 'Very Positive',
    });

    const after = readGame(gameId);
    expect(after?.isEarlyAccess).toBe(true);
    expect(after?.reviewScore).toBe(85);
    expect(after?.reviewCount).toBe(1234);
    expect(after?.reviewDescription).toBe('Very Positive');
  });

  it('flips isEarlyAccess from true to false (EA graduation path)', () => {
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Graduating', isEarlyAccess: true });

    updateGameMetadata(gameId, { isEarlyAccess: false });

    expect(getEarlyAccessSnapshot(gameId)).toBe(false);
  });

  it('does not overwrite a known release date with an empty string', () => {
    // Same guard as updateReleaseStatus — a Steam blip returning "" must not
    // wipe a previously-known good date.
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Moonlight Peaks' });
    upsertGameFromSteam({ steamAppId: 1, title: 'Moonlight Peaks', releaseDate: 'Jul 7, 2026', isReleased: false });

    updateGameMetadata(gameId, { releaseDate: '' });

    const after = getEnrichedGameById(gameId, 'default');
    expect(after?.releaseDate).toBe('Jul 7, 2026');
  });

  it('never flips isReleased back to false', () => {
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Released' });
    upsertGameFromSteam({ steamAppId: 1, title: 'Released', isReleased: true });

    updateGameMetadata(gameId, { isReleased: false });

    const after = getEnrichedGameById(gameId, 'default');
    expect(after?.isReleased).toBe(true);
  });
});

describe('getEarlyAccessSnapshot', () => {
  it('returns the current isEarlyAccess value', () => {
    const ea = seedGame(testDb, { steamAppId: 1, title: 'EA', isEarlyAccess: true });
    const released = seedGame(testDb, { steamAppId: 2, title: 'Released', isEarlyAccess: false });
    const unknown = seedGame(testDb, { steamAppId: 3, title: 'Unknown' });

    expect(getEarlyAccessSnapshot(ea)).toBe(true);
    expect(getEarlyAccessSnapshot(released)).toBe(false);
    expect(getEarlyAccessSnapshot(unknown)).toBeNull();
  });

  it('returns null for a missing game', () => {
    expect(getEarlyAccessSnapshot(99999)).toBeNull();
  });
});

// ============================================
// Additional getEnrichedGames filters
// ============================================

describe('additional getEnrichedGames filters', () => {
  beforeEach(() => {
    const g1 = seedGame(testDb, { steamAppId: 100, title: 'On Sale Game' });
    const g2 = seedGame(testDb, { steamAppId: 200, title: 'Full Price Game' });
    const g3 = seedGame(testDb, { steamAppId: 300, title: 'Cheap Game' });

    seedUserGame(testDb, g1, { isOwned: true, personalInterest: 5 });
    seedUserGame(testDb, g2, { isOwned: true, personalInterest: 2 });
    seedUserGame(testDb, g3, { isOwned: true, personalInterest: 4 });

    // g1: discounted
    seedPriceSnapshot(testDb, g1, { priceCurrent: 9.99, priceRegular: 19.99, discountPercent: 50 });
    // g2: no discount
    seedPriceSnapshot(testDb, g2, { priceCurrent: 59.99, priceRegular: 59.99, discountPercent: 0 });
    // g3: small discount, cheap price
    seedPriceSnapshot(testDb, g3, { priceCurrent: 2.99, priceRegular: 4.99, discountPercent: 40 });
  });

  it('onSale: true only returns games with discountPercent > 0', () => {
    const result = getEnrichedGames({ onSale: true }, undefined, undefined, 'default');
    expect(result.games).toHaveLength(2);
    const titles = result.games.map(g => g.title);
    expect(titles).toContain('On Sale Game');
    expect(titles).toContain('Cheap Game');
    expect(titles).not.toContain('Full Price Game');
  });

  it('maxPrice only returns games at or below price', () => {
    const result = getEnrichedGames({ maxPrice: 5.00 }, undefined, undefined, 'default');
    expect(result.games).toHaveLength(1);
    expect(result.games[0].title).toBe('Cheap Game');
  });

  it('minInterest only returns games with personalInterest >= threshold', () => {
    const result = getEnrichedGames({ minInterest: 4 }, undefined, undefined, 'default');
    expect(result.games).toHaveLength(2);
    const titles = result.games.map(g => g.title);
    expect(titles).toContain('On Sale Game');
    expect(titles).toContain('Cheap Game');
    expect(titles).not.toContain('Full Price Game');
  });
});

describe('getEnrichedGames earlyAccess filter', () => {
  beforeEach(() => {
    const ea = seedGame(testDb, { steamAppId: 100, title: 'EA Game', isEarlyAccess: true });
    const released = seedGame(testDb, { steamAppId: 200, title: 'Released Game', isEarlyAccess: false });
    const unknown = seedGame(testDb, { steamAppId: 300, title: 'Unknown Game' });

    seedUserGame(testDb, ea, { isOwned: true });
    seedUserGame(testDb, released, { isOwned: true });
    seedUserGame(testDb, unknown, { isOwned: true });
  });

  it('earlyAccess=true returns only games with isEarlyAccess=true', () => {
    const result = getEnrichedGames({ earlyAccess: true }, undefined, undefined, 'default');
    expect(result.games).toHaveLength(1);
    expect(result.games[0].title).toBe('EA Game');
  });

  it('earlyAccess=false returns games with isEarlyAccess=false OR NULL', () => {
    const result = getEnrichedGames({ earlyAccess: false }, undefined, undefined, 'default');
    expect(result.games).toHaveLength(2);
    const titles = result.games.map(g => g.title).sort();
    expect(titles).toEqual(['Released Game', 'Unknown Game']);
  });

  it('earlyAccess=undefined returns all games', () => {
    const result = getEnrichedGames({}, undefined, undefined, 'default');
    expect(result.games).toHaveLength(3);
  });

  it('exposes isEarlyAccess on returned rows', () => {
    const result = getEnrichedGames({}, undefined, undefined, 'default');
    const byTitle = new Map(result.games.map(g => [g.title, g]));
    expect(byTitle.get('EA Game')?.isEarlyAccess).toBe(true);
    expect(byTitle.get('Released Game')?.isEarlyAccess).toBe(false);
    expect(byTitle.get('Unknown Game')?.isEarlyAccess).toBeUndefined();
  });
});

// ============================================
// getAutoAlertCandidates (auto-alert gating query)
// ============================================

describe('getAutoAlertCandidates', () => {
  // Fixture snapshots are dated May 2026; read them as current then.
  const AS_OF = new Date('2026-05-16T00:00:00Z');
  // Seed a fully-qualifying candidate: wishlisted, released, ATL, deal_score 90.
  function seedCandidate(
    opts: {
      title: string;
      steamAppId: number;
      userId?: string;
      isWishlisted?: boolean;
      isReleased?: boolean;
      autoAlertDisabled?: boolean;
      dealScore?: number;
      priceCurrent?: number;
      isHistoricalLow?: boolean;
      snapshotDate?: string;
      historicalLowPrice?: number;
    },
  ): number {
    const gameId = seedGame(testDb, {
      steamAppId: opts.steamAppId,
      title: opts.title,
      isReleased: opts.isReleased ?? true,
    });
    seedUserGame(testDb, gameId, {
      userId: opts.userId ?? 'default',
      isWishlisted: opts.isWishlisted ?? true,
      autoAlertDisabled: opts.autoAlertDisabled ?? false,
    });
    seedPriceSnapshot(testDb, gameId, {
      isHistoricalLow: opts.isHistoricalLow ?? true,
      dealScore: opts.dealScore ?? 90,
      priceCurrent: opts.priceCurrent ?? 9.99,
      historicalLowPrice: opts.historicalLowPrice ?? 9.99,
      snapshotDate: opts.snapshotDate ?? '2026-05-15',
    });
    return gameId;
  }

  it('(a) surfaces only wishlisted, released, non-disabled games at historical low', () => {
    seedCandidate({ title: 'Qualifies', steamAppId: 1 });
    // not wishlisted
    seedCandidate({ title: 'Not Wishlisted', steamAppId: 2, isWishlisted: false });
    // unreleased
    seedCandidate({ title: 'Unreleased', steamAppId: 3, isReleased: false });
    // not at historical low
    seedCandidate({ title: 'Not ATL', steamAppId: 4, isHistoricalLow: false });

    const candidates = getAutoAlertCandidates('default', 50, AS_OF);
    expect(candidates.map((c) => c.title)).toEqual(['Qualifies']);
  });

  it('(b) respects minDealScore, but price_current = 0 (free) bypasses it', () => {
    seedCandidate({ title: 'Below Threshold', steamAppId: 1, dealScore: 40 });
    seedCandidate({ title: 'Free Game', steamAppId: 2, dealScore: 10, priceCurrent: 0 });
    seedCandidate({ title: 'Above Threshold', steamAppId: 3, dealScore: 80 });

    const candidates = getAutoAlertCandidates('default', 70, AS_OF);
    expect(candidates.map((c) => c.title).sort()).toEqual(['Above Threshold', 'Free Game']);
  });

  it('(c) excludes games that have an active price alert', () => {
    const withAlert = seedCandidate({ title: 'Has Manual Alert', steamAppId: 1 });
    seedPriceAlert(testDb, withAlert, { userId: 'default' });
    seedCandidate({ title: 'No Alert', steamAppId: 2 });

    const candidates = getAutoAlertCandidates('default', 50, AS_OF);
    expect(candidates.map((c) => c.title)).toEqual(['No Alert']);
  });

  it('(c) the NOT EXISTS guard is scoped per-user — another user\'s alert does not exclude', () => {
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Shared Game', isReleased: true });
    seedUserGame(testDb, gameId, { userId: 'default', isWishlisted: true });
    seedPriceSnapshot(testDb, gameId, { isHistoricalLow: true, dealScore: 90 });
    // A different user holds an alert for the same game.
    seedPriceAlert(testDb, gameId, { userId: 'other-user' });

    const candidates = getAutoAlertCandidates('default', 50);
    expect(candidates.map((c) => c.title)).toEqual(['Shared Game']);
  });

  it('is a candidate again after unwatch deactivates its alert', () => {
    const gameId = seedCandidate({
      title: 'Unwatched Deal',
      steamAppId: 11,
      dealScore: 80,
    });
    // Wishlisted, released, at its low, deal score over the minimum.
    expect(getAutoAlertCandidates('default', 50, AS_OF).map((c) => c.title)).toEqual(['Unwatched Deal']);

    testDb
      .update(schema.userGames)
      .set({ isWatchlisted: true })
      .where(eq(schema.userGames.gameId, gameId))
      .run();
    seedPriceAlert(testDb, gameId, { userId: 'default', isActive: true });
    expect(getAutoAlertCandidates('default', 50, AS_OF)).toEqual([]);

    // Real unwatch path: updateUserGame → setPriceAlertActive(gameId, userId, false).
    expect(updateUserGame(gameId, { isWatchlisted: false }, 'default')).toBe(true);
    expect(getPriceAlertForGame(gameId, 'default')?.isActive).toBe(false);
    expect(getAutoAlertCandidates('default', 50, AS_OF).map((c) => c.title)).toEqual(['Unwatched Deal']);
  });

  it('(d) treats auto_alert_disabled = NULL as enabled', () => {
    const gameId = seedCandidate({ title: 'Null Flag', steamAppId: 1 });
    testDb.run(sql`UPDATE user_games SET auto_alert_disabled = NULL WHERE game_id = ${gameId}`);
    // sanity: an explicitly-disabled game must NOT surface
    seedCandidate({ title: 'Disabled', steamAppId: 2, autoAlertDisabled: true });

    const candidates = getAutoAlertCandidates('default', 50, AS_OF);
    expect(candidates.map((c) => c.title)).toEqual(['Null Flag']);
  });

  it('(e) prevHistoricalLowPrice resolves to the immediately-prior snapshot', () => {
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Two Snapshots', isReleased: true });
    seedUserGame(testDb, gameId, { userId: 'default', isWishlisted: true });
    // Earlier snapshot: ATL was 19.99
    seedPriceSnapshot(testDb, gameId, {
      snapshotDate: '2026-05-01',
      historicalLowPrice: 19.99,
      dealScore: 60,
      isHistoricalLow: true,
    });
    // Latest snapshot: ATL dropped to 9.99 — this is the candidate row
    seedPriceSnapshot(testDb, gameId, {
      snapshotDate: '2026-05-02',
      historicalLowPrice: 9.99,
      dealScore: 90,
      isHistoricalLow: true,
    });

    const candidates = getAutoAlertCandidates('default', 50, new Date('2026-05-03T00:00:00Z'));
    expect(candidates).toHaveLength(1);
    expect(candidates[0].historicalLowPrice).toBe(9.99);
    expect(candidates[0].prevHistoricalLowPrice).toBe(19.99);
  });

  it('selects the shared latest-price row, not the higher deal_score', () => {
    const gameId = seedGame(testDb, { steamAppId: 1, title: 'Same-Day Tie', isReleased: true });
    seedUserGame(testDb, gameId, { userId: 'default', isWishlisted: true });
    seedPriceSnapshot(testDb, gameId, {
      snapshotDate: '2026-05-10',
      store: 'steam',
      priceCurrent: 4.99,
      dealScore: 95,
      isHistoricalLow: true,
      observedAt: '2026-05-10T01:00:00.000Z',
    });
    seedPriceSnapshot(testDb, gameId, {
      snapshotDate: '2026-05-10',
      store: 'gog',
      priceCurrent: 9.99,
      dealScore: 60,
      isHistoricalLow: true,
      observedAt: '2026-05-10T18:00:00.000Z',
    });

    const candidates = getAutoAlertCandidates('default', 50, new Date('2026-05-11T00:00:00Z'));
    expect(candidates).toHaveLength(1);
    expect(candidates[0].store).toBe('gog');
    expect(candidates[0].currentPrice).toBe(9.99);
    expect(candidates[0].dealScore).toBe(60);
  });

  it('scopes candidates to the requested user', () => {
    seedCandidate({ title: 'Mine', steamAppId: 1, userId: 'default' });
    seedCandidate({ title: 'Theirs', steamAppId: 2, userId: 'other-user' });

    const candidates = getAutoAlertCandidates('default', 50, AS_OF);
    expect(candidates.map((c) => c.title)).toEqual(['Mine']);
  });
});

// ============================================
// cascadePurchaseCleanup + getPreOwnershipState (ownership transition)
// ============================================

describe('cascadePurchaseCleanup', () => {
  it('deactivates alerts, clears wishlist flags, and stamps wishlistRemovedAt for the passed games only', () => {
    const g1 = seedGame(testDb, { steamAppId: 1, title: 'Bought' });
    const g2 = seedGame(testDb, { steamAppId: 2, title: 'Still Wishlisted' });
    const g3 = seedGame(testDb, { steamAppId: 3, title: 'Other User Game' });

    seedUserGame(testDb, g1, { userId: 'userA', isWishlisted: true, isWatchlisted: true });
    seedUserGame(testDb, g2, { userId: 'userA', isWishlisted: true });
    seedUserGame(testDb, g3, { userId: 'userB', isWishlisted: true });
    seedPriceAlert(testDb, g1, { userId: 'userA', isActive: true });
    seedPriceAlert(testDb, g2, { userId: 'userA', isActive: true });
    seedPriceAlert(testDb, g3, { userId: 'userB', isActive: true });

    cascadePurchaseCleanup([g1], 'userA');

    const rows = testDb.select().from(schema.userGames).all();
    const byGame = new Map(rows.map((r) => [r.gameId, r]));
    // g1 cleaned up
    expect(byGame.get(g1)?.isWishlisted).toBe(false);
    expect(byGame.get(g1)?.isWatchlisted).toBe(false);
    expect(byGame.get(g1)?.wishlistRemovedAt).not.toBeNull();
    // g2 (same user, not passed) untouched
    expect(byGame.get(g2)?.isWishlisted).toBe(true);
    expect(byGame.get(g2)?.wishlistRemovedAt).toBeNull();
    // g3 (other user) untouched
    expect(byGame.get(g3)?.isWishlisted).toBe(true);

    const alerts = testDb.select().from(schema.priceAlerts).all();
    const alertByGame = new Map(alerts.map((a) => [a.gameId, a]));
    expect(alertByGame.get(g1)?.isActive).toBe(false); // deactivated
    expect(alertByGame.get(g2)?.isActive).toBe(true); // untouched
    expect(alertByGame.get(g3)?.isActive).toBe(true); // other user untouched
  });

  it('clears wishlistedLocally on the purchased games', () => {
    const g1 = seedGame(testDb, { steamAppId: 1, title: 'Hoard-only then bought' });
    seedUserGame(testDb, g1, { userId: 'userA', isWishlisted: true, wishlistedLocally: true });

    cascadePurchaseCleanup([g1], 'userA');

    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, g1)).get();
    expect(row?.isWishlisted).toBe(false);
    expect(row?.wishlistedLocally).toBe(false);
  });

  it('scopes by userId — another user\'s row for the SAME game is untouched', () => {
    const shared = seedGame(testDb, { steamAppId: 1, title: 'Shared Game' });
    // Both users hold the same game wishlisted, each with an active alert.
    seedUserGame(testDb, shared, { userId: 'userA', isWishlisted: true });
    seedUserGame(testDb, shared, { userId: 'userB', isWishlisted: true });
    seedPriceAlert(testDb, shared, { userId: 'userA', isActive: true });
    seedPriceAlert(testDb, shared, { userId: 'userB', isActive: true });

    cascadePurchaseCleanup([shared], 'userA');

    const rows = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, shared)).all();
    const byUser = new Map(rows.map((r) => [r.userId, r]));
    // userA bought it → cleaned up
    expect(byUser.get('userA')?.isWishlisted).toBe(false);
    expect(byUser.get('userA')?.wishlistRemovedAt).not.toBeNull();
    // userB still wants it → must be left alone (would break if userId filter dropped)
    expect(byUser.get('userB')?.isWishlisted).toBe(true);
    expect(byUser.get('userB')?.wishlistRemovedAt).toBeNull();

    const alerts = testDb.select().from(schema.priceAlerts).where(eq(schema.priceAlerts.gameId, shared)).all();
    const alertByUser = new Map(alerts.map((a) => [a.userId, a]));
    expect(alertByUser.get('userA')?.isActive).toBe(false);
    expect(alertByUser.get('userB')?.isActive).toBe(true);
  });

  it('is a no-op for an empty gameIds array', () => {
    const g1 = seedGame(testDb, { steamAppId: 1, title: 'Untouched' });
    seedUserGame(testDb, g1, { userId: 'userA', isWishlisted: true });
    seedPriceAlert(testDb, g1, { userId: 'userA', isActive: true });

    cascadePurchaseCleanup([], 'userA');

    const row = testDb.select().from(schema.userGames).where(eq(schema.userGames.gameId, g1)).get();
    expect(row?.isWishlisted).toBe(true);
    expect(row?.wishlistRemovedAt).toBeNull();
  });
});

describe('getPreOwnershipState', () => {
  it('reports wasOwned from is_owned and wasWishlisted only when not yet removed', () => {
    const owned = seedGame(testDb, { steamAppId: 1, title: 'Owned' });
    const wishlisted = seedGame(testDb, { steamAppId: 2, title: 'Wishlisted' });
    const removed = seedGame(testDb, { steamAppId: 3, title: 'Removed Wishlist' });

    seedUserGame(testDb, owned, { userId: 'userA', isOwned: true, isWishlisted: false });
    seedUserGame(testDb, wishlisted, { userId: 'userA', isWishlisted: true });
    seedUserGame(testDb, removed, {
      userId: 'userA',
      isWishlisted: true,
      wishlistRemovedAt: '2026-01-01T00:00:00.000Z',
    });

    const state = getPreOwnershipState([owned, wishlisted, removed], 'userA');
    const byGame = new Map(state.map((s) => [s.gameId, s]));
    expect(byGame.get(owned)).toMatchObject({ wasOwned: true, wasWishlisted: false });
    expect(byGame.get(wishlisted)).toMatchObject({ wasOwned: false, wasWishlisted: true });
    // currently wishlisted but already removed → not counted as wishlisted
    expect(byGame.get(removed)).toMatchObject({ wasOwned: false, wasWishlisted: false });
  });

  it('returns an empty array for empty input', () => {
    expect(getPreOwnershipState([], 'userA')).toEqual([]);
  });

  it('scopes by userId', () => {
    const g1 = seedGame(testDb, { steamAppId: 1, title: 'A Game' });
    seedUserGame(testDb, g1, { userId: 'userA', isOwned: true });
    seedUserGame(testDb, g1, { userId: 'userB', isWishlisted: true });

    const state = getPreOwnershipState([g1], 'userB');
    expect(state).toHaveLength(1);
    expect(state[0]).toMatchObject({ wasOwned: false, wasWishlisted: true });
  });
});

// ============================================
// getGamesForTriage (four-way view selector)
// ============================================

describe('getGamesForTriage', () => {
  beforeEach(() => {
    // owned + played + unrated → qualifies for 'value'
    const ownedPlayed = seedGame(testDb, { steamAppId: 1, title: 'Owned Played', hltbMain: 10 });
    seedUserGame(testDb, ownedPlayed, { isOwned: true, playtimeMinutes: 600 });
    // owned but never played, has hltb
    const ownedUnplayed = seedGame(testDb, { steamAppId: 2, title: 'Owned Unplayed', hltbMain: 5 });
    seedUserGame(testDb, ownedUnplayed, { isOwned: true, playtimeMinutes: 0 });
    // wishlisted, missing hltb
    const wishlistedNoHltb = seedGame(testDb, { steamAppId: 3, title: 'Wishlisted NoHLTB' });
    seedUserGame(testDb, wishlistedNoHltb, { isWishlisted: true });
    // ignored — must never surface
    const ignored = seedGame(testDb, { steamAppId: 4, title: 'Ignored', hltbMain: 8 });
    seedUserGame(testDb, ignored, { isOwned: true, isIgnored: true, playtimeMinutes: 300 });
  });

  it('view=library returns owned games (excluding ignored)', () => {
    const titles = getGamesForTriage('library', 'default').map((g) => g.title).sort();
    expect(titles).toEqual(['Owned Played', 'Owned Unplayed']);
  });

  it('view=wishlist returns wishlisted games', () => {
    const titles = getGamesForTriage('wishlist', 'default').map((g) => g.title);
    expect(titles).toEqual(['Wishlisted NoHLTB']);
  });

  it('view=missing-hltb returns games with null hltb_main', () => {
    const titles = getGamesForTriage('missing-hltb', 'default').map((g) => g.title);
    expect(titles).toEqual(['Wishlisted NoHLTB']);
  });

  it('view=value returns owned + played + unrated games only, Done (ignored) ones included', () => {
    const titles = getGamesForTriage('value', 'default').map((g) => g.title);
    expect(titles).toEqual(['Ignored', 'Owned Played']);
  });

  it('a played, unrated Done game stays rateable in view=value and stays out of view=library', () => {
    expect(getGamesForTriage('value', 'default').map((g) => g.title)).toContain('Ignored');
    expect(getGamesForTriage('library', 'default').map((g) => g.title)).not.toContain('Ignored');
  });

  it('undefined view returns all non-ignored games', () => {
    const titles = getGamesForTriage(undefined, 'default').map((g) => g.title).sort();
    expect(titles).toEqual(['Owned Played', 'Owned Unplayed', 'Wishlisted NoHLTB']);
  });
});

// ============================================
// getDealScoreDistribution (chart bucketing)
// ============================================

describe('getDealScoreDistribution', () => {
  // getScoringConfig has a 60s Date.now()-keyed cache; advance past it each test.
  let timeOffset = 0;
  const realDateNow = Date.now;
  beforeEach(() => {
    timeOffset += 61_000;
    vi.spyOn(Date, 'now').mockImplementation(() => realDateNow() + timeOffset);
  });
  afterAll(() => {
    vi.restoreAllMocks();
  });

  it('returns an empty array when the user has no games', () => {
    expect(getDealScoreDistribution('default')).toEqual([]);
  });

  it('returns all five buckets in canonical order, summing only priced games', () => {
    // two priced owned games + one free game (excluded from buckets)
    const g1 = seedGame(testDb, { steamAppId: 1, title: 'Priced A', reviewScore: 90, hltbMain: 10 });
    seedUserGame(testDb, g1, { isOwned: true, personalInterest: 4 });
    seedPriceSnapshot(testDb, g1, { priceCurrent: 9.99, priceRegular: 39.99, historicalLowPrice: 9.99 });

    const g2 = seedGame(testDb, { steamAppId: 2, title: 'Priced B', reviewScore: 50, hltbMain: 2 });
    seedUserGame(testDb, g2, { isOwned: true, personalInterest: 2 });
    seedPriceSnapshot(testDb, g2, { priceCurrent: 59.99, priceRegular: 59.99, historicalLowPrice: 10 });

    const g3 = seedGame(testDb, { steamAppId: 3, title: 'Free', reviewScore: 80, hltbMain: 5 });
    seedUserGame(testDb, g3, { isOwned: true });
    seedPriceSnapshot(testDb, g3, { priceCurrent: 0, priceRegular: 0, historicalLowPrice: 0 });

    const dist = getDealScoreDistribution('default');
    expect(dist.map((d) => d.bucket)).toEqual(['Poor', 'Okay', 'Good', 'Great', 'Excellent']);
    const total = dist.reduce((sum, d) => sum + d.count, 0);
    // free game excluded → only the two priced games are bucketed
    expect(total).toBe(2);
  });

  it('excludes wishlist-removed games from the pool', () => {
    const g1 = seedGame(testDb, { steamAppId: 1, title: 'Removed', reviewScore: 90, hltbMain: 10 });
    seedUserGame(testDb, g1, {
      isWishlisted: true,
      wishlistRemovedAt: '2026-01-01T00:00:00.000Z',
    });
    seedPriceSnapshot(testDb, g1, { priceCurrent: 9.99, priceRegular: 39.99 });

    expect(getDealScoreDistribution('default')).toEqual([]);
  });
});

describe('pre-purchase value target', () => {
  let timeOffset = 864_000_000;
  const realDateNow = Date.now;
  beforeEach(() => {
    timeOffset += 61_000;
    vi.spyOn(Date, 'now').mockImplementation(() => realDateNow() + timeOffset);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function seedOffer(overrides: {
    title?: string;
    reviewScore?: number | null;
    hltbMain?: number | null;
    priceCurrent?: number;
    owned?: boolean;
    pricePaid?: number;
    steamAppId?: number;
  } = {}) {
    const id = seedGame(testDb, {
      steamAppId: overrides.steamAppId ?? 2400,
      title: overrides.title ?? 'Offer',
      reviewScore: overrides.reviewScore === undefined ? 90 : overrides.reviewScore,
      hltbMain: overrides.hltbMain === undefined ? null : overrides.hltbMain,
    });
    seedUserGame(testDb, id, {
      isOwned: overrides.owned ?? false,
      isWishlisted: !(overrides.owned ?? false),
      personalInterest: 3,
      pricePaid: overrides.pricePaid,
    });
    seedPriceSnapshot(testDb, id, {
      priceCurrent: overrides.priceCurrent ?? 24,
      priceRegular: overrides.priceCurrent ?? 24,
      historicalLowPrice: overrides.priceCurrent ?? 24,
      isHistoricalLow: true,
      discountPercent: 0,
    });
    return id;
  }

  it('shows 8 hours on a priced wishlist game with no duration, on the list and the detail row', () => {
    const id = seedOffer();
    const { weights, thresholds } = getScoringConfig();
    const neutral = calculateDealScore({
      currentPrice: 24,
      regularPrice: 24,
      historicalLow: 24,
      reviewPercent: 90,
      hltbMainHours: null,
      personalInterest: 3,
    }, weights, thresholds);
    const ifTargetWereTheEstimate = calculateDealScore({
      currentPrice: 24,
      regularPrice: 24,
      historicalLow: 24,
      reviewPercent: 90,
      hltbMainHours: 8,
      personalInterest: 3,
    }, weights, thresholds);
    expect(ifTargetWereTheEstimate.overall).not.toBe(neutral.overall);

    const listed = getEnrichedGames({ view: 'wishlist' }, undefined, undefined, 'default').games.find((g) => g.id === id);
    const detail = getEnrichedGameById(id, 'default');
    expect(listed?.valueTargetState).toBe('hours');
    expect(listed?.valueTargetHours).toBe(8);
    expect(listed?.valueTargetHourlyRate).toBe(3);
    expect(detail?.valueTargetHours).toBe(8);
    expect(detail?.valueTargetHourlyRate).toBe(3);
    expect(listed?.dealScore).toBe(neutral.overall);
    expect(detail?.dealScore).toBe(neutral.overall);
    expect(listed?.dollarsPerHour).toBeUndefined();
    expect(detail?.dollarsPerHour).toBeUndefined();
    expect(neutral.valueScore).toBe(50);
  });

  it('uses a custom hourly target from settings, not the default $3 rung', () => {
    seedSetting(testDb, 'scoring_thresholds', JSON.stringify({
      maxDollarsPerHour: { veryPositive: 6 },
    }));
    const id = seedOffer({ title: 'Custom target', steamAppId: 2402 });
    const game = getEnrichedGameById(id, 'default');
    expect(game?.valueTargetHours).toBe(4);
    expect(game?.valueTargetHourlyRate).toBe(6);
    const { weights, thresholds } = getScoringConfig();
    expect(game?.dealScore).toBe(calculateDealScore({
      currentPrice: 24,
      regularPrice: 24,
      historicalLow: 24,
      reviewPercent: 90,
      hltbMainHours: null,
      personalInterest: 3,
    }, weights, thresholds).overall);
  });

  it('grades unknown reviews at the positive rung', () => {
    const id = seedOffer({ title: 'No reviews', reviewScore: null, steamAppId: 2403 });
    const game = getEnrichedGameById(id, 'default');
    expect(game?.valueTargetState).toBe('hours');
    expect(game?.valueTargetHourlyRate).toBe(2);
    expect(game?.valueTargetHours).toBe(12);
  });

  it('keeps a free offer and a missing price as separate states', () => {
    const freeId = seedOffer({ title: 'Free offer', priceCurrent: 0, steamAppId: 2404 });
    const free = getEnrichedGameById(freeId, 'default');
    expect(free?.valueTargetState).toBe('free');
    expect(free?.valueTargetHours).toBeUndefined();
    expect(free?.dealScore).toBeUndefined();

    const missingId = seedGame(testDb, { steamAppId: 2401, title: 'No snapshot', reviewScore: 90, hltbMain: null });
    seedUserGame(testDb, missingId, { isOwned: false, isWishlisted: true });
    const missing = getEnrichedGameById(missingId, 'default');
    expect(missing?.currentPrice).toBeUndefined();
    expect(missing?.valueTargetState).toBeUndefined();
    expect(missing?.valueTargetHours).toBeUndefined();
  });

  it('does not attach a purchase target to an owned game, and realized break-even still uses price paid', () => {
    const id = seedOffer({ title: 'Owned', owned: true, pricePaid: 12, priceCurrent: 24, steamAppId: 2405 });
    const game = getEnrichedGameById(id, 'default');
    expect(game?.valueTargetState).toBeUndefined();
    expect(game?.valueTargetHours).toBeUndefined();
    expect(game?.hoursToBreakEven).toBe(4);
    expect(game?.valueReceivedTier).toBe('unrealized');
  });
});

describe('one latest price', () => {
  const NEWest = '2026-12-20';
  const EARLIER = '2026-12-20T01:00:00.000Z';
  const LATER = '2026-12-20T18:00:00.000Z';

  function seedObservedTie() {
    const gameId = seedGame(testDb, { steamAppId: 440, title: 'Tie Game', isReleased: true });
    seedUserGame(testDb, gameId, { isWishlisted: true, isWatchlisted: true, isOwned: true });
    seedPriceSnapshot(testDb, gameId, {
      store: 'steam',
      snapshotDate: '2026-12-01',
      priceCurrent: 20,
      priceRegular: 20,
      discountPercent: 0,
      historicalLowPrice: 20,
      isHistoricalLow: false,
      observedAt: '2026-12-01T12:00:00.000Z',
      createdAt: '2026-12-01 12:00:00',
    });
    seedPriceSnapshot(testDb, gameId, {
      store: 'steam',
      snapshotDate: NEWest,
      priceCurrent: 4.99,
      priceRegular: 19.99,
      discountPercent: 75,
      dealScore: 99,
      isHistoricalLow: true,
      historicalLowPrice: 4.99,
      observedAt: EARLIER,
      createdAt: '2026-12-20 01:00:00',
    });
    seedPriceSnapshot(testDb, gameId, {
      store: 'gog',
      snapshotDate: NEWest,
      priceCurrent: 12,
      priceRegular: 19.99,
      discountPercent: 40,
      dealScore: 70,
      isHistoricalLow: true,
      historicalLowPrice: 9.99,
      url: 'https://store.example/gog',
      observedAt: LATER,
      createdAt: '2026-12-20 18:00:00',
    });
    seedPriceSnapshot(testDb, gameId, {
      store: 'humble',
      snapshotDate: NEWest,
      priceCurrent: 1,
      priceRegular: 19.99,
      discountPercent: 95,
      dealScore: 100,
      isHistoricalLow: true,
      historicalLowPrice: 1,
      observedAt: null,
      createdAt: '2026-12-20 00:00:00',
    });
    return gameId;
  }

  it('cards, sorts, filters and alerts agree on the later-observed row', () => {
    const tieId = seedObservedTie();
    const midId = seedGame(testDb, { steamAppId: 441, title: 'Mid Game', isReleased: true });
    seedUserGame(testDb, midId, { isOwned: true, isWishlisted: true });
    seedPriceSnapshot(testDb, midId, {
      store: 'steam',
      snapshotDate: NEWest,
      priceCurrent: 8,
      priceRegular: 10,
      discountPercent: 20,
      observedAt: LATER,
    });
    const expiredId = seedGame(testDb, { steamAppId: 442, title: 'Expired Sale', isReleased: true });
    seedUserGame(testDb, expiredId, { isOwned: true });
    seedPriceSnapshot(testDb, expiredId, {
      store: 'steam',
      snapshotDate: NEWest,
      priceCurrent: 5,
      discountPercent: 50,
      observedAt: EARLIER,
    });
    seedPriceSnapshot(testDb, expiredId, {
      store: 'gog',
      snapshotDate: NEWest,
      priceCurrent: 15,
      priceRegular: 15,
      discountPercent: 0,
      observedAt: LATER,
    });
    const laterId = seedGame(testDb, { steamAppId: 443, title: 'Later Date' });
    seedUserGame(testDb, laterId, { isOwned: true });
    seedPriceSnapshot(testDb, laterId, {
      store: 'steam',
      snapshotDate: '2026-12-21',
      priceCurrent: 0.5,
      observedAt: '2026-12-21T12:00:00.000Z',
    });
    const emptyId = seedGame(testDb, { steamAppId: 444, title: 'No Price' });
    seedUserGame(testDb, emptyId, { isOwned: true });

    const snapshots = getLatestPriceSnapshots([tieId, laterId, emptyId]);
    expect(snapshots.get(tieId)).toMatchObject({ store: 'gog', priceCurrent: 12, snapshotDate: NEWest });
    expect(snapshots.get(laterId)?.priceCurrent).toBe(0.5);
    expect(snapshots.has(emptyId)).toBe(false);

    const card = getEnrichedGames({}, undefined, undefined, 'default').games.find((g) => g.id === tieId);
    expect(card?.currentPrice).toBe(12);
    expect(card?.bestStore).toBe('gog');

    const sorted = getEnrichedGames({ sortBy: 'price', sortOrder: 'asc' }, undefined, undefined, 'default');
    const order = sorted.games.filter((g) => [midId, tieId, expiredId].includes(g.id)).map((g) => g.title);
    expect(order).toEqual(['Mid Game', 'Tie Game', 'Expired Sale']);

    const triage = getGamesForTriage('library', 'default').find((g) => g.id === tieId);
    expect(triage?.currentPrice).toBe(12);

    const onSale = getEnrichedGames({ onSale: true }, undefined, undefined, 'default').games.map((g) => g.title);
    expect(onSale).toContain('Tie Game');
    expect(onSale).toContain('Mid Game');
    expect(onSale).not.toContain('Expired Sale');

    const capped = getEnrichedGames({ maxPrice: 10 }, undefined, undefined, 'default').games.map((g) => g.title);
    expect(capped).toContain('Mid Game');
    expect(capped).not.toContain('Tie Game');
    expect(capped).not.toContain('Expired Sale');

    const autos = getAutoAlertCandidates('default', 50, new Date('2026-12-21T15:00:00Z'));
    expect(autos).toHaveLength(1);
    // Earlier-date history takes precedence over any same-day observation.
    expect(autos[0]).toMatchObject({ gameId: tieId, store: 'gog', currentPrice: 12, dealScore: 70, prevHistoricalLowPrice: 20 });

    const alertId = upsertPriceAlert(tieId, { notifyOnThreshold: false, notifyOnAllTimeLow: true }, 'default');
    testDb.update(schema.priceAlerts).set({ lastNotifiedAt: '2026-12-20T02:00:00.000Z' }).where(eq(schema.priceAlerts.id, alertId)).run();
    const alerts = getActivePriceAlerts('default', new Date('2026-12-21T15:00:00Z'));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      gameId: tieId,
      store: 'gog',
      currentPrice: 12,
      prevHistoricalLowPrice: 20,
      latestSnapshotAt: '2026-12-20 18:00:00',
      notifiedLowPrice: 4.99,
    });
    const evaluated = evaluateExplicitAlerts(alerts, 1, new Date('2026-12-21T15:00:00Z'), 24, true);
    expect(evaluated.notifications.filter((n) => n.type === 'individual')).toHaveLength(0);
    const digest = evaluated.notifications.filter((n) => n.type === 'digest');
    expect(digest).toHaveLength(1);
    expect(digest[0].gameId).toBe(tieId);
    expect(digest[0].digestGame?.currentPrice).toBe(12);
  });

  it('still has a latest price when the only newest-date row is backfill', () => {
    const gameId = seedGame(testDb, { steamAppId: 500, title: 'Backfill Only' });
    seedUserGame(testDb, gameId, { isOwned: true });
    seedPriceSnapshot(testDb, gameId, {
      store: 'steam',
      snapshotDate: '2026-11-01',
      priceCurrent: 30,
      observedAt: '2026-11-01T12:00:00.000Z',
    });
    seedPriceSnapshot(testDb, gameId, {
      store: 'humble',
      snapshotDate: '2026-12-20',
      priceCurrent: 7.5,
      observedAt: null,
    });

    expect(getLatestPriceSnapshots([gameId]).get(gameId)).toMatchObject({
      store: 'humble',
      priceCurrent: 7.5,
      snapshotDate: '2026-12-20',
    });
  });

  it('breaks a remaining tie by lowest price, then highest id', () => {
    const cheaperId = seedGame(testDb, { steamAppId: 501, title: 'Null Tie' });
    seedPriceSnapshot(testDb, cheaperId, {
      store: 'steam',
      snapshotDate: NEWest,
      priceCurrent: 9,
      observedAt: null,
    });
    seedPriceSnapshot(testDb, cheaperId, {
      store: 'gog',
      snapshotDate: NEWest,
      priceCurrent: 4,
      observedAt: null,
    });
    expect(getLatestPriceSnapshots([cheaperId]).get(cheaperId)?.priceCurrent).toBe(4);

    const idTie = seedGame(testDb, { steamAppId: 502, title: 'Id Tie' });
    seedPriceSnapshot(testDb, idTie, {
      store: 'steam',
      snapshotDate: NEWest,
      priceCurrent: 6,
      observedAt: LATER,
    });
    seedPriceSnapshot(testDb, idTie, {
      store: 'gog',
      snapshotDate: NEWest,
      priceCurrent: 6,
      observedAt: LATER,
    });
    expect(getLatestPriceSnapshots([idTie]).get(idTie)?.store).toBe('gog');
  });

  it('a same-day live upsert stamps observed_at, keeps created_at, and is the latest price', () => {
    const gameId = seedGame(testDb, { steamAppId: 503, title: 'Upsert', itadGameId: 'link' });
    const today = new Date().toISOString().split('T')[0];
    insertPriceSnapshot({
      gameId,
      fetchedItadId: 'link',
      store: 'steam',
      priceCurrent: 4.99,
      priceRegular: 9.99,
      discountPercent: 50,
      isHistoricalLow: false,
    });
    const first = testDb.select().from(schema.priceSnapshots).all()[0];
    testDb
      .update(schema.priceSnapshots)
      .set({ createdAt: '2020-01-01 00:00:00', observedAt: '2020-01-01T00:00:00.000Z' })
      .where(eq(schema.priceSnapshots.id, first.id))
      .run();
    seedPriceSnapshot(testDb, gameId, {
      store: 'gog',
      snapshotDate: today,
      priceCurrent: 1,
      observedAt: '2020-06-01T00:00:00.000Z',
    });

    insertPriceSnapshot({
      gameId,
      fetchedItadId: 'link',
      store: 'steam',
      priceCurrent: 9.99,
      priceRegular: 9.99,
      discountPercent: 0,
      isHistoricalLow: false,
    });

    const steam = testDb.select().from(schema.priceSnapshots).all().find((row) => row.store === 'steam');
    expect(steam?.createdAt).toBe('2020-01-01 00:00:00');
    expect(steam?.observedAt).not.toBe('2020-01-01T00:00:00.000Z');
    expect(steam?.priceCurrent).toBe(9.99);
    expect(getLatestPriceSnapshots([gameId]).get(gameId)?.store).toBe('steam');
  });

  it('getLatestPriceSnapshots([1]) returns only game 1 when game 2 also has rows', () => {
    const game1 = seedGame(testDb, { steamAppId: 1, title: 'Game One' });
    const game2 = seedGame(testDb, { steamAppId: 2, title: 'Game Two' });
    expect(game1).toBe(1);
    expect(game2).toBe(2);
    seedPriceSnapshot(testDb, game1, {
      store: 'steam',
      snapshotDate: NEWest,
      priceCurrent: 3,
      observedAt: LATER,
    });
    seedPriceSnapshot(testDb, game2, {
      store: 'steam',
      snapshotDate: NEWest,
      priceCurrent: 9,
      observedAt: LATER,
    });

    const snapshots = getLatestPriceSnapshots([1]);
    expect([...snapshots.keys()]).toEqual([1]);
    expect(snapshots.get(1)?.priceCurrent).toBe(3);
  });

  function seedNotifiedLow(steamAppId: number, title: string) {
    const gameId = seedGame(testDb, { steamAppId, title, isReleased: true });
    seedUserGame(testDb, gameId, { isWishlisted: true, isWatchlisted: true, isOwned: true });
    seedPriceSnapshot(testDb, gameId, {
      store: 'steam',
      snapshotDate: '2026-12-19',
      priceCurrent: 20,
      priceRegular: 20,
      discountPercent: 0,
      historicalLowPrice: 20,
      isHistoricalLow: false,
      observedAt: '2026-12-19T12:00:00.000Z',
      createdAt: '2026-12-19 12:00:00',
    });
    seedPriceSnapshot(testDb, gameId, {
      store: 'steam',
      snapshotDate: NEWest,
      priceCurrent: 10,
      priceRegular: 20,
      discountPercent: 50,
      dealScore: 80,
      isHistoricalLow: true,
      historicalLowPrice: 10,
      observedAt: EARLIER,
      createdAt: '2026-12-20 01:00:00',
    });
    seedPriceAlert(testDb, gameId, {
      notifyOnThreshold: false,
      notifyOnAllTimeLow: true,
      targetPrice: null,
      lastNotifiedAt: '2026-12-20T02:00:00.000Z',
    });
    return gameId;
  }

  function notificationsFor(gameId: number, digestSend: boolean) {
    const now = new Date('2026-12-20T19:00:00Z');
    const evaluated = evaluateExplicitAlerts(
      classifyForRun(getActivePriceAlerts('default', now), now, 1),
      1,
      now,
      24,
      digestSend,
    );
    return evaluated.notifications.filter((n) => n.gameId === gameId);
  }

  it('notifies once for a $5 same-day low after a $10 notification', () => {
    const gameId = seedNotifiedLow(601, 'New Low');
    seedPriceSnapshot(testDb, gameId, {
      store: 'gog',
      snapshotDate: NEWest,
      priceCurrent: 5,
      priceRegular: 20,
      discountPercent: 75,
      isHistoricalLow: true,
      historicalLowPrice: 5,
      observedAt: LATER,
      createdAt: '2026-12-20 18:00:00',
    });

    const first = notificationsFor(gameId, false);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ type: 'individual', alertPayload: { currentPrice: 5 } });

    testDb
      .update(schema.priceAlerts)
      .set({ lastNotifiedAt: '2026-12-20T18:30:00.000Z' })
      .where(eq(schema.priceAlerts.gameId, gameId))
      .run();
    expect(notificationsFor(gameId, false)).toHaveLength(0);
  });

  it('does not re-fire when the same $10 is picked again', () => {
    const gameId = seedNotifiedLow(602, 'Same Ten');
    seedPriceSnapshot(testDb, gameId, {
      store: 'gog',
      snapshotDate: NEWest,
      priceCurrent: 10,
      priceRegular: 20,
      discountPercent: 50,
      isHistoricalLow: true,
      historicalLowPrice: 10,
      observedAt: LATER,
      createdAt: '2026-12-20 18:00:00',
    });

    expect(notificationsFor(gameId, false)).toHaveLength(0);
  });

  it('does not notify for a higher same-day price', () => {
    const gameId = seedNotifiedLow(603, 'Higher');
    seedPriceSnapshot(testDb, gameId, {
      store: 'gog',
      snapshotDate: NEWest,
      priceCurrent: 15,
      priceRegular: 20,
      discountPercent: 25,
      isHistoricalLow: true,
      historicalLowPrice: 10,
      observedAt: LATER,
      createdAt: '2026-12-20 18:00:00',
    });

    expect(notificationsFor(gameId, false)).toHaveLength(0);
  });
});

/**
 * Attach the shared price-recurrence classification for the run's date, the way
 * checkPriceAlerts does before it evaluates. The classification reads the same
 * `min_snapshots_for_atl_alert` floor the evaluation is given.
 */
function classifyForRun<T extends { gameId: number }>(rows: T[], now: Date, minSnapshots: number) {
  setSetting('min_snapshots_for_atl_alert', String(minSnapshots));
  const recurrence = getPriceRecurrence(rows.map((r) => r.gameId), now.toISOString().slice(0, 10));
  return rows.map((r) => ({ ...r, priceRecurrence: recurrence.get(r.gameId) ?? null }));
}

describe('persisted notification prices', () => {
  afterEach(() => vi.useRealTimers());

  function fixture(kind: 'explicit' | 'auto', price: number) {
    vi.useFakeTimers();
    const gameId = seedGame(testDb, {
      steamAppId: 999, title: 'Ordinary multi-store sync', isReleased: true, itadGameId: 'link',
    });
    seedUserGame(testDb, gameId, { isWatchlisted: true, isWishlisted: true });
    seedPriceSnapshot(testDb, gameId, {
      store: 'steam', snapshotDate: '2026-12-19', priceCurrent: 20,
      historicalLowPrice: 20, createdAt: '2026-12-19 12:00:00',
      observedAt: '2026-12-19T12:00:00.000Z',
    });
    if (kind === 'explicit') {
      seedPriceAlert(testDb, gameId, { notifyOnThreshold: false, notifyOnAllTimeLow: true });
    }
    function observe(store: string, currentPrice: number, hour: string) {
      vi.setSystemTime(new Date(`2026-12-20T${hour}:00:00.000Z`));
      insertPriceSnapshot({
        gameId, fetchedItadId: 'link', store, priceCurrent: currentPrice, priceRegular: 20,
        discountPercent: 100 - currentPrice * 5, isHistoricalLow: true,
        historicalLowPrice: Math.min(price, currentPrice), dealScore: 90,
      });
      // SQLite's creation clock is independent of the fake JS clock.
      testDb.update(schema.priceSnapshots)
        .set({ createdAt: `2026-12-20 ${hour}:00:00` })
        .where(sql`${schema.priceSnapshots.gameId} = ${gameId} AND ${schema.priceSnapshots.store} = ${store} AND ${schema.priceSnapshots.snapshotDate} = '2026-12-20'`).run();
    }
    function evaluate() {
      const now = new Date();
      return kind === 'explicit'
        ? evaluateExplicitAlerts(classifyForRun(getActivePriceAlerts('default', now), now, 1), 1, now, 24, false)
        : evaluateAutoAlertCandidates(
          classifyForRun(getAutoAlertCandidates('default', 50, now), now, 1), 1, now, 24, false, 'default',
        );
    }
    function stamp() {
      return kind === 'explicit'
        ? testDb.select().from(schema.priceAlerts).get()
        : testDb.select().from(schema.userGames).get();
    }
    observe('steam', price, '01');
    vi.setSystemTime(new Date('2026-12-20T02:00:00.000Z'));
    const first = evaluate().notifications;
    expect(first.map((n) => n.alertPayload?.currentPrice)).toEqual([price]);
    first[0].onSent();
    return { gameId, observe, evaluate, stamp };
  }

  for (const kind of ['explicit', 'auto'] as const) {
    it(`${kind}: mutable store prices cannot re-fire an already announced $5 low`, () => {
      const { observe, evaluate, stamp } = fixture(kind, 5);
      observe('steam', 15, '06');
      observe('gog', 5, '18');
      expect(evaluate().notifications).toEqual([]);
      expect(stamp()).toMatchObject(kind === 'explicit'
        ? { lastNotifiedAt: '2026-12-20T02:00:00.000Z', notifiedPrice: 5 }
        : { lastAutoAlertAt: '2026-12-20T02:00:00.000Z', lastAutoAlertPrice: 5 });
    });

    it(`${kind}: a lower same-day price notifies once and stamps the announced $5`, () => {
      const { gameId, observe, evaluate, stamp } = fixture(kind, 10);
      // The original row keeps its creation time on live upsert.
      vi.setSystemTime(new Date('2026-12-20T18:00:00.000Z'));
      insertPriceSnapshot({
        gameId, fetchedItadId: 'link', store: 'steam', priceCurrent: 5, priceRegular: 20,
        discountPercent: 75, isHistoricalLow: true, historicalLowPrice: 5, dealScore: 90,
      });
      const next = evaluate().notifications;
      expect(next.map((n) => n.alertPayload?.currentPrice)).toEqual([5]);
      // Stamp the payload, not a price reread at dispatch completion.
      observe('gog', 15, '19');
      next[0].onSent();
      expect(stamp()).toMatchObject(kind === 'explicit' ? { notifiedPrice: 5 } : { lastAutoAlertPrice: 5 });
      expect(evaluate().notifications).toEqual([]);
      observe('gog', 5, '20');
      expect(evaluate().notifications).toEqual([]);
    });

    it.each([10, 15])(`${kind}: picking $%s after announcing $10 does not re-fire`, (price) => {
      const { observe, evaluate } = fixture(kind, 10);
      observe('steam', 20, '06');
      observe('gog', price, '18');
      expect(evaluate().notifications).toEqual([]);
    });

    it(`${kind}: NULL notified price retains the legacy snapshot-price fallback`, () => {
      const { observe, evaluate } = fixture(kind, 10);
      if (kind === 'explicit') {
        testDb.run(sql`UPDATE price_alerts SET notified_price = NULL`);
      } else {
        testDb.run(sql`UPDATE user_games SET last_auto_alert_price = NULL`);
      }
      observe('gog', 10, '18');
      expect(evaluate().notifications).toEqual([]);
      observe('gog', 5, '19');
      expect(evaluate().notifications.map((n) => n.alertPayload?.currentPrice)).toEqual([5]);
    });
  }
});

// ============================================
// Price recurrence (new low vs repeat)
// ============================================

describe('price recurrence', () => {
  const RDAY_MS = 86_400_000;
  const RBASE = Date.UTC(2026, 0, 1);
  /** YYYY-MM-DD for day `n` after 2026-01-01. */
  const rday = (n: number): string => new Date(RBASE + n * RDAY_MS).toISOString().slice(0, 10);
  /** YYYY-MM-DD for `n` days before today (UTC). */
  const ago = (n: number): string => new Date(Date.now() - n * RDAY_MS).toISOString().slice(0, 10);

  interface FixtureRow {
    store: string;
    date: string;
    price: number;
    regular: number;
    live: boolean;
  }
  const fill = (date: string, store: string, price: number, regular = 20): FixtureRow =>
    ({ store, date, price, regular, live: false });
  const live = (date: string, store: string, price: number, regular = 20): FixtureRow =>
    ({ store, date, price, regular, live: true });

  interface Fixture {
    name: string;
    rows: FixtureRow[];
    kind: string;
    releaseDate?: string;
  }

  // The same shapes the pure tests drive, stored as real rows.
  const FIXTURES: Fixture[] = [
    { name: 'one row', rows: [live(rday(0), 'A', 10)], kind: 'unknown' },
    {
      name: 'several stores on one day',
      rows: [fill(rday(0), 'A', 20), fill(rday(0), 'B', 12), fill(rday(1), 'B', 25), live(rday(40), 'A', 15, 30)],
      kind: 'repeat',
    },
    {
      name: 'a held low carries past a higher store',
      rows: [fill(rday(0), 'A', 10), fill(rday(20), 'B', 25), live(rday(100), 'B', 10)],
      kind: 'first-recorded',
    },
    {
      name: 'a live row ends the carried price',
      rows: [fill(rday(0), 'A', 10), live(rday(30), 'B', 25), live(rday(60), 'B', 10)],
      kind: 'repeat',
    },
    {
      name: 'exactly 2 percent joins',
      rows: [fill(rday(0), 'A', 10), fill(rday(1), 'A', 20), fill(rday(50), 'A', 10.2), fill(rday(51), 'A', 20), live(rday(100), 'A', 10)],
      kind: 'repeat',
    },
    {
      name: 'same-day backfill yields to live prices',
      rows: [fill(rday(0), 'A', 20), fill(rday(20), 'A', 8), live(rday(20), 'B', 25), live(rday(60), 'B', 10)],
      kind: 'repeat',
    },
    {
      name: 'a flash low yesterday stays in the record',
      rows: [fill(rday(0), 'A', 10), fill(rday(98), 'A', 8), live(rday(99), 'A', 2), live(rday(100), 'A', 8)],
      kind: 'repeat',
    },
    {
      name: 'one cent over 2 percent does not',
      rows: [fill(rday(0), 'A', 10), fill(rday(1), 'A', 20), fill(rday(50), 'A', 10.21), fill(rday(51), 'A', 20), live(rday(100), 'A', 10)],
      kind: 'repeat',
    },
    {
      name: '13 days above is one episode',
      rows: [fill(rday(0), 'A', 10), fill(rday(1), 'A', 20), fill(rday(86), 'A', 10), fill(rday(87), 'A', 20), live(rday(100), 'A', 10)],
      kind: 'repeat',
    },
    {
      name: '14 days above is two episodes',
      rows: [fill(rday(0), 'A', 10), fill(rday(1), 'A', 20), fill(rday(85), 'A', 10), fill(rday(86), 'A', 20), live(rday(100), 'A', 10)],
      kind: 'repeat',
    },
    {
      name: 'one cent under the record is new',
      rows: [fill(rday(0), 'A', 10), fill(rday(1), 'A', 20), live(rday(100), 'A', 9.99)],
      kind: 'new',
    },
    {
      name: 'equal to the record is a repeat',
      rows: [fill(rday(0), 'A', 10), fill(rday(1), 'A', 20), live(rday(100), 'A', 10)],
      kind: 'repeat',
    },
    {
      name: 'no earlier day',
      rows: [live(rday(98), 'A', 10), live(rday(99), 'A', 10), live(rday(100), 'A', 10)],
      kind: 'first-recorded',
      releaseDate: 'Apr 9, 2026',
    },
    {
      name: 'unchanged regular price',
      rows: [fill(rday(0), 'A', 10), live(rday(1), 'A', 20), live(rday(2), 'A', 20)],
      kind: 'none',
    },
    {
      name: 'regular price cut',
      rows: [fill(rday(0), 'A', 10, 30), live(rday(1), 'A', 30, 30), live(rday(2), 'A', 20, 20)],
      kind: 'regular-reduced',
    },
    {
      name: 'a free row is ignored',
      rows: [fill(rday(0), 'A', 20), fill(rday(30), 'A', 0, 20), fill(rday(31), 'A', 20), live(rday(100), 'A', 15)],
      kind: 'new',
    },
    {
      name: 'short reach',
      rows: [fill(rday(0), 'A', 20), fill(rday(1), 'A', 25), live(rday(100), 'A', 5)],
      kind: 'unknown',
      releaseDate: 'Jan 1, 2020',
    },
  ];

  function seedRows(gameId: number, rows: FixtureRow[]): void {
    for (const r of rows) {
      seedPriceSnapshot(testDb, gameId, {
        store: r.store,
        priceCurrent: r.price,
        priceRegular: r.regular,
        discountPercent: r.price < r.regular ? Math.round((1 - r.price / r.regular) * 100) : 0,
        snapshotDate: r.date,
        // Live: stamped observation. Backfill: no stamp, created on a later day.
        observedAt: r.live ? `${r.date}T12:00:00.000Z` : undefined,
        createdAt: r.live ? undefined : '2020-01-01 00:00:00',
      });
    }
  }

  function seedFixtures(): Map<string, number> {
    const ids = new Map<string, number>();
    FIXTURES.forEach((f, i) => {
      const id = seedGame(testDb, {
        steamAppId: 90_000 + i,
        title: f.name,
        releaseDate: f.releaseDate ?? 'Dec 1, 2025',
        priceHistoryBackfilledAt: new Date('2026-06-01T00:00:00Z'),
      });
      seedRows(id, f.rows);
      ids.set(f.name, id);
    });
    return ids;
  }

  function noEarlierRow(gameId: number, beforeDate: string, price: number): boolean {
    const rows = testDb.all(
      sql`SELECT ${noEarlierRowAtOrUnderSql(sql`${gameId}`, sql`${beforeDate}`, sql`${price}`)} AS ok`,
    ) as { ok: number }[];
    return rows[0].ok === 1;
  }

  it('classifies every fixture from stored rows, in one batched read', () => {
    const ids = seedFixtures();
    const allSpy = vi.spyOn(testDb, 'all');
    const result = getPriceRecurrence([...ids.values()], rday(100));
    expect(allSpy).toHaveBeenCalledTimes(1);
    allSpy.mockRestore();

    for (const f of FIXTURES) {
      expect({ name: f.name, kind: result.get(ids.get(f.name)!)?.kind }).toEqual({ name: f.name, kind: f.kind });
    }
    expect(result.get(ids.get('several stores on one day')!)).toMatchObject({ previousLow: 12, priorEpisodes: 1, lastSeen: rday(0) });
    expect(result.get(ids.get('exactly 2 percent joins')!)).toMatchObject({ priorEpisodes: 2, lastSeen: rday(50) });
    expect(result.get(ids.get('one cent over 2 percent does not')!)).toMatchObject({ priorEpisodes: 1, lastSeen: rday(0) });
    expect(result.get(ids.get('14 days above is two episodes')!)).toMatchObject({ priorEpisodes: 2, lastSeen: rday(85) });
    expect(result.get(ids.get('one row')!)?.trackingSince).toBe(rday(0));
  });

  it('the new verdict agrees with the new-atls predicate on every fixture', () => {
    const ids = seedFixtures();
    const inputs = getPriceRecurrenceInputs([...ids.values()], rday(100));
    for (const f of FIXTURES) {
      const id = ids.get(f.name)!;
      const input = inputs.get(id)!;
      const { recurrence, episodeStart } = analyzePriceRecurrence(input);
      const judged = recurrence.kind === 'new' || recurrence.kind === 'repeat' || recurrence.kind === 'first-recorded';
      if (!judged) {
        expect({ name: f.name, kind: recurrence.kind }).not.toEqual({ name: f.name, kind: 'new' });
        continue;
      }
      const predicate = noEarlierRow(id, episodeStart!, input.current!.priceCurrent);
      // No earlier usable row at or under the price <=> not a repeat.
      expect({ name: f.name, predicate }).toEqual({ name: f.name, predicate: recurrence.kind !== 'repeat' });
    }
  });

  it('reads the current price from the shared latest-price row', () => {
    const id = seedGame(testDb, { steamAppId: 91_000, title: 'Tie', releaseDate: 'Dec 1, 2025', priceHistoryBackfilledAt: new Date() });
    seedRows(id, [fill(rday(0), 'A', 10), fill(rday(1), 'A', 20)]);
    // Same day: a backfill row at 8 and a live row at 12. The live row is the latest price.
    seedRows(id, [fill(rday(100), 'B', 8), live(rday(100), 'A', 12)]);
    const input = getPriceRecurrenceInputs([id], rday(100)).get(id)!;
    expect(input.current?.priceCurrent).toBe(12);
    expect(input.current?.isLive).toBe(true);
    expect(input.rows.find((r) => r.store === 'B')?.isLive).toBe(false);
  });

  it('honours the min_snapshots_for_atl_alert setting', () => {
    seedSetting(testDb, 'min_snapshots_for_atl_alert', '4');
    const id = seedGame(testDb, { steamAppId: 91_001, title: 'Floor', releaseDate: 'Dec 1, 2025', priceHistoryBackfilledAt: new Date() });
    seedRows(id, [fill(rday(0), 'A', 10), fill(rday(1), 'A', 20), live(rday(100), 'A', 9)]);
    expect(getPriceRecurrence([id], rday(100)).get(id)?.kind).toBe('unknown');
  });

  it('only a successful backfill with launch-reaching rows bypasses continuity', () => {
    const cases = [
      { title: 'Unstamped', stamped: false, misses: 0, backfill: true, releaseDate: 'Dec 1, 2025', kind: 'unknown' },
      { title: 'Give-up', stamped: false, misses: 3, backfill: true, releaseDate: 'Dec 1, 2025', kind: 'unknown' },
      { title: 'No link or launch', stamped: false, misses: 3, backfill: false, releaseDate: null, kind: 'unknown' },
      { title: 'Empty success', stamped: true, misses: 0, backfill: false, releaseDate: 'Dec 1, 2025', kind: 'unknown' },
      { title: 'Unknown launch', stamped: true, misses: 0, backfill: true, releaseDate: null, kind: 'unknown' },
      { title: 'Full success', stamped: true, misses: 0, backfill: true, releaseDate: 'Dec 1, 2025', kind: 'new' },
    ];
    const ids = cases.map((c, i) => {
      const id = seedGame(testDb, { steamAppId: 92_000 + i, title: c.title, releaseDate: c.releaseDate });
      const row = c.backfill ? fill : live;
      seedRows(id, [row(rday(0), 'A', 10), row(rday(1), 'A', 20), live(rday(62), 'A', 8)]);
      if (c.stamped) markPriceHistoryBackfilled(id, null);
      for (let miss = 0; miss < c.misses; miss++) incrementPriceHistoryMissCount(id, null);
      return id;
    });
    const results = getPriceRecurrence(ids, rday(62));
    expect(cases.map((c, i) => ({ name: c.title, kind: results.get(ids[i])?.kind })))
      .toEqual(cases.map((c) => ({ name: c.title, kind: c.kind })));
  });

  it('without a full backfill, a long gap with no row is unknown', () => {
    const id = seedGame(testDb, { steamAppId: 91_002, title: 'Gap', releaseDate: 'Dec 1, 2025' });
    seedRows(id, [fill(rday(0), 'A', 10), fill(rday(1), 'A', 20), live(rday(100), 'A', 9)]);
    expect(getPriceRecurrence([id], rday(100)).get(id)?.kind).toBe('unknown');
  });

  it('leaves out games with no price rows and rows after asOf', () => {
    const empty = seedGame(testDb, { steamAppId: 91_003, title: 'Empty' });
    const later = seedGame(testDb, { steamAppId: 91_004, title: 'Later', releaseDate: 'Dec 1, 2025', priceHistoryBackfilledAt: new Date() });
    seedRows(later, [fill(rday(0), 'A', 10), fill(rday(1), 'A', 20), fill(rday(2), 'A', 20), live(rday(100), 'A', 9)]);
    const result = getPriceRecurrence([empty, later], rday(50));
    expect(result.has(empty)).toBe(false);
    // As of day 50 the day-100 row does not exist yet: current is the day-2 price.
    expect(result.get(later)?.kind).toBe('none');
    expect(getPriceRecurrence([], rday(50)).size).toBe(0);
  });

  it('cards and the detail response carry priceRecurrence', () => {
    // Backfill rows reach a known launch, so the gaps do not hide missing history.
    const id = seedGame(testDb, { steamAppId: 91_005, title: 'Carried', releaseDate: ago(40), priceHistoryBackfilledAt: new Date() });
    seedUserGame(testDb, id, { isWishlisted: true });
    seedRows(id, [fill(ago(40), 'A', 10), fill(ago(39), 'A', 20), live(ago(0), 'A', 9.99)]);
    const card = getEnrichedGames({ view: 'wishlist' }, 1, 24, 'default').games.find((g) => g.id === id);
    expect(card?.priceRecurrence).toMatchObject({ kind: 'new', previousLow: 10 });
    expect(getEnrichedGameById(id, 'default')?.priceRecurrence).toMatchObject({ kind: 'new', previousLow: 10 });
  });

  it.each([
    { kind: 'new', price: 9.99, phrase: 'New low' },
    { kind: 'repeat', price: 10, phrase: 'Back at its low' },
  ])('carries the $kind low phrase into the query dealSummary', ({ kind, price, phrase }) => {
    const id = seedGame(testDb, {
      steamAppId: 91_009,
      title: 'Low summary',
      releaseDate: ago(40),
      priceHistoryBackfilledAt: new Date(),
    });
    seedUserGame(testDb, id, { isWishlisted: true });
    seedRows(id, [fill(ago(40), 'A', 10), fill(ago(39), 'A', 20)]);
    seedPriceSnapshot(testDb, id, {
      store: 'A',
      priceCurrent: price,
      priceRegular: 20,
      historicalLowPrice: price,
      isHistoricalLow: true,
      snapshotDate: ago(0),
      observedAt: new Date().toISOString(),
    });

    const card = getEnrichedGames({ view: 'wishlist' }, 1, 24, 'default').games.find((g) => g.id === id);
    const detail = getEnrichedGameById(id, 'default');
    for (const game of [card, detail]) {
      expect(game?.isAtHistoricalLow).toBe(true);
      expect(game?.priceRecurrence?.kind).toBe(kind);
      expect(game?.dealSummary).toContain(phrase);
    }
  });

  it('the new-atls view and the activity feed use the shared predicate', () => {
    const first = seedGame(testDb, { steamAppId: 91_006, title: 'First' });
    const again = seedGame(testDb, { steamAppId: 91_007, title: 'Again' });
    const afterFree = seedGame(testDb, { steamAppId: 91_008, title: 'After free' });
    for (const id of [first, again, afterFree]) seedUserGame(testDb, id, { isWishlisted: true });
    seedPriceSnapshot(testDb, first, { snapshotDate: ago(30), priceCurrent: 20, priceRegular: 20 });
    seedPriceSnapshot(testDb, first, { snapshotDate: ago(1), priceCurrent: 10, priceRegular: 20, isHistoricalLow: true });
    seedPriceSnapshot(testDb, again, { snapshotDate: ago(30), priceCurrent: 10, priceRegular: 20 });
    seedPriceSnapshot(testDb, again, { snapshotDate: ago(1), priceCurrent: 10, priceRegular: 20, isHistoricalLow: true });
    // A giveaway is not a price: it does not block the first hit at 10.
    seedPriceSnapshot(testDb, afterFree, { snapshotDate: ago(30), priceCurrent: 0, priceRegular: 20 });
    seedPriceSnapshot(testDb, afterFree, { snapshotDate: ago(1), priceCurrent: 10, priceRegular: 20, isHistoricalLow: true });

    const view = getEnrichedGames({ view: 'new-atls', sortBy: 'atlHitDate' }, 1, 24, 'default').games;
    expect(view.map((g) => g.title).sort()).toEqual(['After free', 'First']);
    expect(view.every((g) => g.atlHitDate === ago(1))).toBe(true);

    // The activity feed's new-low events read the same predicate.
    const events = getRecentAtlEvents('default');
    expect(events.map((e) => e.title).sort()).toEqual(['After free', 'First']);
    expect(events.every((e) => e.date === ago(1))).toBe(true);
  });
});

describe('same-day baseline when price history begins today', () => {
  afterEach(() => vi.useRealTimers());

  const kinds = ['explicit', 'auto'] as const;
  type Kind = (typeof kinds)[number];

  function readRows(kind: Kind) {
    const now = new Date('2026-12-21T19:00:00.000Z');
    return kind === 'explicit' ? getActivePriceAlerts('default', now) : getAutoAlertCandidates('default', 50, now);
  }

  function evaluateRun(kind: Kind, minSnapshots = 1) {
    const now = new Date('2026-12-21T19:00:00.000Z');
    return kind === 'explicit'
      ? evaluateExplicitAlerts(classifyForRun(getActivePriceAlerts('default', now), now, minSnapshots), minSnapshots, now, 24, false)
      : evaluateAutoAlertCandidates(
        classifyForRun(getAutoAlertCandidates('default', 50, now), now, minSnapshots), minSnapshots, now, 24, false, 'default',
      );
  }

  function seedWatchedGame(kind: Kind, steamAppId: number, title: string) {
    const gameId = seedGame(testDb, { steamAppId, title, isReleased: true, itadGameId: 'link' });
    seedUserGame(testDb, gameId, { isWatchlisted: true, isWishlisted: true });
    if (kind === 'explicit') {
      seedPriceAlert(testDb, gameId, { notifyOnThreshold: false, notifyOnAllTimeLow: true, targetPrice: null });
    }
    return gameId;
  }

  // Three sync runs on one date, two stores: $20 (A), $15 (B), $5 (A again,
  // which upserts A's row for the day). No row exists from an earlier date.
  function threeSameDayObservations(kind: Kind) {
    vi.useFakeTimers();
    const gameId = seedWatchedGame(kind, 1001, 'History Begins Today');
    const created = new Set<string>();
    function observe(store: string, currentPrice: number, hour: string) {
      vi.setSystemTime(new Date(`2026-12-21T${hour}:00:00.000Z`));
      insertPriceSnapshot({
        gameId, fetchedItadId: 'link', store, priceCurrent: currentPrice, priceRegular: 20,
        discountPercent: 100 - currentPrice * 5, isHistoricalLow: true,
        historicalLowPrice: currentPrice, dealScore: 90,
      });
      // created_at is the existence clock: set once per row, kept on upsert.
      if (!created.has(store)) {
        created.add(store);
        testDb.update(schema.priceSnapshots)
          .set({ createdAt: `2026-12-21 ${hour}:00:00` })
          .where(sql`${schema.priceSnapshots.gameId} = ${gameId} AND ${schema.priceSnapshots.store} = ${store}`).run();
      }
    }
    observe('steam', 20, '01');
    observe('gog', 15, '06');
    observe('steam', 5, '18');
    vi.setSystemTime(new Date('2026-12-21T19:00:00.000Z'));
    return gameId;
  }

  for (const kind of kinds) {
    it(`${kind}: an unannounced $4 low survives a same-day store change`, () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-21T19:00:00.000Z'));
      const gameId = seedWatchedGame(kind, 1005, 'Unannounced Store Change');
      seedPriceSnapshot(testDb, gameId, {
        store: 'steam', snapshotDate: '2026-12-20', priceCurrent: 10, priceRegular: 20,
        discountPercent: 50, historicalLowPrice: 10, isHistoricalLow: true, dealScore: 90,
        observedAt: '2026-12-20T12:00:00.000Z', createdAt: '2026-12-20 12:00:00',
      });
      seedPriceSnapshot(testDb, gameId, {
        store: 'gog', snapshotDate: '2026-12-21', priceCurrent: 4, priceRegular: 20,
        discountPercent: 80, historicalLowPrice: 4, isHistoricalLow: true, dealScore: 90,
        observedAt: '2026-12-21T01:00:00.000Z', createdAt: '2026-12-21 01:00:00',
      });
      const minSnapshots = kind === 'explicit' ? 3 : 1;
      const first = evaluateRun(kind, minSnapshots);
      if (kind === 'explicit') {
        expect(first.insufficientHistory).toBe(1);
        expect(first.notifications).toEqual([]);
      } else {
        expect(first.notifications.map((n) => n.alertPayload?.currentPrice)).toEqual([4]);
        // Failed delivery: do not call onSent, so the low remains unannounced.
        expect(getAutoAlertCandidates('default', 50, new Date('2026-12-21T19:00:00.000Z'))[0].lastAutoAlertAt).toBeNull();
      }
      seedPriceSnapshot(testDb, gameId, {
        store: 'steam', snapshotDate: '2026-12-21', priceCurrent: 4, priceRegular: 20,
        discountPercent: 80, historicalLowPrice: 4, isHistoricalLow: true, dealScore: 90,
        observedAt: '2026-12-21T13:00:00.000Z', createdAt: '2026-12-21 13:00:00',
      });

      const sent = evaluateRun(kind, minSnapshots).notifications;
      expect(sent.map((n) => n.alertPayload?.currentPrice)).toEqual([4]);
      expect(readRows(kind)[0]).toMatchObject({ store: 'steam', prevHistoricalLowPrice: 10, snapshotCount: 3 });
      sent[0].onSent();
      expect(evaluateRun(kind, minSnapshots).notifications).toEqual([]);
    });

    it.each([true, false])(`${kind}: a NULL-low same-day row cannot mask a known baseline (earlier date: %s)`, (earlierDate) => {
      const gameId = seedWatchedGame(kind, 1006, 'Unknown Intermediate Low');
      seedPriceSnapshot(testDb, gameId, {
        store: 'steam', snapshotDate: earlierDate ? '2026-12-20' : '2026-12-21',
        priceCurrent: 10, priceRegular: 20, discountPercent: 50,
        historicalLowPrice: 10, isHistoricalLow: true, dealScore: 90,
        observedAt: earlierDate ? '2026-12-20T12:00:00.000Z' : '2026-12-21T00:00:00.000Z',
      });
      seedPriceSnapshot(testDb, gameId, {
        store: 'gog', snapshotDate: '2026-12-21', priceCurrent: 8, priceRegular: 20,
        discountPercent: 60, historicalLowPrice: null, dealScore: 90,
        observedAt: '2026-12-21T01:00:00.000Z',
      });
      seedPriceSnapshot(testDb, gameId, {
        store: 'humble', snapshotDate: '2026-12-21', priceCurrent: 5, priceRegular: 20,
        discountPercent: 75, historicalLowPrice: 5, isHistoricalLow: true, dealScore: 90,
        observedAt: '2026-12-21T13:00:00.000Z',
      });

      // The reader still finds the $10 baseline either way.
      expect(readRows(kind)[0]).toMatchObject({ currentPrice: 5, prevHistoricalLowPrice: 10 });
      const individual = evaluateRun(kind).notifications.filter((n) => n.type === 'individual');
      if (earlierDate) {
        expect(individual.map((n) => n.alertPayload?.currentPrice)).toEqual([5]);
      } else {
        // Every row is from today: no earlier day to compare with, so the price is the
        // first recorded one and never a new low.
        expect(individual).toEqual([]);
      }
    });

    it(`${kind}: an earlier-date row with a NULL historical low does not block the same-day baseline`, () => {
      const gameId = seedWatchedGame(kind, 1007, 'Unknown Earlier Low');
      // Day 1: the only row has no known historical low (foreign-currency low or backfill).
      seedPriceSnapshot(testDb, gameId, {
        store: 'steam', snapshotDate: '2026-12-20', priceCurrent: 12, priceRegular: 20,
        discountPercent: 40, historicalLowPrice: null, dealScore: 80,
        observedAt: '2026-12-20T12:00:00.000Z', createdAt: '2026-12-20 12:00:00',
      });
      // Day 2: $10, then $5 later the same day.
      seedPriceSnapshot(testDb, gameId, {
        store: 'gog', snapshotDate: '2026-12-21', priceCurrent: 10, priceRegular: 20,
        discountPercent: 50, historicalLowPrice: 10, isHistoricalLow: true, dealScore: 85,
        observedAt: '2026-12-21T01:00:00.000Z', createdAt: '2026-12-21 01:00:00',
      });
      seedPriceSnapshot(testDb, gameId, {
        store: 'steam', snapshotDate: '2026-12-21', priceCurrent: 5, priceRegular: 20,
        discountPercent: 75, historicalLowPrice: 5, isHistoricalLow: true, dealScore: 90,
        observedAt: '2026-12-21T13:00:00.000Z', createdAt: '2026-12-21 13:00:00',
      });

      expect(readRows(kind)[0]).toMatchObject({ gameId, store: 'steam', currentPrice: 5, prevHistoricalLowPrice: 10 });
      const sent = evaluateRun(kind).notifications;
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ type: 'individual', gameId, alertPayload: { currentPrice: 5 } });
      sent[0].onSent();
      expect(evaluateRun(kind).notifications).toEqual([]);
    });

    it(`${kind}: a later earlier-date row with a NULL historical low does not hide the known earlier-date low`, () => {
      const gameId = seedWatchedGame(kind, 1008, 'Known Then Unknown Low');
      // Day 1: a known $10 low, then a later day-1 row with no known low.
      seedPriceSnapshot(testDb, gameId, {
        store: 'steam', snapshotDate: '2026-12-20', priceCurrent: 10, priceRegular: 20,
        discountPercent: 50, historicalLowPrice: 10, isHistoricalLow: true, dealScore: 85,
        observedAt: '2026-12-20T06:00:00.000Z', createdAt: '2026-12-20 06:00:00',
      });
      seedPriceSnapshot(testDb, gameId, {
        store: 'gog', snapshotDate: '2026-12-20', priceCurrent: 11, priceRegular: 20,
        discountPercent: 45, historicalLowPrice: null, dealScore: 80,
        observedAt: '2026-12-20T18:00:00.000Z', createdAt: '2026-12-20 18:00:00',
      });
      // Day 2: $5.
      seedPriceSnapshot(testDb, gameId, {
        store: 'steam', snapshotDate: '2026-12-21', priceCurrent: 5, priceRegular: 20,
        discountPercent: 75, historicalLowPrice: 5, isHistoricalLow: true, dealScore: 90,
        observedAt: '2026-12-21T13:00:00.000Z', createdAt: '2026-12-21 13:00:00',
      });

      expect(readRows(kind)[0]).toMatchObject({ gameId, store: 'steam', currentPrice: 5, prevHistoricalLowPrice: 10 });
      const sent = evaluateRun(kind).notifications;
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ type: 'individual', gameId, alertPayload: { currentPrice: 5 } });
      sent[0].onSent();
      expect(evaluateRun(kind).notifications).toEqual([]);
    });

    it(`${kind}: a $5 low after $20 and $15 earlier the same day, with no earlier day, is never a new low`, () => {
      const gameId = threeSameDayObservations(kind);

      const rows = readRows(kind);
      expect(rows).toHaveLength(1);
      // The reader's baseline is the $15 row observed earlier today.
      expect(rows[0]).toMatchObject({ gameId, store: 'steam', currentPrice: 5, historicalLowPrice: 5, prevHistoricalLowPrice: 15 });

      // History begins today, so the shared classification calls it the first recorded
      // price: no immediate new-low alert, on this run or the next.
      expect(evaluateRun(kind).notifications.filter((n) => n.type === 'individual')).toEqual([]);
      expect(evaluateRun(kind).notifications.filter((n) => n.type === 'individual')).toEqual([]);
    });

    it(`${kind}: a same-date row observed with or after the current row, or with NULL observed_at, is never the baseline`, () => {
      const gameId = seedWatchedGame(kind, 1002, 'Same-Date Siblings');
      seedPriceSnapshot(testDb, gameId, {
        store: 'steam', snapshotDate: '2026-12-20', priceCurrent: 10, priceRegular: 20,
        discountPercent: 50, historicalLowPrice: 10, isHistoricalLow: true, dealScore: 80,
        observedAt: '2026-12-20T12:00:00.000Z', createdAt: '2026-12-20 12:00:00',
      });
      // Backfill row on the current date: unknown time of day.
      seedPriceSnapshot(testDb, gameId, {
        store: 'humble', snapshotDate: '2026-12-21', priceCurrent: 1, priceRegular: 20,
        discountPercent: 95, historicalLowPrice: 1, isHistoricalLow: true, dealScore: 99,
        observedAt: null, createdAt: '2026-12-21 00:00:00',
      });
      // Same observed_at as the current row; loses the tie on price.
      seedPriceSnapshot(testDb, gameId, {
        store: 'epic', snapshotDate: '2026-12-21', priceCurrent: 6, priceRegular: 20,
        discountPercent: 70, historicalLowPrice: 20, isHistoricalLow: true, dealScore: 85,
        observedAt: '2026-12-21T18:00:00.000Z', createdAt: '2026-12-21 18:00:00',
      });
      // The current (latest) row.
      seedPriceSnapshot(testDb, gameId, {
        store: 'gog', snapshotDate: '2026-12-21', priceCurrent: 4, priceRegular: 20,
        discountPercent: 80, historicalLowPrice: 4, isHistoricalLow: true, dealScore: 90,
        observedAt: '2026-12-21T18:00:00.000Z', createdAt: '2026-12-21 18:00:00',
      });

      const rows = readRows(kind);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ gameId, store: 'gog', currentPrice: 4, prevHistoricalLowPrice: 10 });
      const sent = evaluateRun(kind).notifications;
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ type: 'individual', gameId, alertPayload: { currentPrice: 4 } });
    });

    it(`${kind}: with one row today, yesterday's low is still the baseline`, () => {
      const gameId = seedWatchedGame(kind, 1003, 'Earlier Date Baseline');
      seedPriceSnapshot(testDb, gameId, {
        store: 'steam', snapshotDate: '2026-12-20', priceCurrent: 10, priceRegular: 20,
        discountPercent: 50, historicalLowPrice: 10, isHistoricalLow: true, dealScore: 80,
        observedAt: '2026-12-20T12:00:00.000Z', createdAt: '2026-12-20 12:00:00',
      });
      seedPriceSnapshot(testDb, gameId, {
        store: 'steam', snapshotDate: '2026-12-21', priceCurrent: 4, priceRegular: 20,
        discountPercent: 80, historicalLowPrice: 4, isHistoricalLow: true, dealScore: 90,
        observedAt: '2026-12-21T18:00:00.000Z', createdAt: '2026-12-21 18:00:00',
      });

      const rows = readRows(kind);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ gameId, currentPrice: 4, prevHistoricalLowPrice: 10 });
      const sent = evaluateRun(kind).notifications;
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ type: 'individual', gameId, alertPayload: { currentPrice: 4 } });
    });

    it(`${kind}: the first-ever observation still has no baseline`, () => {
      const gameId = seedWatchedGame(kind, 1004, 'First Observation');
      seedPriceSnapshot(testDb, gameId, {
        store: 'steam', snapshotDate: '2026-12-21', priceCurrent: 4, priceRegular: 20,
        discountPercent: 80, historicalLowPrice: 4, isHistoricalLow: true, dealScore: 90,
        observedAt: '2026-12-21T18:00:00.000Z', createdAt: '2026-12-21 18:00:00',
      });

      const rows = readRows(kind);
      expect(rows).toHaveLength(1);
      expect(rows[0].prevHistoricalLowPrice).toBeNull();
      expect(evaluateRun(kind).notifications.filter((n) => n.type === 'individual')).toEqual([]);
    });
  }
});
