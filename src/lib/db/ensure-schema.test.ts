import { describe, it, expect, afterAll } from 'vitest';
import { existsSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Point the real getDb()/getConfig() at a throwaway file BEFORE importing them,
// so this test exercises the actual ensureSchema() bootstrap — the zero-config
// path a plain `next dev` boot takes (no migrations run). getConfig() and
// getDb() are both lazy, so setting the env before the first call is enough.
const TMP_DB = path.join(os.tmpdir(), `hoard-ensure-schema-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_URL = TMP_DB;

// NOTE: deliberately NOT mocking './index' — we want the real bootstrap.
import { getDb } from './index';
import { insertPlaytimeSnapshot, getPlaytimeHistory, setCompletionStatus, setPlaytimeSource, updateAlertLastNotified, updateAutoAlertLastNotified, upsertUserGame, updateUserGame } from './queries';

afterAll(() => {
  try {
    getDb().$client.close();
  } catch {
    // already closed
  }
  for (const suffix of ['', '-wal', '-shm']) {
    const f = `${TMP_DB}${suffix}`;
    if (existsSync(f)) {
      try {
        unlinkSync(f);
      } catch {
        // best-effort cleanup
      }
    }
  }
});

describe('ensureSchema bootstrap (dev path, no migrations)', () => {
  it('creates playtime_snapshots and its unique index so the sync write-path works', () => {
    const client = getDb().$client;

    // Table exists straight from the bootstrap.
    const tables = client
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='playtime_snapshots'`)
      .all();
    expect(tables).toHaveLength(1);

    // The unique index exists — without it the ON CONFLICT write-path throws.
    const indexes = client
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='index' AND name='pts_game_user_snapshot_idx'`,
      )
      .all();
    expect(indexes).toHaveLength(1);

    // Drive the real insert (the exact call library-sync makes): a same-day
    // re-insert must dedup rather than throw — proving the unique index is live.
    client.prepare(`INSERT INTO games (steam_app_id, title) VALUES (?, ?)`).run(1, 'Game');
    expect(() => {
      insertPlaytimeSnapshot({ gameId: 1, userId: 'default', playtimeMinutes: 100, snapshotDate: '2026-07-15' });
      insertPlaytimeSnapshot({ gameId: 1, userId: 'default', playtimeMinutes: 999, snapshotDate: '2026-07-15' });
    }).not.toThrow();

    const history = getPlaytimeHistory(1, 'default');
    expect(history).toHaveLength(1); // deduped by the bootstrap's unique index
    expect(history[0].playtimeMinutes).toBe(100);
  });

  it('adds the backlog lifecycle columns + index so the library read + setCompletionStatus work', () => {
    const client = getDb().$client;

    // The five step-a columns are present straight from the dev bootstrap (no
    // db:migrate) — otherwise getEnrichedGames throws "no such column".
    const cols = (client.prepare(`PRAGMA table_info(user_games)`).all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(cols).toEqual(
      expect.arrayContaining(['completion_status', 'backlog_state', 'priority', 'started_at', 'abandoned_at']),
    );

    const indexes = (client.prepare(`PRAGMA index_list(user_games)`).all() as { name: string }[]).map(
      (i) => i.name,
    );
    expect(indexes).toContain('ug_completion_idx');

    // Drive the real write path on the bootstrapped DB — it must not throw.
    const info = client.prepare(`INSERT INTO games (steam_app_id, title) VALUES (?, ?)`).run(99, 'Lifecycle');
    const gameId = Number(info.lastInsertRowid);
    const res = setCompletionStatus(gameId, 'playing', 'default');
    expect(res.ok).toBe(true);

    const row = client
      .prepare(`SELECT completion_status, started_at FROM user_games WHERE game_id = ?`)
      .get(gameId) as { completion_status: string; started_at: string | null };
    expect(row.completion_status).toBe('playing');
    expect(row.started_at).toBeTruthy();
  });

  it('persists announced prices beside both notification stamps on a dev boot', () => {
    const client = getDb().$client;
    const info = client.prepare(`INSERT INTO games (steam_app_id, title) VALUES (?, ?)`).run(100, 'Notification prices');
    const gameId = Number(info.lastInsertRowid);
    client.prepare('INSERT INTO user_games (game_id) VALUES (?)').run(gameId);
    const alert = client.prepare('INSERT INTO price_alerts (game_id) VALUES (?)').run(gameId);
    updateAlertLastNotified(Number(alert.lastInsertRowid), 5);
    updateAutoAlertLastNotified(gameId, 'default', 5);
    // Digest-only stamps must not erase the last individually announced price.
    updateAlertLastNotified(Number(alert.lastInsertRowid));
    updateAutoAlertLastNotified(gameId, 'default');
    expect(client.prepare('SELECT notified_price, last_notified_at FROM price_alerts WHERE game_id = ?').get(gameId))
      .toEqual({ notified_price: 5, last_notified_at: expect.any(String) });
    expect(client.prepare('SELECT last_auto_alert_price, last_auto_alert_at FROM user_games WHERE game_id = ?').get(gameId))
      .toEqual({ last_auto_alert_price: 5, last_auto_alert_at: expect.any(String) });
  });

  it('adds the basis-choice stamp so an explicit selection works without migrations', () => {
    const client = getDb().$client;
    expect(client.prepare(`SELECT type, "notnull", dflt_value FROM pragma_table_xinfo('user_games') WHERE name = ?`).get('playtime_source_chosen_at'))
      .toEqual({ type: 'TEXT', notnull: 0, dflt_value: null });
    const info = client.prepare(`INSERT INTO games (steam_app_id, title) VALUES (?, ?)`).run(102, 'Chosen');
    const gameId = Number(info.lastInsertRowid);
    upsertUserGame(gameId, { isWishlisted: true }, 'default');
    expect(setPlaytimeSource(gameId, 'hltb', 'default')).toBe(true);
    expect(client.prepare('SELECT playtime_source, playtime_source_chosen_at FROM user_games WHERE game_id = ?').get(gameId))
      .toEqual({ playtime_source: 'hltb', playtime_source_chosen_at: expect.any(String) });
  });

  it('adds the purchase-date columns so a dated price confirm works without migrations', () => {
    const client = getDb().$client;
    const cols = (client.prepare(`PRAGMA table_info(user_games)`).all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(cols).toEqual(expect.arrayContaining(['purchased_at', 'purchased_at_suggested']));

    const info = client.prepare(`INSERT INTO games (steam_app_id, title) VALUES (?, ?)`).run(101, 'Dated');
    const gameId = Number(info.lastInsertRowid);
    upsertUserGame(gameId, { isOwned: true }, 'default');
    expect(updateUserGame(gameId, { pricePaid: 9.99, purchasedAt: '2015-03-02' }, 'default')).toBe(true);

    const row = client
      .prepare(`SELECT purchased_at FROM user_games WHERE game_id = ?`)
      .get(gameId) as { purchased_at: string | null };
    expect(row.purchased_at).toBe('2015-03-02');
  });
});
