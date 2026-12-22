import { beforeEach, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { createTestDb, seedSetting } from '../db/test-helpers';
import type { TestDb } from '../db/test-helpers';

let db: TestDb;
vi.mock('@/lib/db/index', async () => ({
  getDb: () => db,
  schema: await vi.importActual('@/lib/db/schema'),
}));

import { readMissReason, saveMissReasons } from './price-check-reasons';

const KEY = 'price_check_miss_reasons';

beforeEach(() => {
  db = createTestDb();
});

it('reads back each reason by game id, and no reason for any other game', () => {
  saveMissReasons({
    noId: [{ id: 1 }],
    sharedId: [{ id: 2 }],
    noAnswer: [{ id: 3 }],
    noPrice: [{ id: 4 }],
    failedBatch: [{ id: 5 }],
    notSaved: [{ id: 6 }],
  });

  expect([1, 2, 3, 4, 5, 6, 7].map(readMissReason)).toEqual([
    'noId', 'sharedId', 'noAnswer', 'noPrice', 'failedBatch', 'notSaved', null,
  ]);
});

it('reads no reason when nothing is stored', () => {
  expect(readMissReason(1)).toBeNull();
});

it.each([
  ['not JSON', 'noAnswer'],
  ['null', 'null'],
  ['a list', '["noAnswer","noAnswer"]'],
  ['an unknown reason', '{"1":"retired"}'],
  ['a reason that is not text', '{"1":["noAnswer"]}'],
])('reads no reason from a stored value that is %s', (_case, value) => {
  seedSetting(db, KEY, value);
  expect(readMissReason(1)).toBeNull();
});

it('reads no reason when the settings cannot be read', () => {
  db.run(sql.raw('DROP TABLE settings'));
  expect(readMissReason(1)).toBeNull();
});
