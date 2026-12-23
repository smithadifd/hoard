import {
  getEnrichedGames,
  getPendingPricePaidSuggestionsIfEnabled,
  getValueReceivedOverview,
} from '@/lib/db/queries';
import { parseGameFiltersFromParams } from '@/lib/utils/filters';
import type { GameFilters } from '@/types';

export const LIBRARY_PAGE_SIZE = 24;

/** The filters the library page uses for these URL parameters. */
export function libraryFilters(params: Record<string, string | string[] | undefined>): GameFilters {
  return {
    view: 'library',
    // Lead with realized value — the library's answer to the wishlist's deal score.
    // Any explicit ?sortBy in the URL (set by the filter controls) overrides this default.
    sortBy: 'valueReceived',
    sortOrder: 'desc',
    ...parseGameFiltersFromParams(params),
  };
}

/**
 * Every database read behind the library page.
 *
 * The page and the check that runs after a deploy (src/lib/pageCheck.ts) both
 * use this list, so a read added here is timed on real data before anyone opens
 * the page.
 */
export const LIBRARY_READS = {
  games: (userId: string, filters: GameFilters) => getEnrichedGames(filters, 1, LIBRARY_PAGE_SIZE, userId),
  // Filter-aware: pass the Library's own filters so these cards describe the
  // filtered set on screen, not the whole owned library (the Dashboard's cards
  // call getValueReceivedOverview with no filters and stay library-wide).
  valueOverview: (userId: string, filters: GameFilters) => getValueReceivedOverview(userId, filters),
  // Gated on the price_paid_suggestions_enabled setting: when the feature is
  // turned off, this returns no rows even if suggestions still exist in the DB,
  // so the banner (and the page it links to) stay hidden.
  pendingPrices: (userId: string) => getPendingPricePaidSuggestionsIfEnabled(userId),
};
