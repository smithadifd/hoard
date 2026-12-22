/**
 * Steam Web API Client
 *
 * Handles all interactions with the Steam API including:
 * - Fetching owned games with playtime
 * - Fetching wishlist
 * - Getting app details (prices, reviews, metadata)
 *
 * Docs: https://developer.valvesoftware.com/wiki/Steam_Web_API
 */

import { getEffectiveConfig } from '../config';
import type {
  SteamOwnedGamesResponse,
  SteamWishlistResponse,
  SteamWishlistEntry,
  SteamAppDetails,
  SteamReviewQuerySummary,
  SteamAppReviewsResponse,
  SteamSearchResult,
} from './types';

const STEAM_API_BASE = 'https://api.steampowered.com';
const STEAM_STORE_API = 'https://store.steampowered.com/api';

// Valve retired store.steampowered.com/appreviews/<id>?json=1: it now redirects
// to the store homepage, so callers received HTML instead of JSON. Reviews come
// from IUserReviewsService/GetAppReviews, which needs no key. Its filters are
// enums, not the old strings.
const REVIEWS_FILTER_RECENT = '1';
// The default (0) counts Steam purchases only, which undercounts the total the
// store page shows.
const REVIEWS_PURCHASE_TYPE_ALL = '1';

// Process-wide counter of external Steam API calls. Sync runs read & reset
// this at completion to stamp `sync_log.api_calls`.
//
// Known limitations (acceptable for run-level monitoring; revisit if
// per-endpoint accuracy is ever needed):
//   - Shared across concurrent syncs: if a manual /api/sync POST overlaps the
//     cron job for the same source, whichever finishes first drains the counter
//     and the other logs ~0. Aggregate across rows stays correct.
//   - Pre-try-block throws (e.g. createSyncLog DB error) bypass the reset.
//     Residue only persists if multiple consecutive syncs throw before
//     entering their try block — vanishingly rare in practice.
let apiCallCount = 0;

export function getAndResetSteamApiCalls(): number {
  const c = apiCallCount;
  apiCallCount = 0;
  return c;
}

/**
 * The result of reading reviewer playtimes for one game.
 * - `complete`: every page Steam offered (up to the cap) was read. `playtimes`
 *   may be empty: that is a real answer, a game with no usable reviews.
 * - `unavailable`: a page could not be read (HTTP error, network error, or a
 *   body that is not the expected JSON). Nothing read is kept, so a partial
 *   read never stands in for the game's sample.
 * - `throttled`: Steam answered HTTP 429. Callers stop sampling for the run.
 */
export type ReviewPlaytimeRead =
  | { status: 'complete'; playtimes: number[] }
  | { status: 'unavailable' }
  | { status: 'throttled' };

export class SteamClient {
  private async fetchWithTimeout(url: string, timeoutMs = 30_000): Promise<Response> {
    apiCallCount++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Read credentials lazily so they always reflect the latest value
   * from the DB settings table, even if the user changes them mid-session.
   */
  private getCredentials(): { apiKey: string; userId: string } {
    const config = getEffectiveConfig();
    if (!config.steamApiKey || !config.steamUserId) {
      throw new Error('Steam API Key and User ID are required. Configure them in Settings.');
    }
    return { apiKey: config.steamApiKey, userId: config.steamUserId };
  }

  /**
   * Fetch all owned games with playtime data.
   */
  async getOwnedGames(): Promise<SteamOwnedGamesResponse['response']> {
    const { apiKey, userId } = this.getCredentials();
    const url = new URL(`${STEAM_API_BASE}/IPlayerService/GetOwnedGames/v1/`);
    url.searchParams.set('key', apiKey);
    url.searchParams.set('steamid', userId);
    url.searchParams.set('include_appinfo', '1');
    url.searchParams.set('include_played_free_games', '1');
    url.searchParams.set('format', 'json');

    const response = await this.fetchWithTimeout(url.toString());
    if (!response.ok) {
      if (response.status === 400) {
        throw new Error(
          'Steam API returned 400 Bad Request. Check that your Steam User ID is a 17-digit Steam64 ID ' +
          '(e.g., 76561198012345678) and your API key is valid at steamcommunity.com/dev/apikey'
        );
      }
      if (response.status === 401 || response.status === 403) {
        throw new Error(
          'Steam API key is invalid or unauthorized. Verify your key at steamcommunity.com/dev/apikey'
        );
      }
      throw new Error(`Steam API error: ${response.status} ${response.statusText}`);
    }

    const data: SteamOwnedGamesResponse = await response.json();
    if (!data.response?.games) {
      throw new Error(
        'Steam returned an empty library. Make sure your Steam profile visibility is set to Public ' +
        '(Steam > Profile > Edit Profile > Privacy Settings > Game details: Public)'
      );
    }
    return data.response;
  }

  /**
   * Fetch the user's wishlist via IWishlistService/GetWishlist/v1.
   * Returns only appid, priority, and date_added per item.
   * Wishlist must be public or this will return empty.
   */
  async getWishlist(): Promise<SteamWishlistEntry[]> {
    const { userId } = this.getCredentials();
    const url = new URL(`${STEAM_API_BASE}/IWishlistService/GetWishlist/v1/`);
    url.searchParams.set('steamid', userId);
    url.searchParams.set('format', 'json');

    const response = await this.fetchWithTimeout(url.toString());
    if (!response.ok) {
      if (response.status === 400) {
        throw new Error(
          'Steam Wishlist API returned 400 Bad Request. Check that your Steam User ID is a 17-digit Steam64 ID.'
        );
      }
      throw new Error(`Steam Wishlist error: ${response.status} ${response.statusText}`);
    }

    const data: SteamWishlistResponse = await response.json();
    // An empty or private wishlist is {"response":{}}. A body with no
    // `response` object, or non-array items, is not that: fail loudly instead
    // of reading it as an empty wishlist.
    if (!data || typeof data.response !== 'object' || data.response === null) {
      throw new Error('Steam Wishlist API returned an unexpected response shape (no "response" object)');
    }
    const items = data.response.items;
    if (items !== undefined && !Array.isArray(items)) {
      throw new Error('Steam Wishlist API returned an unexpected response shape ("items" is not a list)');
    }
    return items ?? [];
  }

  /**
   * Get detailed app info from the Steam Store API.
   * Includes price, description, categories, etc.
   *
   * Steam intermittently answers valid app ids with HTTP 200
   * `{"<id>":{"success":false}}` (or 429/5xx/an HTML throttle page). Callers
   * that need an answer right now (e.g. an interactive lookup) can pass
   * `retries` to re-ask a bounded number of times; the default is a single
   * attempt so batch sync jobs keep their current pacing.
   */
  async getAppDetails(
    appId: number,
    options: { retries?: number; retryDelayMs?: number } = {},
  ): Promise<SteamAppDetails['data'] | null> {
    const retries = Math.max(0, options.retries ?? 0);
    const delayMs = options.retryDelayMs ?? 750;

    for (let attempt = 0; ; attempt++) {
      const result = await this.getAppDetailsOnce(appId);
      if (result.data) return result.data;
      if (!result.transient || attempt >= retries) return null;
      await new Promise((resolve) => setTimeout(resolve, delayMs * (attempt + 1)));
    }
  }

  private async getAppDetailsOnce(
    appId: number,
  ): Promise<{ data: SteamAppDetails['data'] | null; transient: boolean }> {
    const url = `${STEAM_STORE_API}/appdetails?appids=${appId}&l=english`;

    try {
      const response = await this.fetchWithTimeout(url);
      if (!response.ok) {
        console.log(`[Steam] getAppDetails(${appId}): HTTP ${response.status}`);
        return { data: null, transient: response.status === 429 || response.status >= 500 };
      }

      const text = await response.text();
      try {
        const data = JSON.parse(text);
        const appData = data[appId.toString()];

        if (!appData?.success) {
          console.log(`[Steam] getAppDetails(${appId}): success=false`);
          return { data: null, transient: true };
        }

        return { data: appData.data, transient: false };
      } catch {
        console.log(`[Steam] getAppDetails(${appId}): JSON parse failed, response starts with: ${text.substring(0, 100)}`);
        return { data: null, transient: true };
      }
    } catch (err) {
      console.log(`[Steam] getAppDetails(${appId}): fetch error: ${err instanceof Error ? err.message : err}`);
      return { data: null, transient: true };
    }
  }

  /**
   * Build a GetAppReviews URL. Every request counts all purchase types and all
   * languages, matching the totals Steam shows on the store page.
   */
  private reviewsUrl(appId: number, params: { numPerPage: number; cursor?: string; recent?: boolean }): string {
    const url = new URL(`${STEAM_API_BASE}/IUserReviewsService/GetAppReviews/v1/`);
    url.searchParams.set('appid', String(appId));
    url.searchParams.set('num_per_page', String(params.numPerPage));
    url.searchParams.set('purchase_type', REVIEWS_PURCHASE_TYPE_ALL);
    url.searchParams.set('languages[0]', 'all');
    if (params.recent) url.searchParams.set('filter', REVIEWS_FILTER_RECENT);
    if (params.cursor) url.searchParams.set('cursor', params.cursor);
    return url.toString();
  }

  /**
   * Get the all-time review summary (counts and Steam's verdict) for a game.
   * Returns null on any failure, including a response that isn't the expected
   * JSON, so a changed or retired endpoint reads as a failure and never as
   * "this game has no reviews". A game with no reviews returns a summary with
   * `total_reviews: 0`.
   */
  async getReviewSummary(appId: number): Promise<SteamReviewQuerySummary | null> {
    // One review per page is enough: the summary carries the all-time totals.
    const url = this.reviewsUrl(appId, { numPerPage: 1 });

    try {
      const response = await this.fetchWithTimeout(url);
      if (!response.ok) {
        console.log(`[Steam] getReviewSummary(${appId}): HTTP ${response.status}`);
        return null;
      }

      const text = await response.text();
      try {
        const data: SteamAppReviewsResponse = JSON.parse(text);
        const summary = data.response?.query_summary;
        if (
          !summary ||
          typeof summary.total_positive !== 'number' ||
          typeof summary.total_reviews !== 'number'
        ) {
          console.log(`[Steam] getReviewSummary(${appId}): response has no usable query_summary`);
          return null;
        }

        return summary;
      } catch {
        console.log(`[Steam] getReviewSummary(${appId}): JSON parse failed, response starts with: ${text.substring(0, 100)}`);
        return null;
      }
    } catch (err) {
      console.log(`[Steam] getReviewSummary(${appId}): fetch error: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  /**
   * Read per-review total playtimes for a game from the paginated
   * GetAppReviews endpoint: `playtime_forever` values (in minutes), dropping
   * zero/missing entries, across up to `maxReviews` of the most-recent reviews
   * (all languages). See {@link ReviewPlaytimeRead} for the outcomes. Never
   * throws.
   *
   * No API key required. Walks the `cursor` token; stops on an empty page, a
   * repeated cursor, or once the cap is reached.
   */
  async readReviewPlaytimes(appId: number, maxReviews = 200): Promise<ReviewPlaytimeRead> {
    const playtimes: number[] = [];
    const seenCursors = new Set<string>();
    let cursor = '*';

    try {
      while (playtimes.length < maxReviews) {
        const url = this.reviewsUrl(appId, { numPerPage: 100, cursor, recent: true });

        const response = await this.fetchWithTimeout(url);
        if (response.status === 429) {
          console.log(`[Steam] readReviewPlaytimes(${appId}): HTTP 429, throttled`);
          return { status: 'throttled' };
        }
        if (!response.ok) {
          console.log(`[Steam] readReviewPlaytimes(${appId}): HTTP ${response.status}`);
          return { status: 'unavailable' };
        }

        const text = await response.text();
        let data: SteamAppReviewsResponse;
        try {
          data = JSON.parse(text);
        } catch {
          console.log(`[Steam] readReviewPlaytimes(${appId}): JSON parse failed, response starts with: ${text.substring(0, 100)}`);
          return { status: 'unavailable' };
        }

        // A readable page has a response object whose reviews, when present,
        // are a list. Anything else is not the expected shape.
        const body = data?.response;
        if (!body || typeof body !== 'object' || (body.reviews !== undefined && !Array.isArray(body.reviews))) {
          console.log(`[Steam] readReviewPlaytimes(${appId}): response has no usable body`);
          return { status: 'unavailable' };
        }

        const reviews = body.reviews ?? [];
        if (reviews.length === 0) break;

        for (const review of reviews) {
          const minutes = review.author?.playtime_forever ?? 0;
          if (minutes > 0) playtimes.push(minutes);
        }

        // Advance the cursor; stop if it's missing or repeats (last page).
        const next = body.cursor;
        if (!next || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
      }

      return { status: 'complete', playtimes };
    } catch (err) {
      console.log(`[Steam] readReviewPlaytimes(${appId}): fetch error: ${err instanceof Error ? err.message : err}`);
      return { status: 'unavailable' };
    }
  }

  /**
   * Search the Steam store by keyword.
   * Uses the unofficial storesearch endpoint — no API key required.
   * Returns [] on any failure, never throws to callers.
   */
  async searchStore(term: string, limit: number = 10): Promise<SteamSearchResult[]> {
    const url = `${STEAM_STORE_API}/storesearch/?term=${encodeURIComponent(term)}&l=en&cc=us`;

    try {
      const response = await this.fetchWithTimeout(url);
      if (!response.ok) {
        console.log(`[Steam] searchStore("${term}"): HTTP ${response.status}`);
        return [];
      }

      const text = await response.text();
      try {
        const data = JSON.parse(text) as {
          items?: Array<{
            id: number;
            name: string;
            tiny_image?: string;
            price?: { initial: number; final: number; discount_percent?: number };
          }>;
        };

        const items = data.items ?? [];
        return items.slice(0, limit).map((item) => ({
          appId: item.id,
          name: item.name,
          tinyImage: item.tiny_image ?? null,
          price: item.price
            ? {
                initial: item.price.initial,
                final: item.price.final,
                // Steam stopped returning discount_percent here; derive it from the prices.
                discountPercent:
                  item.price.discount_percent ??
                  (item.price.initial > 0
                    ? Math.max(0, Math.round((1 - item.price.final / item.price.initial) * 100))
                    : 0),
              }
            : null,
        }));
      } catch {
        console.log(`[Steam] searchStore("${term}"): JSON parse failed, response starts with: ${text.substring(0, 100)}`);
        return [];
      }
    } catch (err) {
      console.log(`[Steam] searchStore("${term}"): fetch error: ${err instanceof Error ? err.message : err}`);
      return [];
    }
  }

  /**
   * Batch fetch app details with rate limiting.
   * Steam Store API has a ~200 requests per 5 minutes limit.
   */
  async batchGetAppDetails(
    appIds: number[],
    delayMs: number = 1500
  ): Promise<Map<number, SteamAppDetails['data']>> {
    const results = new Map<number, SteamAppDetails['data']>();

    for (const appId of appIds) {
      const details = await this.getAppDetails(appId);
      if (details) {
        results.set(appId, details);
      }

      // Rate limiting
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    return results;
  }
}

let steamClient: SteamClient | null = null;

/**
 * Get the singleton SteamClient instance.
 * Credentials are read lazily from config on each API call.
 */
export function getSteamClient(): SteamClient {
  if (!steamClient) {
    steamClient = new SteamClient();
  }
  return steamClient;
}
