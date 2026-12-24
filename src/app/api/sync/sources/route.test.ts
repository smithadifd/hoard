import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createTestDb, type TestDb } from '@/lib/db/test-helpers';
import type { SourcesResponse } from '@/lib/sync/api-types';
import { getSourceDef } from '@/lib/sync/sources';

let db: TestDb;
vi.mock('@/lib/db/index', async () => ({
  getDb: () => db,
  schema: await vi.importActual('@/lib/db/schema'),
}));
vi.mock('@/lib/auth-helpers', () => ({
  requireUserIdFromRequest: vi.fn().mockResolvedValue('default'),
}));

import { GET } from './route';

const HISTORY = 'price-history-backfill';

beforeEach(() => {
  db = createTestDb();
});

describe('GET /api/sync/sources run note', () => {
  it('passes on the note of the price history source, and gives no other source one', async () => {
    const res = await GET(new NextRequest('http://localhost/api/sync/sources'));
    expect(res.status).toBe(200);
    const { sources } = ((await res.json()) as { data: SourcesResponse }).data;

    const note = getSourceDef(HISTORY)?.runNote;
    expect(note).toBeTruthy();
    expect(sources.find((s) => s.source === HISTORY)?.runNote).toBe(note);
    expect(sources.filter((s) => 'runNote' in s).map((s) => s.source)).toEqual([HISTORY]);
  });
});
