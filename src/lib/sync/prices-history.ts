/**
 * ITAD Price History Backfill
 *
 * Retroactively populates `price_snapshots` from ITAD's per-sale history
 * endpoint. Hoard normally only sees prices from the moment a game enters
 * sync — this backfill fills in everything ITAD has tracked before then.
 *
 * Idempotent: relies on the unique (gameId, store, snapshotDate) index
 * added in migration 0005 to drop duplicate change events on the same day. Only a
 * price of an earlier link gives way to the new one.
 */

import { getEffectiveConfig } from '../config';
import { getITADClient, getAndResetItadApiCalls } from '../itad/client';
import {
  bulkInsertPriceSnapshots,
  createSyncLog,
  completeSyncLog,
  getGameItadInfo,
  type PriceSnapshotInsert,
} from '../db/queries';
import type { ITADHistoryEntry } from '../itad/types';
import { BASE_CURRENCY } from './types';
import { relinkItadId } from './itad-relink';

export interface BackfillResult {
  gameId: number;
  /** Everything the last request returned: `inserted + skipped + unusable`. */
  events: number;
  /** Stored, on a free store and day or in place of a price of an earlier link. */
  inserted: number;
  /** Not added: there was already a price from that store and day, maybe a different one. */
  skipped: number;
  /** Dropped by `mapHistoryToSnapshots`: no price, shop or date, or not in USD. */
  unusable: number;
  syncLogId: number;
}

/**
 * The game got another link while its history was being fetched, so none of it was
 * stored. The message leaves out the title: the manual route matches on the text.
 */
export class PriceLinkReplacedError extends Error {
  constructor(gameId: number) {
    super(`The price link of game ${gameId} was replaced during the fetch, so its history was not stored`);
    this.name = 'PriceLinkReplacedError';
  }
}

/**
 * `onFetch` is told each link just before its history is requested, so a caller
 * can stamp or count against that link, also when the request throws.
 */
export async function backfillPriceHistory(
  gameId: number,
  options: { since?: Date; onFetch?: (itadGameId: string) => void } = {}
): Promise<BackfillResult> {
  const config = getEffectiveConfig();
  if (!config.itadApiKey) {
    throw new Error('ITAD API Key is required. Configure it in Settings.');
  }

  const game = getGameItadInfo(gameId);
  if (!game) {
    throw new Error(`Game ${gameId} not found`);
  }
  if (!game.itadGameId) {
    throw new Error(
      `Game "${game.title}" is not linked to ITAD yet — run a price sync first.`
    );
  }

  const syncLogId = createSyncLog('itad_history');

  try {
    const client = getITADClient();
    let fetchedLink = game.itadGameId;
    const fetchHistory = (link: string) => {
      fetchedLink = link;
      options.onFetch?.(link);
      return client.getPriceHistory(link, { since: options.since });
    };
    let events = await fetchHistory(game.itadGameId);

    // A stored id with no history may be dead: look the game up once.
    if (events.length === 0) {
      const lookup = await client.lookupBySteamAppId(game.steamAppId);
      const newId = relinkItadId(
        { ...game, itadGameId: game.itadGameId },
        lookup?.game?.id,
        lookup?.game?.title,
      );
      if (newId) {
        events = await fetchHistory(newId);
      }
    }

    const rows = mapHistoryToSnapshots(gameId, events);
    const outcome = bulkInsertPriceSnapshots(rows, fetchedLink);
    if (outcome === 'refused') throw new PriceLinkReplacedError(gameId);
    const { inserted, skipped } = outcome;

    completeSyncLog(syncLogId, 'success', inserted, undefined, events.length, 0, getAndResetItadApiCalls());

    return {
      gameId,
      events: events.length,
      inserted,
      skipped,
      unusable: events.length - rows.length,
      syncLogId,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    completeSyncLog(syncLogId, 'error', 0, message, undefined, undefined, getAndResetItadApiCalls());
    throw error;
  }
}

/**
 * Map ITAD history events to `price_snapshots` insert rows.
 *
 * - `snapshotDate` is the date portion of the event timestamp; the unique
 *   index dedupes multiple changes on the same day per store (keeps first).
 * - `dealScore` and `historicalLowPrice` are intentionally omitted: review %,
 *   HLTB hours, and the running ATL at the time of the event were not known,
 *   and storing today's values against a years-old row would be misleading.
 */
export function mapHistoryToSnapshots(
  gameId: number,
  events: ITADHistoryEntry[]
): PriceSnapshotInsert[] {
  const rows: PriceSnapshotInsert[] = [];
  for (const event of events) {
    const priceCurrent = event.deal?.price?.amount;
    const priceRegular = event.deal?.regular?.amount;
    const storeName = event.shop?.name;
    const snapshotDate = event.timestamp?.slice(0, 10);
    const currency = event.deal?.price?.currency ?? BASE_CURRENCY;

    if (
      priceCurrent === undefined ||
      priceRegular === undefined ||
      !storeName ||
      !snapshotDate
    ) {
      continue;
    }

    // Drop regional storefronts priced in a foreign currency (e.g. GamesPlanet UK in
    // GBP). ITAD returns them even for a US query; charting their raw amount on the USD
    // axis produces phantom sub-ATL dips. See BASE_CURRENCY.
    if (currency !== BASE_CURRENCY) {
      continue;
    }

    rows.push({
      gameId,
      store: storeName,
      priceCurrent,
      priceRegular,
      discountPercent: event.deal?.cut ?? 0,
      currency,
      snapshotDate,
    });
  }
  return rows;
}
