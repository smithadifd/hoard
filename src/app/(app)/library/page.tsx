import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Wallet, DollarSign, Sparkles, ChevronRight, Scale } from 'lucide-react';
import type { ValueReceivedOverview } from '@/lib/db/queries';
import { getSession } from '@/lib/auth-helpers';
import { InfiniteGameGrid } from '@/components/games/InfiniteGameGrid';
import { GameListFilters } from '@/components/filters/GameListFilters';
import ValueReceivedChart from '@/components/dashboard/ValueReceivedChart';
import { ValueSummaryCard } from '@/components/dashboard/ValueSummaryCard';
import { LIBRARY_PAGE_SIZE, LIBRARY_READS, libraryFilters } from '@/lib/pageReads/library';

export const dynamic = 'force-dynamic';

interface LibraryPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function LibraryPage({ searchParams }: LibraryPageProps) {
  const session = await getSession();
  if (!session) redirect('/login');

  const params = await searchParams;

  const filters = libraryFilters(params);

  // Every read of this page lives in LIBRARY_READS, which the check after a
  // deploy also runs.
  const { games, total } = LIBRARY_READS.games(session.user.id, filters);

  let valueOverview: ValueReceivedOverview | null = null;
  try {
    valueOverview = LIBRARY_READS.valueOverview(session.user.id, filters);
  } catch {
    // DB not ready yet — fall back to the grid without the value rollup.
  }

  let pendingSuggestionCount = 0;
  try {
    pendingSuggestionCount = LIBRARY_READS.pendingPrices(session.user.id).length;
  } catch {
    // DB not ready yet — banner just won't show.
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-headline font-extrabold tracking-tight">Library</h1>
        <p className="text-muted-foreground mt-1">
          {total > 0 ? `${total} owned games` : 'Your owned games — filter, sort, and find your next play'}
        </p>
      </div>

      {/* Backlog nudge: newly-detected purchases with an unconfirmed price estimate.
          Links to the bulk-confirm page rather than duplicating the list here. */}
      {pendingSuggestionCount > 0 && (
        <Link
          href="/library/pending-prices"
          className="flex items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 text-sm hover:bg-amber-500/10 transition-colors"
        >
          <Sparkles className="h-4 w-4 text-amber-400 shrink-0" />
          <span>
            {pendingSuggestionCount} game{pendingSuggestionCount === 1 ? '' : 's'} with an estimated price awaiting confirmation.
          </span>
          <ChevronRight className="h-4 w-4 ml-auto text-muted-foreground shrink-0" />
        </Link>
      )}

      {/* Lead with Value Received — the same rollup chrome the dashboard shows, but computed
          from THIS page's filtered set (see getValueReceivedOverview(filters) above) rather
          than the whole owned library, so the headline number matches the grid beneath it.
          The "N filtered games" suffix states that scope instead of leaving it implicit. */}
      {total > 0 && valueOverview && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <ValueCard icon={<Wallet className="h-4 w-4" />} title={`Value Received — ${total} filtered game${total === 1 ? '' : 's'}`}>
            <ValueReceivedChart data={valueOverview.distribution} />
          </ValueCard>
          <ValueCard icon={<DollarSign className="h-4 w-4" />} title={`Spending & Value — ${total} filtered game${total === 1 ? '' : 's'}`}>
            <ValueSummaryCard stats={valueOverview.stats} />
          </ValueCard>
        </div>
      )}

      {total > 0 && (
        <Link
          href="/library/deal-outcomes"
          className="inline-flex items-center gap-1.5 text-sm text-primary hover:underline"
        >
          <Scale className="h-4 w-4" />
          See how your deals played out (expected vs realized value) →
        </Link>
      )}

      <GameListFilters currentFilters={filters} showValueFilters />

      <InfiniteGameGrid
        initialGames={games}
        initialTotal={total}
        filters={filters}
        pageSize={LIBRARY_PAGE_SIZE}
        from="library"
        emptyMessage="No games found. Sync your Steam library from Settings to get started."
      />
    </div>
  );
}

/** Card chrome matching the dashboard's Value Received cards (rounded-xl bg-card, icon + label). */
function ValueCard({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-xl bg-card p-5">
      <div className="flex items-center gap-2 mb-4">
        <span className="text-primary">{icon}</span>
        <h2 className="text-xs font-label font-semibold uppercase tracking-widest text-muted-foreground">{title}</h2>
      </div>
      {children}
    </div>
  );
}
