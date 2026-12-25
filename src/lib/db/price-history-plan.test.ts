import { beforeEach, expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema';
import { createTestDb, seedGame, seedPriceSnapshot } from './test-helpers';
import type { TestDb } from './test-helpers';

let testDb: TestDb;
let statements: Array<{ query: string; params: unknown[] }> = [];

vi.mock('./index', async () => {
  const actualSchema = await vi.importActual('./schema');
  return { getDb: () => testDb, schema: actualSchema };
});

import { getPriceHistory } from './queries';

beforeEach(() => {
  const client = createTestDb().$client;
  // Production has this index (schema.ts); the test DDL leaves it out, and it changes the plan.
  client.exec('CREATE INDEX IF NOT EXISTS ps_game_snapshot_idx ON price_snapshots (game_id, snapshot_date)');
  statements = [];
  testDb = drizzle(client, {
    schema,
    logger: { logQuery: (query, params) => void statements.push({ query, params }) },
  });
});

// The game page runs this read on every open, and the driver blocks the whole
// server while it runs, so its cost must not grow with the other games' prices.
it('getPriceHistory only searches the one game in price_snapshots, never the whole table', () => {
  const gameId = seedGame(testDb, { steamAppId: 1, title: 'Opened' });
  const other = seedGame(testDb, { steamAppId: 2, title: 'Other' });
  for (const id of [gameId, other]) {
    seedPriceSnapshot(testDb, id, { store: 'steam', snapshotDate: '2026-12-01' });
    seedPriceSnapshot(testDb, id, { store: 'gog', snapshotDate: '2026-12-01' });
    seedPriceSnapshot(testDb, id, { store: 'steam', snapshotDate: '2026-12-02' });
  }

  statements = [];
  expect(getPriceHistory(gameId, 5000)).toHaveLength(2);
  expect(statements).toHaveLength(1);
  const [{ query, params }] = statements;
  const plan = testDb.$client.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params) as Array<{ detail: string }>;

  const tableReads = plan.map((step) => step.detail).filter((detail) => /^(SCAN|SEARCH) /.test(detail));
  expect(tableReads).toEqual([
    expect.stringMatching(/^SEARCH ps USING (COVERING )?INDEX \S+ \(game_id=\?/),
    expect.stringMatching(/^SEARCH ps2 USING (COVERING )?INDEX \S+ \(game_id=\?/),
    // The link of the row's own game, for the condition that leaves out earlier links.
    'SEARCH link USING INTEGER PRIMARY KEY (rowid=?)',
    // The first day with a price of the current link, and the mark of each returned price.
    expect.stringMatching(/^SEARCH ps_first USING (COVERING )?INDEX \S+ \(game_id=\?/),
    'SEARCH link USING INTEGER PRIMARY KEY (rowid=?)',
    'SEARCH link USING INTEGER PRIMARY KEY (rowid=?)',
  ]);
});
