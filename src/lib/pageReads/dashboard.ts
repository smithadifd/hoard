import {
  getAlertStats,
  getBacklogStats,
  getDashboardStats,
  getDealScoreDistribution,
  getDealsCount,
  getEnrichedGames,
  getGenreDistribution,
  getRecentAtlEvents,
  getRecentPlayed,
  getRecentSyncLogs,
  getRecentWishlisted,
  getUnreleasedWishlistTitles,
  getValueReceivedOverview,
} from '@/lib/db/queries';
import { computeChecklist, computeTriageNudge } from '@/lib/onboarding/state';
import { getDrainProgressForUser } from '@/lib/sync/drain';
import { getReleaseBucket, parseReleaseDate } from '@/lib/utils/releaseDate';

/**
 * Every database read behind the front page, in the order the page runs them.
 *
 * The page and the check that runs after a deploy (src/lib/pageCheck.ts) both
 * use this list, so a read added here is timed on real data before anyone opens
 * the page.
 */
export const DASHBOARD_READS = {
  stats: (userId: string) => getDashboardStats(userId),
  dealsActive: () => getDealsCount(),
  backlogStats: (userId: string) => getBacklogStats(userId),
  alertStats: (userId: string) => getAlertStats(userId),
  genreData: (userId: string) => getGenreDistribution(userId),
  dealScoreData: (userId: string) => getDealScoreDistribution(userId),
  recentWishlisted: (userId: string) => getRecentWishlisted(userId),
  recentPlayed: (userId: string) => getRecentPlayed(userId),
  recentAtls: (userId: string) => getRecentAtlEvents(userId),
  valueOverview: (userId: string) => getValueReceivedOverview(userId),
  mostValueWaiting: (userId: string) =>
    getEnrichedGames(
      { playtimeStatus: 'backlog', sortBy: 'valueWaiting', sortOrder: 'desc' },
      1,
      5,
      userId,
    ).games,
  checklist: (userId: string) => computeChecklist(userId),
  drainProgress: (userId: string) => getDrainProgressForUser(userId),
  triageNudge: (userId: string) => computeTriageNudge(userId),
  upcomingReleases: (userId: string) => upcomingReleases(userId),
  lastSyncLabel: () => lastSyncLabel(),
};

type DashboardReads = typeof DASHBOARD_READS;
export type DashboardData = { [Name in keyof DashboardReads]: ReturnType<DashboardReads[Name]> };

/**
 * Run the front page's reads. The first one that fails ends the run, and the
 * values read before it are kept, so the page still renders with those.
 */
export function readDashboard(userId: string): Partial<DashboardData> {
  const data: Record<string, unknown> = {};
  try {
    for (const [name, read] of Object.entries<(userId: string) => unknown>(DASHBOARD_READS)) {
      data[name] = read(userId);
    }
  } catch {
    // DB not initialized yet
  }
  return data as Partial<DashboardData>;
}

/** The next five unreleased wishlist games, dated ones first. */
function upcomingReleases(userId: string) {
  const now = new Date();
  return getUnreleasedWishlistTitles(userId)
    .map((g) => {
      const parsed = parseReleaseDate(g.releaseDate);
      const bucket = getReleaseBucket(parsed, now);
      return { title: g.title, releaseLabel: parsed.label, id: g.id, bucket, date: parsed.date };
    })
    .sort((a, b) => {
      if (a.date && b.date) return a.date.getTime() - b.date.getTime();
      if (a.date) return -1;
      if (b.date) return 1;
      return a.title.localeCompare(b.title);
    })
    .slice(0, 5);
}

function lastSyncLabel(): string {
  const logs = getRecentSyncLogs(5);
  const lastSync = logs.find((l) => l.status === 'success' || l.status === 'partial');
  if (!lastSync?.completedAt) return 'Never';
  return new Date(lastSync.completedAt).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}
