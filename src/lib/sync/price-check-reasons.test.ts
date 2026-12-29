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
const CHECKED_AT = '2026-06-20T04:00:00.000Z';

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
    failedLookup: [{ id: 7 }],
  }, new Date(CHECKED_AT));

  expect([1, 2, 3, 4, 5, 6, 7, 8].map((id) => readMissReason(id, undefined))).toEqual([
    'noId', 'sharedId', 'noAnswer', 'noPrice', 'failedBatch', 'notSaved', 'failedLookup', null,
  ]);
});

it('reads no reason when nothing is stored', () => {
  expect(readMissReason(1, undefined)).toBeNull();
});

it.each([
  ['the day before the check', '2026-06-19', 'noAnswer'],
  ['the day of the check', '2026-06-20', null],
  ['the day after the check', '2026-06-21', null],
])('for a last price on %s (%s) reads %s', (_case, lastPriceDay, expected) => {
  seedSetting(db, KEY, JSON.stringify({ checkedAt: CHECKED_AT, reasons: { 1: 'noAnswer' } }));
  expect(readMissReason(1, lastPriceDay)).toBe(expected);
});

it.each([
  ['not JSON', 'noAnswer'],
  ['null', 'null'],
  ['a list', '["noAnswer","noAnswer"]'],
  ['without a time', '{"reasons":{"1":"noAnswer"}}'],
  ['with a time that is not text', '{"checkedAt":1781928000000,"reasons":{"1":"noAnswer"}}'],
  ['with a time that is no date', '{"checkedAt":"yesterday","reasons":{"1":"noAnswer"}}'],
  ['with a day instead of a time', '{"checkedAt":"2026-06-20","reasons":{"1":"noAnswer"}}'],
  ['without reasons', `{"checkedAt":"${CHECKED_AT}"}`],
  ['with a list of reasons', `{"checkedAt":"${CHECKED_AT}","reasons":["noAnswer","noAnswer"]}`],
  ['with an unknown reason', `{"checkedAt":"${CHECKED_AT}","reasons":{"1":"retired"}}`],
  ['with a reason that is not text', `{"checkedAt":"${CHECKED_AT}","reasons":{"1":["noAnswer"]}}`],
])('reads no reason from a stored value that is %s', (_case, value) => {
  seedSetting(db, KEY, value);
  expect(readMissReason(1, undefined)).toBeNull();
});

it('reads no reason when the settings cannot be read', () => {
  db.run(sql.raw('DROP TABLE settings'));
  expect(readMissReason(1, undefined)).toBeNull();
});
