import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SteamClient } from './client';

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

  describe('getAppDetails retry', () => {
    const rainbowSix = {
      '2379390': {
        success: true,
        data: { name: 'Tom Clancy\u2019s Rainbow Six\u00AE Extraction', type: 'game' },
      },
    };
    const flake = { '2379390': { success: false } };

    it('retries a transient success=false and returns the game', async () => {
      const fetchSpy = vi.spyOn(global, 'fetch')
        .mockResolvedValueOnce(new Response(JSON.stringify(flake), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify(rainbowSix), { status: 200 }));

      const result = await client.getAppDetails(2379390, { retries: 2, retryDelayMs: 1 });
      expect(result?.name).toBe('Tom Clancy\u2019s Rainbow Six\u00AE Extraction');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('retries HTTP 429 and 5xx but not other HTTP errors', async () => {
      const fetchSpy = vi.spyOn(global, 'fetch')
        .mockResolvedValueOnce(new Response(null, { status: 429 }))
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(new Response(JSON.stringify(rainbowSix), { status: 200 }));
      expect((await client.getAppDetails(2379390, { retries: 2, retryDelayMs: 1 }))?.name).toContain('Extraction');
      expect(fetchSpy).toHaveBeenCalledTimes(3);

      fetchSpy.mockReset().mockResolvedValue(new Response(null, { status: 404 }));
      expect(await client.getAppDetails(2379390, { retries: 2, retryDelayMs: 1 })).toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('gives up after the bounded number of retries', async () => {
      const fetchSpy = vi.spyOn(global, 'fetch')
        .mockImplementation(async () => new Response(JSON.stringify(flake), { status: 200 }));

      expect(await client.getAppDetails(2379390, { retries: 2, retryDelayMs: 1 })).toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    });

    it('makes a single attempt by default', async () => {
      const fetchSpy = vi.spyOn(global, 'fetch')
        .mockImplementation(async () => new Response(JSON.stringify(flake), { status: 200 }));

      expect(await client.getAppDetails(2379390)).toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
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
