import { describe, it, expect, vi, beforeEach } from 'vitest';
import { POST } from './route';

vi.mock('@/lib/auth-helpers', () => ({
  requireUserIdFromRequest: vi.fn().mockResolvedValue('test-user-id'),
}));

vi.mock('@/lib/db/queries', () => ({
  getGameBackfillState: vi.fn(),
  bulkUpdateGameItadIds: vi.fn(),
  markPriceHistoryBackfilled: vi.fn(),
  incrementPriceHistoryMissCount: vi.fn(),
  PRICE_HISTORY_GIVE_UP_MISSES: 3,
}));

vi.mock('@/lib/itad/client', async () => ({
  ...(await vi.importActual<typeof import('@/lib/itad/client')>('@/lib/itad/client')),
  getITADClient: vi.fn(() => ({ lookupBySteamAppId: mockLookup })),
}));

vi.mock('@/lib/sync/prices-history', () => ({
  backfillPriceHistory: vi.fn(),
}));

import {
  getGameBackfillState,
  bulkUpdateGameItadIds,
  markPriceHistoryBackfilled,
  incrementPriceHistoryMissCount,
} from '@/lib/db/queries';
import { ITADApiError, ITADLookupError } from '@/lib/itad/client';
import { backfillPriceHistory } from '@/lib/sync/prices-history';

const mockState = vi.mocked(getGameBackfillState);
const mockBulkItad = vi.mocked(bulkUpdateGameItadIds);
const mockMarkDone = vi.mocked(markPriceHistoryBackfilled);
const mockMiss = vi.mocked(incrementPriceHistoryMissCount);
const mockBackfill = vi.mocked(backfillPriceHistory);
const mockLookup = vi.fn();

function makeParams(id: string) {
  return { params: Promise.resolve({ id }) };
}
function post(id: string) {
  return POST(new Request(`http://localhost/api/games/${id}/prices/ensure-history`, { method: 'POST' }), makeParams(id));
}

describe('POST /api/games/:id/prices/ensure-history', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 404 when the game does not exist', async () => {
    mockState.mockReturnValue(null);
    const res = await post('999');
    expect(res.status).toBe(404);
  });

  it('no-ops when already backfilled (does not hit ITAD)', async () => {
    mockState.mockReturnValue({
      id: 1, steamAppId: 440, itadGameId: 'tf2',
      priceHistoryBackfilledAt: new Date(), priceHistoryMissCount: 0,
      releaseDate: null, earliestSnapshotDate: null,
    });
    const res = await post('1');
    const body = await res.json();
    expect(body.data.status).toBe('already-backfilled');
    expect(mockBackfill).not.toHaveBeenCalled();
    expect(mockLookup).not.toHaveBeenCalled();
  });

  it('no-ops once the miss-count give-up threshold is reached', async () => {
    mockState.mockReturnValue({
      id: 1, steamAppId: 440, itadGameId: null,
      priceHistoryBackfilledAt: null, priceHistoryMissCount: 3,
      releaseDate: null, earliestSnapshotDate: null,
    });
    const res = await post('1');
    const body = await res.json();
    expect(body.data.status).toBe('gave-up');
    expect(mockLookup).not.toHaveBeenCalled();
  });

  it('resolves ITAD link, backfills, and stamps the marker on success', async () => {
    mockState.mockReturnValue({
      id: 1, steamAppId: 440, itadGameId: null,
      priceHistoryBackfilledAt: null, priceHistoryMissCount: 0,
      releaseDate: null, earliestSnapshotDate: null,
    });
    mockLookup.mockResolvedValue({ found: true, game: { id: 'tf2' } });
    mockBackfill.mockResolvedValue({ gameId: 1, events: 12, inserted: 10, skipped: 2, unusable: 0, syncLogId: 1 });

    const res = await post('1');
    const body = await res.json();

    expect(mockBulkItad).toHaveBeenCalledWith([{ steamAppId: 440, itadGameId: 'tf2' }]);
    expect(mockBackfill).toHaveBeenCalledWith(1, expect.objectContaining({ since: expect.any(Date) }));
    expect(mockMarkDone).toHaveBeenCalledWith(1, 'tf2');
    expect(body.data.status).toBe('backfilled');
    expect(body.data.inserted).toBe(10);
  });

  it('increments miss count (and does NOT stamp backfilled) when ITAD has no match', async () => {
    mockState.mockReturnValue({
      id: 1, steamAppId: 440, itadGameId: null,
      priceHistoryBackfilledAt: null, priceHistoryMissCount: 0,
      releaseDate: null, earliestSnapshotDate: null,
    });
    mockLookup.mockResolvedValue({ found: false, game: null });

    const res = await post('1');
    const body = await res.json();

    expect(body.data.status).toBe('no-itad-link');
    expect(mockMiss).toHaveBeenCalledWith(1, null);
    expect(mockMarkDone).not.toHaveBeenCalled();
    expect(mockBackfill).not.toHaveBeenCalled();
  });

  it('increments miss count when the backfill throws', async () => {
    mockState.mockReturnValue({
      id: 1, steamAppId: 440, itadGameId: 'tf2',
      priceHistoryBackfilledAt: null, priceHistoryMissCount: 1,
      releaseDate: null, earliestSnapshotDate: null,
    });
    mockBackfill.mockRejectedValue(new Error('ITAD 500'));

    const res = await post('1');
    expect(res.status).toBe(500);
    expect(mockMiss).toHaveBeenCalledWith(1, 'tf2');
    expect(mockMarkDone).not.toHaveBeenCalled();
  });

  it.each([
    ['fails', new ITADLookupError(440, new Error('no answer'))],
    ['is refused for the key', new ITADApiError(403, 'Forbidden')],
  ])('counts no miss when the lookup %s, and says so', async (_case, error) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockState.mockReturnValue({
      id: 1, steamAppId: 440, itadGameId: null,
      priceHistoryBackfilledAt: null, priceHistoryMissCount: 2,
      releaseDate: null, earliestSnapshotDate: null,
    });
    mockLookup.mockRejectedValue(error);

    const body = await (await post('1')).json();

    expect(body.data).toEqual({ status: 'lookup-failed', itadLinked: false, missCount: 2 });
    expect(mockMiss).not.toHaveBeenCalled();
    expect(mockMarkDone).not.toHaveBeenCalled();
  });

  it.each([
    ['a 503', new ITADApiError(503, ''), 0],
    ['a refused key', new ITADApiError(401, ''), 0],
    ['a failed lookup of a linked game', new ITADLookupError(440, new Error('no answer')), 0],
    ['any other error', new Error('no answer'), 1],
  ])('after %s from the history fetch counts the right number of misses', async (_case, error, misses) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockState.mockReturnValue({
      id: 1, steamAppId: 440, itadGameId: 'tf2',
      priceHistoryBackfilledAt: null, priceHistoryMissCount: 1,
      releaseDate: null, earliestSnapshotDate: null,
    });
    mockBackfill.mockRejectedValue(error);

    expect((await post('1')).status).toBe(500);
    expect(mockMiss).toHaveBeenCalledTimes(misses);
    expect(mockMarkDone).not.toHaveBeenCalled();
  });

  describe('says whether the game is linked and how many misses it has, from the one row read', () => {
    type State = NonNullable<ReturnType<typeof getGameBackfillState>>;
    const state = (over: Partial<State>): State => ({
      id: 1, steamAppId: 440, itadGameId: 'tf2',
      priceHistoryBackfilledAt: null, priceHistoryMissCount: 0,
      releaseDate: null, earliestSnapshotDate: null, ...over,
    });
    const result = { gameId: 1, events: 2, inserted: 2, skipped: 0, unusable: 0, syncLogId: 1 };
    const recent = () => new Date(Date.now() - 86_400_000);

    async function reply(row: State) {
      mockState.mockReturnValue(row);
      const body = await (await post('1')).json();
      expect(mockState).toHaveBeenCalledTimes(1);
      return body.data;
    }

    it.each<[string, Partial<State>, { itadLinked: boolean; missCount: number }]>([
      ['already-backfilled', { priceHistoryMissCount: 2 }, { itadLinked: true, missCount: 2 }],
      ['already-backfilled', { itadGameId: null }, { itadLinked: false, missCount: 0 }],
      ['cooling-down', { releaseDate: 'Apr 15, 2021', priceHistoryMissCount: 1 }, { itadLinked: true, missCount: 1 }],
      ['gave-up', { releaseDate: 'Apr 15, 2021', itadGameId: null, priceHistoryMissCount: 3 }, { itadLinked: false, missCount: 3 }],
    ])('%s (%#)', async (status, over, expected) => {
      expect(await reply(state({ priceHistoryBackfilledAt: recent(), ...over }))).toEqual({ status, ...expected });
    });

    it('no-itad-link counts the miss this call added', async () => {
      mockLookup.mockResolvedValue(null);
      expect(await reply(state({ itadGameId: null, priceHistoryMissCount: 1 })))
        .toEqual({ status: 'no-itad-link', itadLinked: false, missCount: 2 });
    });

    it('backfilled is linked, by the link this call found, with no misses left', async () => {
      mockLookup.mockResolvedValue({ found: true, game: { id: 'tf2' } });
      mockBackfill.mockResolvedValue(result);
      expect(await reply(state({ itadGameId: null, priceHistoryMissCount: 2 })))
        .toEqual({ status: 'backfilled', inserted: 2, events: 2, itadLinked: true, missCount: 0 });
    });

    it('in-progress reports the row as it is', async () => {
      let finish!: (value: typeof result) => void;
      mockBackfill.mockReturnValue(new Promise((done) => { finish = done; }));
      mockState.mockReturnValue(state({}));
      const first = post('1');
      await vi.waitFor(() => expect(mockBackfill).toHaveBeenCalledTimes(1));

      mockState.mockClear();
      expect(await reply(state({ priceHistoryMissCount: 1 })))
        .toEqual({ status: 'in-progress', itadLinked: true, missCount: 1 });
      expect(mockBackfill).toHaveBeenCalledTimes(1);

      finish(result);
      expect((await first).status).toBe(200);
    });
  });
});
