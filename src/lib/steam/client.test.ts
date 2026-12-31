import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SteamClient, getAndResetSteamApiCalls } from './client';

vi.mock('../config', () => ({
  getEffectiveConfig: () => ({
    steamApiKey: 'test-api-key',
    steamUserId: '76561198012345678',
  }),
}));

describe('SteamClient', () => {
  let client: SteamClient;

  beforeEach(() => {
    client = new SteamClient();
    vi.restoreAllMocks();
  });

  describe('getOwnedGames', () => {
    it('parses valid response correctly', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({
          response: {
            game_count: 2,
            games: [
              { appid: 440, name: 'Team Fortress 2', playtime_forever: 1000 },
              { appid: 570, name: 'Dota 2', playtime_forever: 500 },
            ],
          },
        }), { status: 200 })
      );

      const result = await client.getOwnedGames();
      expect(result.games).toHaveLength(2);
      expect(result.games[0].appid).toBe(440);
    });

    it('throws helpful error on 401', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(null, { status: 401, statusText: 'Unauthorized' })
      );

      await expect(client.getOwnedGames()).rejects.toThrow('API key is invalid');
    });

    it('throws helpful error on 400', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(null, { status: 400, statusText: 'Bad Request' })
      );

      await expect(client.getOwnedGames()).rejects.toThrow('Steam64 ID');
    });

    it('throws when library is empty (profile not public)', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ response: {} }), { status: 200 })
      );

      await expect(client.getOwnedGames()).rejects.toThrow('empty library');
    });

    it('throws on generic HTTP error', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(null, { status: 500, statusText: 'Internal Server Error' })
      );

      await expect(client.getOwnedGames()).rejects.toThrow('Steam API error: 500');
    });
  });

  describe('getWishlist', () => {
    it('parses valid response correctly', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({
          response: {
            items: [
              { appid: 100, priority: 0, date_added: 1700000000 },
              { appid: 200, priority: 1, date_added: 1700001000 },
            ],
          },
        }), { status: 200 })
      );

      const result = await client.getWishlist();
      expect(result).toHaveLength(2);
      expect(result[0].appid).toBe(100);
    });

    it('handles empty wishlist', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ response: {} }), { status: 200 })
      );

      const result = await client.getWishlist();
      expect(result).toEqual([]);
    });

    it('throws when the body has no response object instead of reading it as empty', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ error: 'nope' }), { status: 200 })
      );

      await expect(client.getWishlist()).rejects.toThrow('unexpected response shape');
    });

    it('throws when items is not a list', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ response: { items: 'x' } }), { status: 200 })
      );

      await expect(client.getWishlist()).rejects.toThrow('unexpected response shape');
    });

    it('throws on 400', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(null, { status: 400, statusText: 'Bad Request' })
      );

      await expect(client.getWishlist()).rejects.toThrow('Steam64 ID');
    });
  });

  describe('getWishlistItemCount', () => {
    it.each([0, 3])('returns a valid count of %i without sending an API key', async (count) => {
      const fetchMock = vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ response: { count } })),
      );
      await expect(client.getWishlistItemCount()).resolves.toBe(count);
      const url = new URL(fetchMock.mock.calls[0][0] as string);
      expect(url.pathname).toBe('/IWishlistService/GetWishlistItemCount/v1/');
      expect(url.searchParams.get('steamid')).toBe('76561198012345678');
      expect(url.searchParams.get('format')).toBe('json');
      expect(url.searchParams.has('key')).toBe(false);
    });

    it.each([
      ['no response', {}],
      ['null body', null],
      ['null response', { response: null }],
      ['non-object response', { response: 2 }],
      ['no count', { response: {} }],
      ['null count', { response: { count: null } }],
      ['string count', { response: { count: '3' } }],
      ['boolean count', { response: { count: true } }],
      ['negative count', { response: { count: -1 } }],
      ['fractional count', { response: { count: 1.5 } }],
    ])('returns null for %s', async (_label, body) => {
      vi.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify(body)));
      await expect(client.getWishlistItemCount()).resolves.toBeNull();
    });

    it('returns null for an HTTP error even if its body contains a count', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ response: { count: 3 } }), { status: 503 }),
      );
      await expect(client.getWishlistItemCount()).resolves.toBeNull();
    });

    it('returns null for a network error', async () => {
      vi.spyOn(global, 'fetch').mockRejectedValue(new TypeError('fixture network failure'));
      await expect(client.getWishlistItemCount()).resolves.toBeNull();
    });

    it('returns null for a non-JSON body', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(new Response('<html>unavailable</html>'));
      await expect(client.getWishlistItemCount()).resolves.toBeNull();
    });

    it('returns null when the request times out', async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(global, 'fetch').mockImplementation((_url, init) => {
          const { promise, reject } = Promise.withResolvers<Response>();
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Timed out', 'AbortError')));
          return promise;
        });
        const result = client.getWishlistItemCount();
        await vi.advanceTimersByTimeAsync(30_000);
        await expect(result).resolves.toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('getAppDetails', () => {
    it('parses valid response', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({
          '440': {
            success: true,
            data: { name: 'Team Fortress 2', type: 'game' },
          },
        }), { status: 200 })
      );

      const result = await client.getAppDetails(440);
      expect(result).not.toBeNull();
      expect(result!.name).toBe('Team Fortress 2');
    });

    it('returns null on rate limit (HTML response)', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response('<html>Rate limited</html>', { status: 200 })
      );

      const result = await client.getAppDetails(440);
      expect(result).toBeNull();
    });

    it('returns null on non-200 response', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(null, { status: 500 })
      );

      const result = await client.getAppDetails(440);
      expect(result).toBeNull();
    });

    it('returns null when success is false', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({
          '440': { success: false },
        }), { status: 200 })
      );

      const result = await client.getAppDetails(440);
      expect(result).toBeNull();
    });
  });

  describe('calls over time', () => {
    const APP_ID = 2379390;
    type Answer = (signal: AbortSignal) => Response | Promise<Response>;

    const status = (code: number): Answer => () => new Response(null, { status: code });
    const body = (text: string): Answer => () => new Response(text, { status: 200 });
    const game = body(JSON.stringify({ [APP_ID]: { success: true, data: { name: 'Extraction', type: 'game' } } }));
    const flake = body(JSON.stringify({ [APP_ID]: { success: false } }));
    const noData = body(JSON.stringify({ [APP_ID]: { success: true } }));
    const networkError: Answer = () => Promise.reject(new Error('Network error'));
    const after = (ms: number, answer: Answer): Answer => (signal) =>
      new Promise((resolve) => setTimeout(() => resolve(answer(signal)), ms));

    // Like the real fetch, these stay open until their signal is aborted.
    const hangs: Answer = (signal) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const stalledBody = (code: number): Answer => (signal) =>
      new Response(
        new ReadableStream({
          start(stream) {
            signal.addEventListener('abort', () => stream.error(new Error('aborted')));
          },
        }),
        { status: code },
      );
    const bodyHangs = stalledBody(200);

    /** Answers each request in turn; the last answer repeats. */
    function steamAnswers(...answers: Answer[]) {
      let call = 0;
      return vi.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
        const answer = answers[Math.min(call++, answers.length - 1)];
        return answer(init!.signal!);
      });
    }

    /** Starts a call and records its result, so a test can see when it ends. */
    function track<T>(promise: Promise<T>): { result?: T } {
      const tracked: { result?: T } = {};
      void promise.then((result) => {
        tracked.result = result;
      });
      return tracked;
    }

    const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    describe('lookupAppDetails', () => {
      it('asks again after 750 ms and 1500 ms, and returns the game', async () => {
        const fetchSpy = steamAnswers(flake, flake, game);
        const lookup = track(client.lookupAppDetails(APP_ID));

        await advance(749);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        await advance(1);
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        await advance(1499);
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        await advance(1);
        expect(fetchSpy).toHaveBeenCalledTimes(3);
        expect(lookup.result).toEqual({ status: 'found', data: { name: 'Extraction', type: 'game' } });
      });

      it('reports success=false on every try as not returned, after three tries', async () => {
        const fetchSpy = steamAnswers(flake);
        const lookup = track(client.lookupAppDetails(APP_ID));

        await advance(60_000);
        expect(lookup.result).toEqual({ status: 'not-returned' });
        expect(fetchSpy).toHaveBeenCalledTimes(3);
      });

      it.each([
        ['HTTP 429', status(429)],
        ['HTTP 403', status(403)],
        ['HTTP 500', status(500)],
        ['HTTP 503', status(503)],
        ['an HTML page', body('<html>Rate limited</html>')],
        ['a network error', networkError],
      ])('reports %s on every try as no answer, after three tries', async (_name, answer) => {
        const fetchSpy = steamAnswers(answer);
        const lookup = track(client.lookupAppDetails(APP_ID));

        await advance(60_000);
        expect(lookup.result).toEqual({ status: 'no-answer' });
        expect(fetchSpy).toHaveBeenCalledTimes(3);
      });

      it.each([
        ['HTTP 400', status(400)],
        ['HTTP 404', status(404)],
        ['a success without data', noData],
      ])('takes %s as a clear no and does not ask again', async (_name, answer) => {
        const fetchSpy = steamAnswers(answer);
        const lookup = track(client.lookupAppDetails(APP_ID));

        await advance(60_000);
        expect(lookup.result).toEqual({ status: 'not-found' });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['success=false', [status(503), status(503), flake], 'not-returned'],
        ['a throttle', [flake, flake, status(429)], 'no-answer'],
        ['a clear no', [flake, status(404)], 'not-found'],
      ])('lets the last try decide when it is %s', async (_name, answers, expected) => {
        steamAnswers(...answers);
        const lookup = track(client.lookupAppDetails(APP_ID));

        await advance(60_000);
        expect(lookup.result).toEqual({ status: expected });
      });

      it.each([
        ['request', hangs],
        ['response body', bodyHangs],
      ])('ends a hanging %s at 10 seconds and does not ask again', async (_name, answer) => {
        const fetchSpy = steamAnswers(answer);
        const lookup = track(client.lookupAppDetails(APP_ID));

        await advance(9_999);
        expect(lookup.result).toBeUndefined();
        await advance(1);
        expect(lookup.result).toEqual({ status: 'no-answer' });
        await advance(60_000);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      });

      it('counts a slow first answer against the same 10 seconds', async () => {
        const fetchSpy = steamAnswers(after(6_000, flake), hangs);
        const lookup = track(client.lookupAppDetails(APP_ID));

        await advance(9_999);
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(lookup.result).toBeUndefined();
        await advance(1);
        expect(lookup.result).toEqual({ status: 'no-answer' });
      });

      it('ends at once when the next pause would pass the limit', async () => {
        const fetchSpy = steamAnswers(after(9_500, flake), game);
        const lookup = track(client.lookupAppDetails(APP_ID));

        await advance(9_500);
        expect(lookup.result).toEqual({ status: 'not-returned' });
        await advance(60_000);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      });

      it('leaves no timer behind once it has an answer', async () => {
        steamAnswers(game);
        const lookup = track(client.lookupAppDetails(APP_ID));

        await advance(0);
        expect(lookup.result?.status).toBe('found');
        expect(vi.getTimerCount()).toBe(0);
      });

      it('counts every try as a Steam API call', async () => {
        steamAnswers(flake);
        getAndResetSteamApiCalls();
        track(client.lookupAppDetails(APP_ID));

        await advance(60_000);
        expect(getAndResetSteamApiCalls()).toBe(3);
      });
    });

    describe('getAppDetails', () => {
      it.each([
        ['HTTP 429', status(429), 'HTTP 429'],
        ['HTTP 403', status(403), 'HTTP 403'],
        ['HTTP 404', status(404), 'HTTP 404'],
        ['success=false', flake, 'success=false'],
        ['an HTML page', body('<html>Busy</html>'), 'JSON parse failed, response starts with: <html>Busy</html>'],
        ['a network error', networkError, 'fetch error: Network error'],
      ])('returns null after one attempt and logs one line on %s', async (_name, answer, line) => {
        const fetchSpy = steamAnswers(answer);
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const details = track(client.getAppDetails(APP_ID));

        await advance(60_000);
        expect(details.result).toBeNull();
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(logSpy.mock.calls).toEqual([[`[Steam] getAppDetails(${APP_ID}): ${line}`]]);
      });

      it('still gives a request 30 seconds', async () => {
        const fetchSpy = steamAnswers(hangs);
        const details = track(client.getAppDetails(APP_ID));

        await advance(29_999);
        expect(details.result).toBeUndefined();
        await advance(1);
        expect(details.result).toBeNull();
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['at once', bodyHangs],
        ['after 20 seconds', after(20_000, bodyHangs)],
      ])('ends a stalled body at 30 seconds in all when the headers arrive %s', async (_name, answer) => {
        const fetchSpy = steamAnswers(answer);
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const details = track(client.getAppDetails(APP_ID));

        await advance(29_999);
        expect(details.result).toBeUndefined();
        await advance(1);
        expect(details.result).toBeNull();
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(logSpy.mock.calls).toEqual([[`[Steam] getAppDetails(${APP_ID}): fetch error: aborted`]]);
        expect(vi.getTimerCount()).toBe(0);
      });

      it('reads a slow body that ends within the limit', async () => {
        const text = JSON.stringify({ [APP_ID]: { success: true, data: { name: 'Extraction', type: 'game' } } });
        steamAnswers(
          () =>
            new Response(
              new ReadableStream({
                start(stream) {
                  const bytes = new TextEncoder().encode(text);
                  stream.enqueue(bytes.slice(0, 10));
                  setTimeout(() => {
                    stream.enqueue(bytes.slice(10));
                    stream.close();
                  }, 29_000);
                },
              }),
              { status: 200 },
            ),
        );
        const details = track(client.getAppDetails(APP_ID));

        await advance(29_000);
        expect(details.result).toEqual({ name: 'Extraction', type: 'game' });
        expect(vi.getTimerCount()).toBe(0);
      });

      it.each([
        ['a game', game],
        ['an error status', status(500)],
        ['a network error', networkError],
      ])('leaves no timer behind after %s', async (_name, answer) => {
        steamAnswers(answer);
        const details = track(client.getAppDetails(APP_ID));

        await advance(0);
        expect(details.result).not.toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);
      });
    });

    describe('the other calls', () => {
      const message = (err: Error) => err.message;

      it.each<[string, () => Promise<unknown>, unknown]>([
        ['getOwnedGames', () => client.getOwnedGames().catch(message), 'aborted'],
        ['getWishlist', () => client.getWishlist().catch(message), 'aborted'],
        ['getReviewSummary', () => client.getReviewSummary(APP_ID), null],
        ['readReviewPlaytimes', () => client.readReviewPlaytimes(APP_ID), { status: 'unavailable' }],
        ['searchStore', () => client.searchStore('extraction'), []],
      ])('%s ends a stalled body at 30 seconds as a failure', async (_name, call, failure) => {
        steamAnswers(bodyHangs);
        const answer = track(call());

        await advance(29_999);
        expect(answer.result).toBeUndefined();
        await advance(1);
        expect(answer.result).toEqual(failure);
        expect(vi.getTimerCount()).toBe(0);
      });

      it('takes an error status at once, even when its body stalls', async () => {
        steamAnswers(stalledBody(429));
        const read = track(client.readReviewPlaytimes(APP_ID));

        await advance(0);
        expect(read.result).toEqual({ status: 'throttled' });
      });
    });
  });

  describe('searchStore', () => {
    it('maps storesearch response to SteamSearchResult[]', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({
          total: 2,
          items: [
            {
              id: 1145360,
              name: 'Hades',
              tiny_image: 'https://cdn.cloudflare.steamstatic.com/steam/apps/1145360/capsule_sm_120.jpg',
              price: { initial: 2499, final: 1249, discount_percent: 50 },
            },
            {
              id: 1145361,
              name: 'Hades II',
              tiny_image: null,
            },
          ],
        }), { status: 200 })
      );

      const results = await client.searchStore('hades');
      expect(results).toHaveLength(2);
      expect(results[0]).toEqual({
        appId: 1145360,
        name: 'Hades',
        tinyImage: 'https://cdn.cloudflare.steamstatic.com/steam/apps/1145360/capsule_sm_120.jpg',
        price: { initial: 2499, final: 1249, discountPercent: 50 },
      });
      expect(results[1].price).toBeNull();
      expect(results[1].tinyImage).toBeNull();
    });

    it('computes discountPercent from initial and final when Steam omits it', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({
          items: [
            { id: 1, name: 'On sale', price: { currency: 'USD', initial: 2499, final: 1249 } },
            { id: 2, name: 'Full price', price: { currency: 'USD', initial: 1999, final: 1999 } },
          ],
        }), { status: 200 })
      );

      const results = await client.searchStore('x');
      expect(results[0].price?.discountPercent).toBe(50);
      expect(results[1].price?.discountPercent).toBe(0);
    });

    it('respects the limit parameter', async () => {
      const items = Array.from({ length: 20 }, (_, i) => ({ id: i + 1, name: `Game ${i + 1}` }));
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ items }), { status: 200 })
      );

      const results = await client.searchStore('game', 5);
      expect(results).toHaveLength(5);
    });

    it('returns [] on HTTP error', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(null, { status: 503 })
      );

      const results = await client.searchStore('hades');
      expect(results).toEqual([]);
    });

    it('returns [] on network error', async () => {
      vi.spyOn(global, 'fetch').mockRejectedValue(new Error('Network error'));

      const results = await client.searchStore('hades');
      expect(results).toEqual([]);
    });

    it('returns [] on invalid JSON', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response('<html>Not JSON</html>', { status: 200 })
      );

      const results = await client.searchStore('hades');
      expect(results).toEqual([]);
    });
  });

  describe('getReviewSummary', () => {
    const summary = {
      num_reviews: 1,
      review_score: 8,
      review_score_desc: 'Very Positive',
      total_positive: 90,
      total_negative: 10,
      total_reviews: 100,
    };

    it('parses the GetAppReviews response', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ response: { query_summary: summary, reviews: [] } }), { status: 200 })
      );

      const result = await client.getReviewSummary(440);
      expect(result).not.toBeNull();
      expect(result!.review_score_desc).toBe('Very Positive');
      expect(result!.total_reviews).toBe(100);
    });

    it('asks GetAppReviews for all purchase types and languages', async () => {
      const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ response: { query_summary: summary } }), { status: 200 })
      );

      await client.getReviewSummary(852090);

      const url = new URL(String(fetchSpy.mock.calls[0][0]));
      expect(url.origin + url.pathname).toBe('https://api.steampowered.com/IUserReviewsService/GetAppReviews/v1/');
      expect(url.searchParams.get('appid')).toBe('852090');
      // The default purchase_type (0) counts Steam purchases only, which
      // undercounts the total the store page shows.
      expect(url.searchParams.get('purchase_type')).toBe('1');
      expect(url.searchParams.get('languages[0]')).toBe('all');
    });

    it('returns a zero-count summary for a game with no reviews, not null', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({
          response: {
            query_summary: { ...summary, num_reviews: 0, total_positive: 0, total_negative: 0, total_reviews: 0 },
          },
        }), { status: 200 })
      );

      const result = await client.getReviewSummary(440);
      expect(result).not.toBeNull();
      expect(result!.total_reviews).toBe(0);
    });

    it('returns null on an HTTP error', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 429 }));

      expect(await client.getReviewSummary(440)).toBeNull();
    });

    it('returns null when Steam answers with the store homepage instead of JSON', async () => {
      // What the retired /appreviews endpoint did: redirect to the store
      // homepage, which fetch follows and returns as HTML.
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response('<!DOCTYPE html><html>store</html>', { status: 200 })
      );

      expect(await client.getReviewSummary(440)).toBeNull();
    });

    it('returns null when the response has no usable query_summary', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ response: {} }), { status: 200 })
      );
      expect(await client.getReviewSummary(440)).toBeNull();

      // The retired endpoint's shape must not be mistaken for a valid answer.
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ success: 1, query_summary: summary }), { status: 200 })
      );
      expect(await client.getReviewSummary(440)).toBeNull();
    });

    it('returns null on network error', async () => {
      vi.spyOn(global, 'fetch').mockRejectedValue(new Error('Network error'));

      const result = await client.getReviewSummary(440);
      expect(result).toBeNull();
    });
  });

  describe('readReviewPlaytimes', () => {
    function page(minutes: number[], cursor?: string): Response {
      return new Response(JSON.stringify({
        response: {
          reviews: minutes.map((m, i) => ({ recommendationid: String(i), author: { steamid: '1', playtime_forever: m } })),
          ...(cursor ? { cursor } : {}),
        },
      }), { status: 200 });
    }

    it('walks the cursor, drops zero playtimes, and requests recent reviews in every language', async () => {
      const fetchSpy = vi.spyOn(global, 'fetch')
        .mockResolvedValueOnce(page([60, 0, 120], 'cursor/one+'))
        .mockResolvedValueOnce(page([30], 'cursor-two'))
        .mockResolvedValueOnce(page([]));

      const result = await client.readReviewPlaytimes(440);

      expect(result).toEqual({ status: 'complete', playtimes: [60, 120, 30] });
      const first = new URL(String(fetchSpy.mock.calls[0][0]));
      expect(first.searchParams.get('filter')).toBe('1'); // Recent; the default (Helpful) widens a 30-day window
      expect(first.searchParams.get('num_per_page')).toBe('100');
      expect(first.searchParams.get('purchase_type')).toBe('1');
      expect(first.searchParams.get('languages[0]')).toBe('all');
      expect(first.searchParams.get('cursor')).toBe('*');
      // The cursor from page one is passed back verbatim (URLSearchParams encodes it).
      expect(new URL(String(fetchSpy.mock.calls[1][0])).searchParams.get('cursor')).toBe('cursor/one+');
    });

    it('stops on a repeated cursor', async () => {
      const fetchSpy = vi.spyOn(global, 'fetch')
        .mockResolvedValueOnce(page([60], 'same'))
        .mockResolvedValueOnce(page([61], 'same'))
        .mockResolvedValue(page([62], 'same'));

      const result = await client.readReviewPlaytimes(440);

      expect(result).toEqual({ status: 'complete', playtimes: [60, 61] });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('stops once maxReviews playtimes are collected', async () => {
      const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue(page([10, 20, 30], 'next'));
      const result = await client.readReviewPlaytimes(440, 3);

      expect(result).toEqual({ status: 'complete', playtimes: [10, 20, 30] });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('reports an unreadable first page as unavailable, so an outage is not "too few reviews"', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response('<!DOCTYPE html><html>store</html>', { status: 200 })
      );
      expect(await client.readReviewPlaytimes(440)).toEqual({ status: 'unavailable' });

      vi.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));
      expect(await client.readReviewPlaytimes(440)).toEqual({ status: 'unavailable' });

      vi.spyOn(global, 'fetch').mockRejectedValue(new Error('Network error'));
      expect(await client.readReviewPlaytimes(440)).toEqual({ status: 'unavailable' });
    });

    it('reports a response with no body, or reviews that are not a list, as unavailable', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ success: 1, reviews: [] }), { status: 200 })
      );
      expect(await client.readReviewPlaytimes(440)).toEqual({ status: 'unavailable' });

      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ response: { reviews: 'none' } }), { status: 200 })
      );
      expect(await client.readReviewPlaytimes(440)).toEqual({ status: 'unavailable' });
    });

    it('returns a complete empty read, not unavailable, for a readable game with no reviews', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(page([]));

      expect(await client.readReviewPlaytimes(440)).toEqual({ status: 'complete', playtimes: [] });
    });

    it('discards a partial read when a later page fails, so the partial sample is never stored or counted as a miss', async () => {
      vi.spyOn(global, 'fetch')
        .mockResolvedValueOnce(page([60, 90], 'next'))
        .mockResolvedValueOnce(new Response(null, { status: 503 }));

      expect(await client.readReviewPlaytimes(440)).toEqual({ status: 'unavailable' });
    });

    it('reports HTTP 429 as throttled on any page', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 429 }));
      expect(await client.readReviewPlaytimes(440)).toEqual({ status: 'throttled' });

      vi.spyOn(global, 'fetch')
        .mockResolvedValueOnce(page([60, 90], 'next'))
        .mockResolvedValueOnce(new Response(null, { status: 429 }));
      expect(await client.readReviewPlaytimes(440)).toEqual({ status: 'throttled' });
    });
  });
});
