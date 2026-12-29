/**
 * IsThereAnyDeal API v2 Client
 *
 * Handles price lookups, historical lows, and deal aggregation
 * across multiple authorized game stores.
 *
 * Docs: https://docs.isthereanydeal.com/
 * Rate limits: Heuristic-based, no hard limit published
 */

import { getEffectiveConfig } from '../config';
import type {
  ITADDeal,
  ITADGameLookup,
  ITADHistoryEntry,
  ITADOverviewResponse,
  ITADOverviewPrice,
  ITADPricesV3Game,
  ITADSearchResult,
} from './types';

const ITAD_API_BASE = 'https://api.isthereanydeal.com';
const BATCH_SIZE = 200;

// Process-wide counter of external ITAD API calls. Sync runs read & reset
// this at completion to stamp `sync_log.api_calls`. See steam/client.ts for
// the shared-counter limitations that apply equally here.
let apiCallCount = 0;

export function getAndResetItadApiCalls(): number {
  const c = apiCallCount;
  apiCallCount = 0;
  return c;
}

/** A non-ok ITAD response. Keeps the status so callers can tell auth and server errors apart. */
export class ITADApiError extends Error {
  constructor(
    public readonly status: number,
    statusText: string,
  ) {
    super(`ITAD API error: ${status} ${statusText}`);
    this.name = 'ITADApiError';
  }
}

/** 401/403: the API key is missing, wrong or revoked. Retrying other items cannot help. */
export function isITADAuthError(error: unknown): error is ITADApiError {
  return error instanceof ITADApiError && (error.status === 401 || error.status === 403);
}

/** 5xx (including Cloudflare's 52x): ITAD's side is down, which says nothing about the item asked for. */
export function isITADServerError(error: unknown): error is ITADApiError {
  return error instanceof ITADApiError && error.status >= 500;
}

/**
 * A lookup without a readable answer, which says nothing about whether ITAD knows the game.
 * The message carries the status but not its text: the manual history route takes the words
 * "not found" for a mistake of the user.
 */
export class ITADLookupError extends Error {
  constructor(appId: number, cause: unknown) {
    const status = cause instanceof ITADApiError ? ` with status ${cause.status}` : '';
    super(`ITAD lookup of Steam app ${appId} failed${status}`, { cause });
    this.name = 'ITADLookupError';
  }
}

/** ITAD could not be asked: a failed lookup, a 5xx or a refused key. Never counts against a game. */
export function isITADOutage(error: unknown): boolean {
  return error instanceof ITADLookupError || isITADServerError(error) || isITADAuthError(error);
}

export class ITADClient {
  private async fetchWithTimeout(url: string, init?: RequestInit, timeoutMs = 30_000): Promise<Response> {
    apiCallCount++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Read the API key lazily so it always reflects the latest value
   * from the DB settings table, even if the user changes it mid-session.
   */
  private getApiKey(): string {
    const config = getEffectiveConfig();
    return config.itadApiKey;
  }

  private async request<T>(endpoint: string, params: Record<string, string> = {}): Promise<T> {
    const url = new URL(`${ITAD_API_BASE}${endpoint}`);
    url.searchParams.set('key', this.getApiKey());
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }

    const response = await this.fetchWithTimeout(url.toString());
    if (!response.ok) {
      throw new ITADApiError(response.status, response.statusText);
    }

    return response.json();
  }

  private async postRequest<T>(
    endpoint: string,
    body: unknown,
    params: Record<string, string> = {}
  ): Promise<T> {
    const url = new URL(`${ITAD_API_BASE}${endpoint}`);
    url.searchParams.set('key', this.getApiKey());
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }

    const response = await this.fetchWithTimeout(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      throw new ITADApiError(response.status, response.statusText);
    }

    return response.json();
  }

  /**
   * Look up an ITAD game ID by Steam App ID.
   * Null means that ITAD answered and does not know the game. A refused key throws
   * as it is; anything else without a readable answer throws `ITADLookupError`.
   */
  async lookupBySteamAppId(appId: number): Promise<ITADGameLookup | null> {
    try {
      const data = await this.request<ITADGameLookup | null>('/games/lookup/v1', {
        appid: appId.toString(),
      });
      if (typeof data?.found !== 'boolean') throw new Error('The reply does not say whether the game was found');
      return data.found && data.game?.id ? data : null;
    } catch (error) {
      if (isITADAuthError(error)) throw error;
      throw new ITADLookupError(appId, error);
    }
  }

  /**
   * Batch lookup: resolve multiple Steam App IDs to ITAD game IDs.
   * Uses individual GET requests (ITAD lookup/v1 is GET-only, no batch).
   * Returns a Map of steamAppId → ITAD game ID (string).
   * An aborted `signal` stops before the next request; the ids found so far are returned.
   * A `titles` map, when given, is filled with ITAD's title for each game found.
   * A failed lookup is skipped; `onFailedLookup` receives its app id, so a caller can
   * tell it from a game ITAD does not know.
   */
  async lookupBySteamAppIds(
    appIds: number[],
    onProgress?: (done: number, total: number) => void,
    signal?: AbortSignal,
    titles?: Map<number, string>,
    onFailedLookup?: (appId: number) => void
  ): Promise<Map<number, string>> {
    const results = new Map<number, string>();
    if (appIds.length === 0) return results;

    for (let i = 0; i < appIds.length; i++) {
      if (signal?.aborted) break;
      const appId = appIds[i];

      try {
        const data = await this.lookupBySteamAppId(appId);
        if (data?.game) {
          results.set(appId, data.game.id);
          if (data.game.title) titles?.set(appId, data.game.title);
        }
      } catch (error) {
        // A bad or revoked key fails every lookup; surface it instead of
        // reporting a run of "not found". Other errors skip just this game.
        if (isITADAuthError(error)) throw error;
        onFailedLookup?.(appId);
      }

      onProgress?.(i + 1, appIds.length);

      // Rate limit: ~200ms between requests
      if (i < appIds.length - 1) {
        await new Promise((r) => setTimeout(r, 200));
      }
    }

    return results;
  }

  /**
   * Search for games by title.
   */
  async search(query: string, limit: number = 20): Promise<ITADSearchResult[]> {
    return this.request<ITADSearchResult[]>('/games/search/v1', {
      title: query,
      results: limit.toString(),
    });
  }

  /**
   * Get current best prices and historical lows for games.
   * Accepts ITAD game IDs (not Steam App IDs).
   * Processes in batches of 200.
   *
   * Response from ITAD is: { prices: [...], bundles: [...] }
   * We unwrap and return just the prices array.
   *
   * A failed batch contributes nothing to the result; `onFailedBatch` receives
   * its ids, so a caller can tell them from ids ITAD did not answer for.
   */
  async getOverview(
    gameIds: string[],
    country: string = 'US',
    onFailedBatch?: (ids: string[]) => void
  ): Promise<ITADOverviewPrice[]> {
    if (gameIds.length === 0) return [];

    const allResults: ITADOverviewPrice[] = [];

    for (let i = 0; i < gameIds.length; i += BATCH_SIZE) {
      const batch = gameIds.slice(i, i + BATCH_SIZE);

      try {
        const data = await this.postRequest<ITADOverviewResponse>(
          '/games/overview/v2',
          batch,
          { country }
        );
        if (data?.prices && Array.isArray(data.prices)) {
          allResults.push(...data.prices);
        } else {
          onFailedBatch?.(batch);
        }
      } catch (error) {
        if (isITADAuthError(error)) throw error;
        console.error(`ITAD overview batch failed at ${i}:`, error);
        onFailedBatch?.(batch);
      }

      if (i + BATCH_SIZE < gameIds.length) {
        await new Promise((r) => setTimeout(r, 500));
      }
    }

    return allResults;
  }

  /**
   * Get current deals for games across all stores.
   */
  async getDeals(
    options: {
      limit?: number;
      offset?: number;
      sort?: 'price' | 'cut' | 'added';
    } = {}
  ): Promise<ITADDeal[]> {
    const params: Record<string, string> = {};
    if (options.limit) params.limit = options.limit.toString();
    if (options.offset) params.offset = options.offset.toString();
    if (options.sort) params.sort = options.sort;

    return this.request<ITADDeal[]>('/deals/v2', params);
  }

  /**
   * Get current prices across all stores for specific games.
   * Used for game detail page price comparison.
   * Processes in batches of 200.
   */
  async getPricesV3(gameIds: string[], country: string = 'US'): Promise<ITADPricesV3Game[]> {
    if (gameIds.length === 0) return [];

    const allResults: ITADPricesV3Game[] = [];

    for (let i = 0; i < gameIds.length; i += BATCH_SIZE) {
      const batch = gameIds.slice(i, i + BATCH_SIZE);

      try {
        const data = await this.postRequest<ITADPricesV3Game[]>(
          '/games/prices/v3',
          batch,
          { country }
        );
        if (Array.isArray(data)) {
          allResults.push(...data);
        }
      } catch (error) {
        if (isITADAuthError(error)) throw error;
        console.error(`ITAD prices batch failed at ${i}:`, error);
      }

      if (i + BATCH_SIZE < gameIds.length) {
        await new Promise((r) => setTimeout(r, 500));
      }
    }

    return allResults;
  }

  /**
   * Fetch the per-sale price-change history for one game.
   * Without `since`, ITAD returns the last 3 months only — pass an early
   * date to backfill further. Rate limit is 1000 requests / 5 minutes.
   *
   * ITAD's `since` validation rejects ISO 8601 with milliseconds
   * ("Invalid 'since' format"), so we strip the .NNN component.
   */
  async getPriceHistory(
    itadGameId: string,
    options: { since?: Date; country?: string; shops?: number[] } = {}
  ): Promise<ITADHistoryEntry[]> {
    const params: Record<string, string> = {
      id: itadGameId,
      country: options.country ?? 'US',
    };
    if (options.since) {
      params.since = options.since.toISOString().replace(/\.\d{3}Z$/, 'Z');
    }
    if (options.shops && options.shops.length > 0) {
      params.shops = options.shops.join(',');
    }
    return this.request<ITADHistoryEntry[]>('/games/history/v2', params);
  }

  /**
   * Batch lookup: Steam App IDs → ITAD game IDs → prices/historical lows.
   * Uses batch endpoints for efficiency.
   */
  async getPricesBySteamAppIds(appIds: number[]): Promise<Map<number, ITADOverviewPrice>> {
    const results = new Map<number, ITADOverviewPrice>();
    if (appIds.length === 0) return results;

    // Step 1: Batch lookup ITAD game IDs
    const idMap = await this.lookupBySteamAppIds(appIds);

    // Build reverse map: ITAD ID → Steam App ID
    const reverseMap = new Map<string, number>();
    const itadIds: string[] = [];
    for (const [steamAppId, itadId] of idMap) {
      reverseMap.set(itadId, steamAppId);
      itadIds.push(itadId);
    }

    if (itadIds.length === 0) return results;

    // Step 2: Batch get overview (prices + historical lows)
    const overviews = await this.getOverview(itadIds);

    for (const overview of overviews) {
      const steamAppId = reverseMap.get(overview.id);
      if (steamAppId !== undefined) {
        results.set(steamAppId, overview);
      }
    }

    return results;
  }
}

// Singleton instance
let itadClient: ITADClient | null = null;

export function getITADClient(): ITADClient {
  if (!itadClient) {
    itadClient = new ITADClient();
  }
  return itadClient;
}
