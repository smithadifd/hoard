import type { GameFilters } from '@/types';

export const PICK_PAGE_SIZE = 100;

export function buildFetchUrl(baseFilters: GameFilters, page: number): string {
  const params = new URLSearchParams();
  params.set('pageSize', String(PICK_PAGE_SIZE));
  params.set('page', String(page));
  if (baseFilters.view) params.set('view', baseFilters.view);
  if (baseFilters.search) params.set('search', baseFilters.search);
  if (baseFilters.sortBy) params.set('sortBy', baseFilters.sortBy);
  if (baseFilters.sortOrder) params.set('sortOrder', baseFilters.sortOrder);
  if (baseFilters.playtimeStatus) params.set('playtimeStatus', baseFilters.playtimeStatus);
  if (baseFilters.maxHours !== undefined) params.set('maxHours', String(baseFilters.maxHours));
  if (baseFilters.minHours !== undefined) params.set('minHours', String(baseFilters.minHours));
  if (baseFilters.coop !== undefined) params.set('coop', String(baseFilters.coop));
  if (baseFilters.onSale !== undefined) params.set('onSale', String(baseFilters.onSale));
  if (baseFilters.maxPrice !== undefined) params.set('maxPrice', String(baseFilters.maxPrice));
  if (baseFilters.minReview !== undefined) params.set('minReview', String(baseFilters.minReview));
  if (baseFilters.maxReviewCount !== undefined) params.set('maxReviewCount', String(baseFilters.maxReviewCount));
  if (baseFilters.minInterest !== undefined) params.set('minInterest', String(baseFilters.minInterest));
  if (baseFilters.strictFilters !== undefined) params.set('strictFilters', String(baseFilters.strictFilters));
  if (baseFilters.hideDone) params.set('hideDone', 'true');
  if (baseFilters.genres?.length) params.set('genres', baseFilters.genres.join(','));
  if (baseFilters.excludeTags?.length) params.set('excludeTags', baseFilters.excludeTags.join(','));
  return `/api/games?${params.toString()}`;
}
