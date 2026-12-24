/**
 * Test database utilities.
 *
 * Creates isolated in-memory SQLite databases with schema applied
 * for integration testing of query functions.
 */

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { and, eq } from 'drizzle-orm';
import * as schema from './schema';

/**
 * Schema DDL matching the production ensureSchema() from index.ts,
 * plus columns added via migrations.
 */
const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS games (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    steam_app_id INTEGER NOT NULL UNIQUE,
    itad_game_id TEXT,
    title TEXT NOT NULL,
    description TEXT,
    short_description TEXT,
    header_image_url TEXT,
    capsule_image_url TEXT,
    release_date TEXT,
    developer TEXT,
    publisher TEXT,
    review_score INTEGER,
    review_count INTEGER,
    review_description TEXT,
    hltb_id INTEGER,
    hltb_main REAL,
    hltb_main_extra REAL,
    hltb_completionist REAL,
    hltb_last_updated TEXT,
    hltb_manual INTEGER DEFAULT 0,
    hltb_miss_count INTEGER DEFAULT 0,
    steam_playtime_median REAL,
    steam_playtime_sample_size INTEGER,
    steam_playtime_updated_at TEXT,
    steam_playtime_miss_count INTEGER DEFAULT 0,
    review_last_updated TEXT,
    price_history_backfilled_at INTEGER,
    price_history_miss_count INTEGER DEFAULT 0,
    is_coop INTEGER DEFAULT 0,
    is_multiplayer INTEGER DEFAULT 0,
    is_released INTEGER,
    is_early_access INTEGER,
    metadata_last_updated TEXT,
    source TEXT NOT NULL DEFAULT 'sync',
    last_viewed_at INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    type TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS tag_name_type_idx ON tags (name, type);

  CREATE TABLE IF NOT EXISTS game_tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE
  );
  CREATE UNIQUE INDEX IF NOT EXISTS game_tag_idx ON game_tags (game_id, tag_id);

  CREATE TABLE IF NOT EXISTS user_games (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL DEFAULT 'default',
    game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    is_owned INTEGER DEFAULT 0,
    is_wishlisted INTEGER DEFAULT 0,
    is_watchlisted INTEGER DEFAULT 0,
    is_ignored INTEGER DEFAULT 0,
    wishlist_removed_at TEXT,
    wishlisted_locally INTEGER NOT NULL DEFAULT 0,
    wishlisted_at TEXT,
    auto_alert_disabled INTEGER DEFAULT 0,
    last_auto_alert_at TEXT,
    last_auto_alert_price REAL,
    playtime_minutes INTEGER DEFAULT 0,
    playtime_recent_minutes INTEGER DEFAULT 0,
    last_played TEXT,
    playtime_source TEXT NOT NULL DEFAULT 'hltb',
    playtime_source_chosen_at TEXT,
    personal_interest INTEGER DEFAULT 3,
    interest_rated_at TEXT,
    enjoyment_rating INTEGER,
    enjoyment_rated_at TEXT,
    price_threshold REAL,
    notes TEXT,
    price_paid REAL,
    price_paid_at TEXT,
    price_paid_suggested REAL,
    price_paid_suggestion_dismissed_at TEXT,
    purchased_at TEXT,
    purchased_at_suggested TEXT,
    completion_status TEXT NOT NULL DEFAULT 'unplayed',
    backlog_state TEXT,
    priority INTEGER,
    started_at TEXT,
    abandoned_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS user_game_idx ON user_games (user_id, game_id);
  CREATE INDEX IF NOT EXISTS ug_completion_idx ON user_games (user_id, completion_status);

  CREATE TABLE IF NOT EXISTS price_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    store TEXT NOT NULL,
    price_current REAL NOT NULL,
    price_regular REAL NOT NULL,
    discount_percent INTEGER DEFAULT 0,
    currency TEXT DEFAULT 'USD',
    url TEXT,
    is_historical_low INTEGER DEFAULT 0,
    historical_low_price REAL,
    deal_score INTEGER,
    snapshot_date TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    observed_at TEXT,
    fetched_itad_id TEXT
  );

  CREATE UNIQUE INDEX IF NOT EXISTS ps_game_store_snapshot_idx
    ON price_snapshots (game_id, store, snapshot_date);

  CREATE TABLE IF NOT EXISTS playtime_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL DEFAULT 'default',
    playtime_minutes INTEGER NOT NULL,
    recent_minutes INTEGER DEFAULT 0,
    last_played TEXT,
    snapshot_date TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS pts_game_snapshot_idx
    ON playtime_snapshots (game_id, snapshot_date);
  CREATE UNIQUE INDEX IF NOT EXISTS pts_game_user_snapshot_idx
    ON playtime_snapshots (game_id, user_id, snapshot_date);

  CREATE TABLE IF NOT EXISTS price_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL DEFAULT 'default',
    game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    target_price REAL,
    notify_on_all_time_low INTEGER DEFAULT 1,
    notify_on_threshold INTEGER DEFAULT 1,
    is_active INTEGER DEFAULT 1,
    last_notified_at TEXT,
    notified_price REAL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS alert_user_game_idx ON price_alerts (user_id, game_id);

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    description TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS sync_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    status TEXT NOT NULL,
    items_processed INTEGER DEFAULT 0,
    items_attempted INTEGER DEFAULT 0,
    items_failed INTEGER DEFAULT 0,
    api_calls INTEGER,
    error_message TEXT,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    completed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS user (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    email_verified INTEGER NOT NULL DEFAULT 0,
    image TEXT,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
    updated_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer))
  );

  CREATE TABLE IF NOT EXISTS session (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    token TEXT NOT NULL UNIQUE,
    expires_at INTEGER NOT NULL,
    ip_address TEXT,
    user_agent TEXT,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
    updated_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer))
  );

  CREATE TABLE IF NOT EXISTS account (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    issuer TEXT,
    account_id TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    access_token TEXT,
    refresh_token TEXT,
    id_token TEXT,
    access_token_expires_at INTEGER,
    refresh_token_expires_at INTEGER,
    scope TEXT,
    password TEXT,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
    updated_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer))
  );

  CREATE TABLE IF NOT EXISTS verification (
    id TEXT PRIMARY KEY,
    identifier TEXT NOT NULL,
    value TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
    updated_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer))
  );

  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT,
    link TEXT,
    metadata TEXT,
    created_at INTEGER NOT NULL,
    read_at INTEGER,
    dismissed_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS notif_user_unread_idx ON notifications (user_id, read_at);
  CREATE INDEX IF NOT EXISTS notif_user_created_idx ON notifications (user_id, created_at);

  CREATE TABLE IF NOT EXISTS recommendation_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL DEFAULT 'default',
    game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    bucket TEXT NOT NULL,
    reason TEXT NOT NULL,
    score REAL,
    shown_at TEXT NOT NULL DEFAULT (datetime('now')),
    accepted_at TEXT,
    dismissed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS re_user_game_idx ON recommendation_events (user_id, game_id);
  CREATE INDEX IF NOT EXISTS re_user_shown_idx ON recommendation_events (user_id, shown_at);
`;

export type TestDb = ReturnType<typeof drizzle>;

/**
 * Create a fresh in-memory SQLite database with all tables.
 * Returns the Drizzle ORM instance.
 */
export function createTestDb(): TestDb {
  const sqlite = new Database(':memory:');
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = true');
  sqlite.exec(SCHEMA_SQL);
  return drizzle(sqlite, { schema });
}

/**
 * Seed a game into the test database. Returns the game ID.
 */
export function seedGame(
  db: TestDb,
  overrides: Partial<typeof schema.games.$inferInsert> & { steamAppId: number; title: string }
): number {
  const result = db
    .insert(schema.games)
    .values({
      steamAppId: overrides.steamAppId,
      title: overrides.title,
      headerImageUrl: overrides.headerImageUrl ?? `https://cdn.steam/apps/${overrides.steamAppId}/header.jpg`,
      description: overrides.description,
      reviewScore: overrides.reviewScore,
      reviewCount: overrides.reviewCount,
      reviewDescription: overrides.reviewDescription,
      hltbMain: overrides.hltbMain,
      hltbMainExtra: overrides.hltbMainExtra,
      hltbCompletionist: overrides.hltbCompletionist,
      hltbManual: overrides.hltbManual,
      steamPlaytimeMedian: overrides.steamPlaytimeMedian,
      steamPlaytimeSampleSize: overrides.steamPlaytimeSampleSize,
      steamPlaytimeMissCount: overrides.steamPlaytimeMissCount,
      isCoop: overrides.isCoop,
      isMultiplayer: overrides.isMultiplayer,
      developer: overrides.developer,
      publisher: overrides.publisher,
      releaseDate: overrides.releaseDate,
      isReleased: overrides.isReleased,
      isEarlyAccess: overrides.isEarlyAccess,
      metadataLastUpdated: overrides.metadataLastUpdated,
      itadGameId: overrides.itadGameId,
      priceHistoryBackfilledAt: overrides.priceHistoryBackfilledAt,
      priceHistoryMissCount: overrides.priceHistoryMissCount,
    })
    .returning({ id: schema.games.id })
    .get();
  return result.id;
}

/**
 * Seed a user_games record. Returns the user_game ID.
 */
export function seedUserGame(
  db: TestDb,
  gameId: number,
  overrides: Partial<typeof schema.userGames.$inferInsert> = {}
): number {
  const result = db
    .insert(schema.userGames)
    .values({
      userId: overrides.userId ?? 'default',
      gameId,
      isOwned: overrides.isOwned ?? false,
      isWishlisted: overrides.isWishlisted ?? false,
      isWatchlisted: overrides.isWatchlisted ?? false,
      isIgnored: overrides.isIgnored ?? false,
      wishlistedLocally: overrides.wishlistedLocally ?? false,
      playtimeMinutes: overrides.playtimeMinutes ?? 0,
      personalInterest: overrides.personalInterest ?? 3,
      // Fixtures default to the legacy 'hltb' row; a test asks for 'auto'.
      playtimeSource: overrides.playtimeSource ?? 'hltb',
      playtimeSourceChosenAt: overrides.playtimeSourceChosenAt,
      priceThreshold: overrides.priceThreshold,
      notes: overrides.notes,
      lastPlayed: overrides.lastPlayed,
      pricePaid: overrides.pricePaid,
      pricePaidAt: overrides.pricePaidAt,
      pricePaidSuggested: overrides.pricePaidSuggested,
      pricePaidSuggestionDismissedAt: overrides.pricePaidSuggestionDismissedAt,
      purchasedAt: overrides.purchasedAt,
      purchasedAtSuggested: overrides.purchasedAtSuggested,
      wishlistRemovedAt: overrides.wishlistRemovedAt,
      autoAlertDisabled: overrides.autoAlertDisabled,
      lastAutoAlertAt: overrides.lastAutoAlertAt,
      lastAutoAlertPrice: overrides.lastAutoAlertPrice,
      interestRatedAt: overrides.interestRatedAt,
      enjoymentRating: overrides.enjoymentRating,
      enjoymentRatedAt: overrides.enjoymentRatedAt,
      completionStatus: overrides.completionStatus ?? 'unplayed',
      backlogState: overrides.backlogState,
      priority: overrides.priority,
      startedAt: overrides.startedAt,
      abandonedAt: overrides.abandonedAt,
    })
    .returning({ id: schema.userGames.id })
    .get();
  return result.id;
}

/**
 * Seed a price snapshot. Returns the snapshot ID.
 */
export function seedPriceSnapshot(
  db: TestDb,
  gameId: number,
  overrides: Partial<typeof schema.priceSnapshots.$inferInsert> = {}
): number {
  const result = db
    .insert(schema.priceSnapshots)
    .values({
      gameId,
      store: overrides.store ?? 'steam',
      priceCurrent: overrides.priceCurrent ?? 19.99,
      priceRegular: overrides.priceRegular ?? 39.99,
      discountPercent: overrides.discountPercent ?? 50,
      currency: overrides.currency ?? 'USD',
      url: overrides.url,
      isHistoricalLow: overrides.isHistoricalLow ?? false,
      historicalLowPrice: overrides.historicalLowPrice,
      dealScore: overrides.dealScore,
      snapshotDate: overrides.snapshotDate ?? new Date().toISOString().split('T')[0],
      observedAt: overrides.observedAt,
      fetchedItadId: overrides.fetchedItadId,
      createdAt: overrides.createdAt,
    })
    .returning({ id: schema.priceSnapshots.id })
    .get();
  return result.id;
}

/**
 * Tag a game with a genre (creating the `tags` row if it doesn't already exist
 * in this test DB, so the same genre name can be reused across games/tests
 * without tripping the (name, type) unique index).
 */
export function seedGenre(db: TestDb, gameId: number, genreName: string): void {
  const existing = db
    .select({ id: schema.tags.id })
    .from(schema.tags)
    .where(and(eq(schema.tags.name, genreName), eq(schema.tags.type, 'genre')))
    .get();
  const tagId =
    existing?.id ??
    db.insert(schema.tags).values({ name: genreName, type: 'genre' }).returning({ id: schema.tags.id }).get().id;
  db.insert(schema.gameTags).values({ gameId, tagId }).run();
}

/**
 * Seed a playtime snapshot. Returns the snapshot ID.
 */
export function seedPlaytimeSnapshot(
  db: TestDb,
  gameId: number,
  overrides: Partial<typeof schema.playtimeSnapshots.$inferInsert> = {}
): number {
  const result = db
    .insert(schema.playtimeSnapshots)
    .values({
      gameId,
      userId: overrides.userId ?? 'default',
      playtimeMinutes: overrides.playtimeMinutes ?? 0,
      recentMinutes: overrides.recentMinutes ?? 0,
      lastPlayed: overrides.lastPlayed,
      snapshotDate: overrides.snapshotDate ?? new Date().toISOString().split('T')[0],
    })
    .returning({ id: schema.playtimeSnapshots.id })
    .get();
  return result.id;
}

/**
 * Seed a price alert. Returns the alert ID.
 */
export function seedPriceAlert(
  db: TestDb,
  gameId: number,
  overrides: Partial<typeof schema.priceAlerts.$inferInsert> = {}
): number {
  const result = db
    .insert(schema.priceAlerts)
    .values({
      userId: overrides.userId ?? 'default',
      gameId,
      targetPrice: overrides.targetPrice,
      notifyOnAllTimeLow: overrides.notifyOnAllTimeLow ?? true,
      notifyOnThreshold: overrides.notifyOnThreshold ?? true,
      isActive: overrides.isActive ?? true,
      lastNotifiedAt: overrides.lastNotifiedAt,
      notifiedPrice: overrides.notifiedPrice,
    })
    .returning({ id: schema.priceAlerts.id })
    .get();
  return result.id;
}

/**
 * Seed a setting.
 */
export function seedSetting(db: TestDb, key: string, value: string): void {
  db.insert(schema.settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value } })
    .run();
}

/**
 * Seed a notification row. Returns the notification ID.
 */
export function seedNotification(
  db: TestDb,
  userId: string,
  overrides: Partial<typeof schema.notifications.$inferInsert> = {}
): number {
  const result = db
    .insert(schema.notifications)
    .values({
      userId,
      type: overrides.type ?? 'drain-complete',
      title: overrides.title ?? 'Test notification',
      body: overrides.body ?? null,
      link: overrides.link ?? null,
      metadata: overrides.metadata ?? null,
      createdAt: overrides.createdAt ?? new Date(),
      readAt: overrides.readAt ?? null,
      dismissedAt: overrides.dismissedAt ?? null,
    })
    .returning({ id: schema.notifications.id })
    .get();
  return result.id;
}

/**
 * Seed a user into the test database. Returns the user ID.
 */
export function seedUser(
  db: TestDb,
  overrides: { id?: string; name?: string; email?: string } = {}
): string {
  const id = overrides.id ?? 'test-user-id';
  db.insert(schema.user)
    .values({
      id,
      name: overrides.name ?? 'Test User',
      email: overrides.email ?? 'test@example.com',
    })
    .run();
  return id;
}
