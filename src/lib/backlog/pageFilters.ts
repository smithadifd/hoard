import type { GameFilters } from '@/types';
import { parseGameFiltersFromParams } from '@/lib/utils/filters';

/**
 * The backlog page's filters: its defaults, then the URL's filters, then the
 * rules a URL cannot change. Done games (user_games.is_ignored) never show on
 * the backlog, whatever playtime filter is picked.
 */
export function buildBacklogFilters(params: Record<string, string | string[] | undefined>): GameFilters {
  const filters: GameFilters = {
    view: 'library',
    strictFilters: true, // Backlog always uses strict filters — no NULL pass-through
    // Default to "Most Value Waiting": the backlog's whole job is "what should I play
    // next?", and valueWaiting (well-reviewed × high-interest × unplayed hours) answers it.
    sortBy: 'valueWaiting',
    sortOrder: 'desc',
    playtimeStatus: 'backlog', // Default to smart backlog (unplayed + barely started)
    ...parseGameFiltersFromParams(params),
  };

  // Allow toggling strict filters off via URL param
  if (params.showMissing === 'true') {
    filters.strictFilters = false;
  }

  // Set last so no URL can turn it off.
  filters.hideDone = true;

  return filters;
}
