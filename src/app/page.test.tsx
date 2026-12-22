// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const queries = vi.hoisted(() => ({
  getUserGameCount: vi.fn(),
  getDashboardStats: vi.fn(),
  getDealsCount: vi.fn(),
  getBacklogStats: vi.fn(),
  getAlertStats: vi.fn(),
  getGenreDistribution: vi.fn(),
  getDealScoreDistribution: vi.fn(),
  getRecentWishlisted: vi.fn(),
  getRecentPlayed: vi.fn(),
  getRecentAtlEvents: vi.fn(),
  getValueReceivedOverview: vi.fn(),
  getEnrichedGames: vi.fn(),
  getUnreleasedWishlistTitles: vi.fn(),
  getRecentSyncLogs: vi.fn(),
}));

vi.mock('@/lib/db/queries', () => queries);
vi.mock('@/lib/auth-helpers', () => ({ getSession: async () => ({ user: { id: 'user-1' } }) }));
vi.mock('next/navigation', () => ({ redirect: () => { throw new Error('redirect'); } }));
vi.mock('@/lib/onboarding/state', () => ({
  getOnboardingState: () => ({ wizardCompletedAt: '2026-01-01T00:00:00.000Z' }),
  updateOnboardingState: vi.fn(),
  computeChecklist: () => ({ items: [], allDone: true, dismissed: false }),
  computeTriageNudge: () => ({ shouldShow: false, untriagedCount: 0, ratedCount: 0 }),
}));
vi.mock('@/lib/sync/drain', () => ({ getDrainProgressForUser: () => ({ running: false }) }));
vi.mock('@/components/dashboard/GenreChart', () => ({ default: () => null }));
vi.mock('@/components/dashboard/DealScoreChart', () => ({ default: () => null }));
vi.mock('@/components/dashboard/ValueReceivedChart', () => ({ default: () => null }));
vi.mock('@/components/dashboard/ValueSummaryCard', () => ({ ValueSummaryCard: () => null }));
vi.mock('@/components/dashboard/RecentActivityFeed', () => ({ default: () => null }));

import DashboardPage from './page';

beforeEach(() => {
  queries.getDashboardStats.mockReturnValue({ libraryCount: 321, wishlistCount: 45, watchlistCount: 6, totalPlaytimeHours: 789 });
  queries.getDealsCount.mockReturnValue(17);
  queries.getBacklogStats.mockReturnValue({ unplayedCount: 98, totalOwned: 321 });
  queries.getAlertStats.mockReturnValue({ activeCount: 23, recentlyTriggered: 0 });
  queries.getGenreDistribution.mockReturnValue([]);
  queries.getDealScoreDistribution.mockReturnValue([]);
  queries.getRecentWishlisted.mockReturnValue([]);
  queries.getRecentPlayed.mockReturnValue([]);
  queries.getRecentAtlEvents.mockReturnValue([]);
  queries.getValueReceivedOverview.mockReturnValue({ distribution: [], stats: {} });
  queries.getEnrichedGames.mockReturnValue({ games: [{ id: 1, title: 'Waiting game' }], total: 1 });
  queries.getUnreleasedWishlistTitles.mockReturnValue([
    { id: 2, title: 'Undated game', releaseDate: undefined },
    { id: 3, title: 'Later game', releaseDate: 'Mar 3, 2031' },
    { id: 4, title: 'Sooner game', releaseDate: 'Mar 3, 2030' },
  ]);
  queries.getRecentSyncLogs.mockReturnValue([
    { status: 'error', completedAt: '2026-05-06T07:08:00.000Z' },
    { status: 'success', completedAt: '2026-03-04T05:06:00.000Z' },
  ]);
});

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const stat = (label: string) => screen.getAllByText(label)[0].closest('a')?.textContent;

it('shows every read when none fails', async () => {
  render(await DashboardPage());
  expect(stat('Library')).toBe('Library321');
  expect(stat('Backlog')).toBe('Backlog98');
  expect(screen.getByText('Value Received')).toBeTruthy();
  expect(screen.getByText('Waiting game')).toBeTruthy();
  expect(screen.getAllByText(/^(Undated|Later|Sooner) game$/).map((e) => e.textContent))
    .toEqual(['Sooner game', 'Later game', 'Undated game']);
  expect(screen.getByText('Mar 4, 5:06 AM')).toBeTruthy();
});

it('keeps the values read before a failing read, and renders without the later ones', async () => {
  queries.getBacklogStats.mockImplementation(() => { throw new Error('no such table'); });
  render(await DashboardPage());
  expect(stat('Library')).toBe('Library321');
  expect(stat('On Sale')).toBe('On Sale17');
  expect(stat('Backlog')).toBe('Backlog—');
  expect(stat('Alerts')).toBe('Alerts—');
  expect(screen.queryByText('Waiting game')).toBeNull();
  expect(screen.getByText('Never')).toBeTruthy();
  expect(queries.getAlertStats).not.toHaveBeenCalled();
});
