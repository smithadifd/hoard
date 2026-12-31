import Database from 'better-sqlite3';
import { hashPassword } from 'better-auth/crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isTestMode, requireTestContext } from './test-mode-policy.mjs';
import { prepareFixtureRun } from './test-mode.mjs';
import { calculateDealScore, resolvePurchaseBasis } from '../src/lib/scoring/engine';
import { ensureSchema } from '../src/lib/db';

export async function seedFixtures(): Promise<void> {
  if (!isTestMode()) throw new Error('Fixture seeding requires HOARD_TEST_MODE=true');
  if (!process.env.HOARD_TEST_CONTEXT) {
    const { context, env } = prepareFixtureRun();
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/seed.ts'], { env, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('Fixture seeding failed');
    console.log(`Fixture sign-in: ${context.email} ${context.password}`);
    return;
  }
  const context = requireTestContext();
  if (lstatSync(context.database).size !== 0) throw new Error('Fixture seeding requires a new empty database');
  // Keep the ESM migration runner out of tsx's CommonJS import lowering.
  const { runMigrations } = await import('./start.mjs');
  await runMigrations({ dbPath: context.database });
  const password = await hashPassword(context.password);
  const db = new Database(context.database, { fileMustExist: true });
  const now = Date.now();
  const ago = (days: number): string => new Date(now - days * 86_400_000).toISOString();
  const userId = 'fixture-player';
  try {
    ensureSchema(db);
    db.pragma('foreign_keys = ON');
    db.transaction(() => {
      db.prepare('INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
        .run(userId, 'Fixture Player', context.email, now, now);
      db.prepare('INSERT INTO account (id, user_id, account_id, provider_id, password, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('fixture-account', userId, userId, 'credential', password, now, now);
      const genres = ['Adventure', 'Strategy', 'Puzzle', 'Simulation', 'RPG', 'Action'];
      genres.forEach((genre, i) => db.prepare('INSERT INTO tags (id, name, type) VALUES (?, ?, ?)').run(i + 1, genre, 'genre'));
      const places = ['Lantern', 'Copper', 'Velvet', 'Cloud', 'Moss', 'Quartz', 'Paper', 'Amber', 'Cobalt', 'Silver'];
      const journeys = ['Circuit', 'Harbor', 'Orchard', 'Labyrinth', 'Observatory', 'Expedition'];
      const states = ['unplayed', 'playing', 'beaten', 'completed', 'abandoned'];
      for (let i = 0; i < 60; i++) {
        const id = i + 1;
        const title = `${places[i % 10]} ${journeys[Math.floor(i / 10)]}`;
        const story = 3 + i % 27;
        const median = story * 1.6;
        const released = i < 57;
        const review = 60 + i % 39;
        const interest = 1 + i % 5;
        const lowest = 4 + i % 20;
        const current = lowest + (i === 36 ? 0.03 : 0);
        const regular = current * 2;
        const created = ago(1 + i % 30);
        db.prepare(`INSERT INTO games (id, steam_app_id, title, description, short_description,
          release_date, developer, publisher, review_score, review_count, review_description,
          hltb_main, hltb_main_extra, hltb_completionist, hltb_manual, steam_playtime_median,
          steam_playtime_sample_size, steam_playtime_updated_at, review_last_updated,
          metadata_last_updated, is_released, is_coop, is_multiplayer, source, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 120, ?, ?, ?, ?, ?, ?, 'sync', ?, ?)`)
          .run(id, 900000000 + id, title,
            `${title} is an invented expedition through a clockwork landscape. Choose a route, solve mechanical puzzles, and restore a quiet observatory. All characters, places and prices are synthetic.`,
            'An invented clockwork expedition with branching routes and cooperative puzzles.',
            ago(released ? 100 + i : -30 - i).slice(0, 10), 'Fixture Workshop', 'Fixture Workshop', review, 100 + i * 20,
            review >= 80 ? 'Very Positive' : 'Mostly Positive', story, story * 1.5, story * 2,
            median, ago(0), ago(0), ago(0), Number(released), Number(i % 3 === 0), Number(i % 4 === 0), created, ago(0));
        db.prepare('INSERT INTO game_tags (game_id, tag_id) VALUES (?, ?)').run(id, i % 6 + 1);
        if (i === 0) db.prepare('INSERT INTO game_tags (game_id, tag_id) VALUES (?, ?)').run(id, 3);
        const owned = i < 36;
        const played = owned && i % 5 !== 0 ? 60 + i * 45 : 0;
        db.prepare(`INSERT INTO user_games (user_id, game_id, is_owned, is_wishlisted, is_watchlisted,
          wishlisted_locally, wishlisted_at, playtime_source, playtime_minutes, playtime_recent_minutes,
          last_played, personal_interest, interest_rated_at, enjoyment_rating, enjoyment_rated_at,
          price_paid, price_paid_at, purchased_at, completion_status, backlog_state, priority, notes, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'auto', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(userId, id, Number(owned), Number(i >= 36 && i < 54), Number(i >= 54), Number(i >= 36 && i < 54),
            i >= 36 ? created : null, played, played ? i * 3 : 0, played ? ago(i % 7) : null,
            interest, created, played ? interest : null, played ? ago(1) : null,
            owned ? current : null, owned ? created : null, owned ? created.slice(0, 10) : null,
            owned ? states[i % states.length] : 'unplayed', owned && i % 7 === 0 ? 'shortlisted' : null,
            owned ? 1 + i % 3 : null, i === 0 ? 'Synthetic notes: explore the observatory route next.' : null, created, ago(0));
        const basis = resolvePurchaseBasis({ playtimePreference: 'auto', hltbMain: story, hltbManual: true,
          steamPlaytimeMedian: median, steamPlaytimeSampleSize: 120, isReleased: released });
        for (let day = 0; day < 8; day++) {
          const price = day === 0 ? current : day === 1 ? lowest : lowest + day % 3 * 2;
          const score = calculateDealScore({ currentPrice: price, regularPrice: regular, historicalLow: lowest,
            reviewPercent: review, hltbMainHours: basis.hours, personalInterest: interest }).overall;
          db.prepare(`INSERT INTO price_snapshots (game_id, store, price_current, price_regular, discount_percent,
            currency, historical_low_price, is_historical_low, deal_score, snapshot_date, observed_at, url)
            VALUES (?, 'steam', ?, ?, ?, 'USD', ?, ?, ?, ?, ?, ?)`)
            .run(id, price, regular, Math.round((1 - price / regular) * 100), lowest, Number(price === lowest), score,
              ago(day * 7).slice(0, 10), ago(day * 7), `https://store.fixture.invalid/games/${id}`);
        }
        if (owned) {
          for (let day = 0; day < 3; day++) db.prepare(`INSERT INTO playtime_snapshots
            (game_id, user_id, playtime_minutes, recent_minutes, snapshot_date) VALUES (?, ?, ?, ?, ?)`)
            .run(id, userId, Math.max(0, played - day * 20), played ? 20 : 0, ago(day).slice(0, 10));
        }
        if (i >= 54) db.prepare(`INSERT INTO price_alerts (user_id, game_id, target_price, is_active)
          VALUES (?, ?, ?, ?)`).run(userId, id, current - 1, Number(i % 2 === 0));
      }
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(`onboarding_state:${userId}`, JSON.stringify({
        wizardCompletedAt: ago(7), steamConnectedAt: ago(7), drainCompletedAt: ago(6), checklistDismissed: true,
      }));
      for (let i = 0; i < 4; i++) db.prepare(`INSERT INTO notifications
        (user_id, type, title, body, link, created_at) VALUES (?, 'system', ?, ?, ?, ?)`)
        .run(userId, `Fixture activity ${i + 1}`, 'Invented dashboard activity for an offline run.', `/games/${i + 1}`, now - i * 3_600_000);
    })();
  } finally {
    db.close();
  }
  console.log('Fixtures ready: 60 titles, 36 owned, 18 wishlist, 6 watchlist');
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  seedFixtures().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Fixture seeding failed');
    process.exitCode = 1;
  });
}
