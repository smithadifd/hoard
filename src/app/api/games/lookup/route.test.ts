import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { POST } from './route';

// Mock auth helper
vi.mock('@/lib/auth-helpers', () => ({
  requireUserIdFromRequest: vi.fn().mockResolvedValue('test-user-id'),
}));

// Mock DB
const mockGet = vi.fn();
const mockRun = vi.fn();
const mockReturningGet = vi.fn();

const mockUpdateWhere = vi.fn(() => ({ run: mockRun }));
const mockUpdateSet = vi.fn(() => ({ where: mockUpdateWhere }));
const mockUpdate = vi.fn(() => ({ set: mockUpdateSet }));

const mockReturning = vi.fn(() => ({ get: mockReturningGet }));
const mockInsertValues = vi.fn(() => ({ returning: mockReturning }));
const mockInsert = vi.fn(() => ({ values: mockInsertValues }));

const mockSelectFrom = vi.fn(() => ({ where: vi.fn(() => ({ get: mockGet })) }));
const mockSelect = vi.fn(() => ({ from: mockSelectFrom }));

vi.mock('@/lib/db/index', () => ({
  getDb: vi.fn(() => ({
    select: mockSelect,
    insert: mockInsert,
    update: mockUpdate,
  })),
}));

// Mock Steam client
const mockLookupAppDetails = vi.fn();
vi.mock('@/lib/config', () => ({ getEffectiveConfig: vi.fn() }));
vi.mock('@/lib/steam/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/steam/client')>()),
  getSteamClient: vi.fn(() => ({
    lookupAppDetails: mockLookupAppDetails,
  })),
}));

import { SteamClient } from '@/lib/steam/client';
import { requireUserIdFromRequest } from '@/lib/auth-helpers';
const mockRequireAuth = vi.mocked(requireUserIdFromRequest);

function makeRequest(body: unknown): Request {
  return new Request('http://localhost/api/games/lookup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/games/lookup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireAuth.mockResolvedValue('test-user-id');
  });

  it('returns 401 when not authenticated', async () => {
    mockRequireAuth.mockRejectedValue(new Error('Authentication required'));
    const res = await POST(makeRequest({ steamAppId: 440 }));
    expect(res.status).toBe(401);
  });

  it('returns 400 for invalid body (missing steamAppId)', async () => {
    const res = await POST(makeRequest({}));
    expect(res.status).toBe(400);
  });

  it('returns 400 for non-integer steamAppId', async () => {
    const res = await POST(makeRequest({ steamAppId: 'abc' }));
    expect(res.status).toBe(400);
  });

  it('returns existing game id when steamAppId already exists in DB', async () => {
    mockGet.mockReturnValue({ id: 42 });

    const res = await POST(makeRequest({ steamAppId: 440 }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.id).toBe(42);
    // Should NOT call Steam API
    expect(mockLookupAppDetails).not.toHaveBeenCalled();
    // Should update lastViewedAt
    expect(mockUpdate).toHaveBeenCalled();
  });

  it('inserts new game with source=lookup when appId not in DB', async () => {
    mockGet.mockReturnValue(null); // not in DB
    mockLookupAppDetails.mockResolvedValue({
      status: 'found',
      data: {
        name: 'Test Game',
        header_image: 'https://example.com/header.jpg',
        capsule_image: 'https://example.com/capsule.jpg',
        short_description: 'A test game',
        release_date: { date: '1 Jan, 2020', coming_soon: false },
        developers: ['Test Dev'],
        publishers: ['Test Pub'],
      },
    });
    mockReturningGet.mockReturnValue({ id: 123 });

    const res = await POST(makeRequest({ steamAppId: 440 }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.id).toBe(123);

    // Verify insert was called with source='lookup'
    expect(mockInsert).toHaveBeenCalled();
    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'lookup',
        title: 'Test Game',
        lastViewedAt: expect.any(Date),
      })
    );
  });

  describe('with the real Steam client', () => {
    const APP_ID = 524220;
    const NO_ANSWER = 'Steam is not answering right now. Try again in a minute.';
    const NOT_RETURNED =
      'Steam did not return this game. It may be busy, or the game may no longer be in its store. Try again in a minute.';
    const NOT_FOUND = 'Game not found on Steam';

    const status = (code: number) => async () => new Response(null, { status: code });
    const steamBody = (text: string) => async () => new Response(text, { status: 200 });
    const flake = steamBody(JSON.stringify({ [APP_ID]: { success: false } }));
    const fetchMock = vi.fn<typeof fetch>();

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      fetchMock.mockReset();
      vi.stubGlobal('fetch', fetchMock);
      mockGet.mockReturnValue(null); // not in DB
      mockLookupAppDetails.mockImplementation((appId: number) => new SteamClient().lookupAppDetails(appId));
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    async function lookUp(): Promise<{ status: number; body: unknown }> {
      const pending = POST(makeRequest({ steamAppId: APP_ID }));
      // The lookup's clock starts only once the request body has been read.
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(10_000);
      const res = await pending;
      return { status: res.status, body: await res.json() };
    }

    it.each<[string, typeof fetch, number, string]>([
      ['HTTP 429', status(429), 503, NO_ANSWER],
      ['HTTP 403', status(403), 503, NO_ANSWER],
      ['HTTP 502', status(502), 503, NO_ANSWER],
      ['a page that is not JSON', steamBody('<html>Busy</html>'), 503, NO_ANSWER],
      ['a network error', async () => { throw new Error('Network error'); }, 503, NO_ANSWER],
      [
        'a time-out',
        (_url, init) =>
          new Promise((_, reject) => {
            init!.signal!.addEventListener('abort', () => reject(new Error('aborted')));
          }),
        503,
        NO_ANSWER,
      ],
      ['success=false', flake, 503, NOT_RETURNED],
      ['HTTP 404', status(404), 404, NOT_FOUND],
      ['a success without data', steamBody(JSON.stringify({ [APP_ID]: { success: true } })), 404, NOT_FOUND],
    ])('answers %s with its own status and message, and stores nothing', async (_name, answer, code, message) => {
      fetchMock.mockImplementation(answer);

      expect(await lookUp()).toEqual({ status: code, body: { error: message } });
      expect(mockInsert).not.toHaveBeenCalled();
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('stores the game when Steam returns it after two success=false answers', async () => {
      fetchMock
        .mockImplementationOnce(flake)
        .mockImplementationOnce(flake)
        .mockImplementationOnce(
          steamBody(JSON.stringify({ [APP_ID]: { success: true, data: { name: 'NieR:Automata\u2122' } } })),
        );
      mockReturningGet.mockReturnValue({ id: 7 });

      expect(await lookUp()).toEqual({ status: 200, body: { data: { id: 7 } } });
      expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({ title: 'NieR:Automata\u2122' }));
    });
  });
});
