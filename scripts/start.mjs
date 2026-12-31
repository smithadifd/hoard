/**
 * Production startup script.
 *
 * Runs Drizzle migrations before starting the Next.js server. The exported
 * runner is also the implementation behind `npm run db:migrate`.
 */

import Database from 'better-sqlite3';
import { readFileSync, existsSync, copyFileSync, mkdirSync, realpathSync } from 'fs';
import { execSync } from 'child_process';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import {
  ACCOUNT_ISSUER_MIGRATION_TAG,
  reconcileAccountIssuerSchema,
} from './account-issuer-migration.mjs';
import { refuseTestMode, isTestMode, requireTestContext } from './test-mode-policy.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const DB_PATH = process.env.DATABASE_URL || join(ROOT, 'data', 'hoard.db');
const MIGRATIONS_DIR = join(ROOT, 'drizzle');
const DEMO_MODE = process.env.DEMO_MODE === 'true';
const DEMO_SEED_PATH = join(ROOT, 'data', 'demo', 'demo-seed.db');

const RELEASE_STATUS_MIGRATION_TAG = '0020_release_status';
const OBSERVED_AT_MIGRATION_TAG = '0022_observed_at';
const NOTIFICATION_PRICES_MIGRATION_TAG = '0023_notification_prices';
const PLAYTIME_SOURCE_CHOSEN_AT_MIGRATION_TAG = '0024_playtime_source_chosen_at';
const PRICE_LINK_MIGRATION_TAG = '0025_price_link';

/**
 * Inspect and alter under the same write lock, then journal in that transaction.
 * A stopped or failed attempt rolls back both; another starter must reread the
 * journal after acquiring the lock rather than trust its earlier applied set.
 */
function migrateReleaseStatus(db, sqlContent) {
  return db.transaction(() => {
    const alreadyApplied = db
      .prepare('SELECT 1 FROM __drizzle_migrations WHERE hash = ? LIMIT 1')
      .get(RELEASE_STATUS_MIGRATION_TAG) !== undefined;
    const columns = db.prepare('PRAGMA table_xinfo(games)').all();
    if (columns.length === 0) throw new Error('Missing games table for release-status migration');
    let column = columns.find((candidate) => candidate.name.toLowerCase() === 'is_released');
    if (!column) {
      if (alreadyApplied) {
        throw new Error('Applied release-status migration is missing games.is_released');
      }
      db.exec(sqlContent);
      column = db.prepare('PRAGMA table_xinfo(games)').all()
        .find((candidate) => candidate.name.toLowerCase() === 'is_released');
    }
    if (
      !column ||
      column.type.toUpperCase() !== 'INTEGER' ||
      column.notnull !== 0 ||
      (column.dflt_value !== null && column.dflt_value.toUpperCase() !== 'NULL') ||
      column.pk !== 0 ||
      column.hidden !== 0
    ) {
      throw new Error('Incompatible games.is_released schema: expected a nullable INTEGER with no non-NULL default');
    }
    if (alreadyApplied) return false;
    db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(
      RELEASE_STATUS_MIGRATION_TAG,
      Date.now(),
    );
    return true;
  }).immediate();
}

/**
 * Additive columns, journaled independently per migration. Inspect each present
 * table under the same lock and add only absent columns. Account-only databases
 * skip absent tables. Existing rows stay NULL.
 */
function migrateAdditiveColumns(db, tag, additions) {
  return db.transaction(() => {
    const alreadyApplied = db
      .prepare('SELECT 1 FROM __drizzle_migrations WHERE hash = ? LIMIT 1')
      .get(tag) !== undefined;
    for (const [tableName, columnName, type] of additions) {
      const table = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(tableName);
      if (!table) continue;
      let column = db.prepare(`PRAGMA table_xinfo(${tableName})`).all()
        .find((candidate) => candidate.name.toLowerCase() === columnName);
      if (!column) {
        if (alreadyApplied) {
          throw new Error(`Applied ${tag} migration is missing ${tableName}.${columnName}`);
        }
        db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${type}`);
        column = db.prepare(`PRAGMA table_xinfo(${tableName})`).all()
          .find((candidate) => candidate.name.toLowerCase() === columnName);
      }
      if (
        !column ||
        column.type.toUpperCase() !== type ||
        column.notnull !== 0 ||
        (column.dflt_value !== null && column.dflt_value.toUpperCase() !== 'NULL') ||
        column.pk !== 0 ||
        column.hidden !== 0
      ) {
        throw new Error(`Incompatible ${tableName}.${columnName} schema: expected a nullable ${type} with no non-NULL default`);
      }
    }
    if (alreadyApplied) return false;
    db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(
      tag,
      Date.now(),
    );
    return true;
  }).immediate();
}

function seedDemoData() {
  if (!DEMO_MODE) return;

  const dataDir = dirname(DB_PATH);
  mkdirSync(dataDir, { recursive: true });

  if (!existsSync(DB_PATH) || isDatabaseEmpty()) {
    if (existsSync(DEMO_SEED_PATH)) {
      console.log('[startup] Demo mode: copying seed database');
      copyFileSync(DEMO_SEED_PATH, DB_PATH);
    } else {
      console.log('[startup] Demo mode: no seed DB found at', DEMO_SEED_PATH);
    }
  }

  console.log('[startup] Demo mode: running seed script');
  execSync(`node ${join(ROOT, 'scripts', 'seed-demo.mjs')}`, {
    stdio: 'inherit',
    env: { ...process.env, DATABASE_URL: DB_PATH },
  });
}

function isDatabaseEmpty() {
  try {
    const db = new Database(DB_PATH);
    const row = db.prepare("SELECT COUNT(*) as c FROM sqlite_master WHERE type='table' AND name='games'").get();
    const isEmpty = !row || row.c === 0;
    db.close();
    return isEmpty;
  } catch {
    return true;
  }
}

/**
 * Apply every pending migration and close the runner-owned connection.
 * Hooks are dependency-injected for integration tests; production supplies none.
 */
export async function runMigrations({
  dbPath = DB_PATH,
  afterAppliedTagsRead,
  beforeConnectionClose,
} = {}) {
  if (isTestMode()) {
    const context = requireTestContext();
    if (dbPath !== context.database) throw new Error('Migration path differs from test database');
  }
  console.log('[startup] Running database migrations...');

  const db = new Database(dbPath);
  let completed = false;
  try {
    db.pragma('journal_mode = WAL');
    db.exec(`
      CREATE TABLE IF NOT EXISTS __drizzle_migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        hash TEXT NOT NULL,
        created_at NUMERIC
      )
    `);

    const journalPath = join(MIGRATIONS_DIR, 'meta', '_journal.json');
    if (!existsSync(journalPath)) {
      console.log('[startup] No migration journal found, skipping migrations');
      completed = true;
      return;
    }

    const journal = JSON.parse(readFileSync(journalPath, 'utf-8'));
    const applied = new Set(
      db.prepare('SELECT hash FROM __drizzle_migrations').all().map((row) => row.hash),
    );
    await afterAppliedTagsRead?.({ db, applied });

    let migrationsRan = 0;
    for (const entry of journal.entries) {
      const tag = entry.tag;
      // Revalidate schema-aware repairs even when a journal marker already exists.
      if (
        applied.has(tag) &&
        tag !== RELEASE_STATUS_MIGRATION_TAG &&
        tag !== OBSERVED_AT_MIGRATION_TAG &&
        tag !== NOTIFICATION_PRICES_MIGRATION_TAG &&
        tag !== PLAYTIME_SOURCE_CHOSEN_AT_MIGRATION_TAG &&
        tag !== PRICE_LINK_MIGRATION_TAG
      ) continue;

      if (tag === ACCOUNT_ISSUER_MIGRATION_TAG) {
        console.log(`[startup] Applying migration: ${tag}`);
        const result = reconcileAccountIssuerSchema(db, {
          journal: {
            isApplied: (candidate) =>
              db.prepare('SELECT 1 FROM __drizzle_migrations WHERE hash = ? LIMIT 1').get(candidate) !==
              undefined,
            markApplied: (candidate) => {
              db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(
                candidate,
                Date.now(),
              );
            },
          },
        });
        if (result.status === 'applied') migrationsRan++;
        continue;
      }

      const sqlPath = join(MIGRATIONS_DIR, `${tag}.sql`);
      if (!existsSync(sqlPath)) {
        throw new Error(`Migration file missing: ${tag}.sql`);
      }
      const sqlContent = readFileSync(sqlPath, 'utf-8');

      if (tag === RELEASE_STATUS_MIGRATION_TAG) {
        if (migrateReleaseStatus(db, sqlContent)) migrationsRan++;
        continue;
      }

      if (tag === OBSERVED_AT_MIGRATION_TAG) {
        if (migrateAdditiveColumns(db, tag, [['price_snapshots', 'observed_at', 'TEXT']])) migrationsRan++;
        continue;
      }

      if (tag === NOTIFICATION_PRICES_MIGRATION_TAG) {
        if (migrateAdditiveColumns(db, tag, [
          ['price_alerts', 'notified_price', 'REAL'],
          ['user_games', 'last_auto_alert_price', 'REAL'],
        ])) migrationsRan++;
        continue;
      }

      if (tag === PLAYTIME_SOURCE_CHOSEN_AT_MIGRATION_TAG) {
        if (migrateAdditiveColumns(db, tag, [
          ['user_games', 'playtime_source_chosen_at', 'TEXT'],
        ])) migrationsRan++;
        continue;
      }

      if (tag === PRICE_LINK_MIGRATION_TAG) {
        if (migrateAdditiveColumns(db, tag, [['price_snapshots', 'fetched_itad_id', 'TEXT']])) migrationsRan++;
        continue;
      }

      if (entry.idx === 0) {
        const tableExists = db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='games'")
          .get();
        if (tableExists) {
          console.log(`[startup] Tables already exist, marking initial migration as applied: ${tag}`);
          db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(
            tag,
            Date.now(),
          );
          continue;
        }
      }

      const statements = sqlContent.split('--> statement-breakpoint');
      // Recheck the journal under the write lock (BEGIN IMMEDIATE): another
      // starter may have applied this migration after the applied set above was
      // read. Statements and journal row commit together, so a stopped attempt
      // leaves neither and a rerun applies the migration exactly once.
      const runAll = db.transaction(() => {
        const alreadyApplied = db
          .prepare('SELECT 1 FROM __drizzle_migrations WHERE hash = ? LIMIT 1')
          .get(tag) !== undefined;
        if (alreadyApplied) return false;
        console.log(`[startup] Applying migration: ${tag}`);
        for (const statement of statements) {
          const trimmed = statement.trim();
          if (trimmed) db.exec(trimmed);
        }
        db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(
          tag,
          Date.now(),
        );
        return true;
      });
      if (runAll.immediate()) migrationsRan++;
    }

    if (migrationsRan > 0) {
      console.log(`[startup] Applied ${migrationsRan} migration(s)`);
    } else {
      console.log('[startup] Database is up to date');
    }
    completed = true;
  } finally {
    try {
      if (completed) await beforeConnectionClose?.(db);
    } finally {
      db.close();
    }
  }
}

async function main() {
  refuseTestMode('Container startup');
  const migrationOnly = process.argv.includes('--migrate-only');
  if (!migrationOnly) {
    try {
      seedDemoData();
    } catch (error) {
      console.error('[startup] Demo seeding failed:', error);
    }
  }

  try {
    await runMigrations();
  } catch (error) {
    console.error('[startup] Migration failed:', error);
    process.exitCode = 1;
    return;
  }

  if (migrationOnly) return;

  console.log('[startup] Starting Next.js server...');
  await import('../server.js');
}

const isMain =
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isMain) await main();
