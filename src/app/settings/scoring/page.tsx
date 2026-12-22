import Link from 'next/link';
import { redirect } from 'next/navigation';
import {
  countAutomaticBasisCandidates,
  getScoringConfig,
  getBacklogThreshold,
  getPlayAgainCompletionPct,
  getPlayAgainDormantMonths,
} from '@/lib/db/queries';
import { getSession } from '@/lib/auth-helpers';
import { ScoringConfig } from '@/components/settings/ScoringConfig';
import { DEFAULT_WEIGHTS, DEFAULT_THRESHOLDS } from '@/lib/scoring/types';

export const dynamic = 'force-dynamic';

export default async function ScoringPage() {
  const session = await getSession();
  if (!session) redirect('/login');

  let weights = DEFAULT_WEIGHTS;
  let thresholds = DEFAULT_THRESHOLDS;
  let backlogThreshold = 10;
  let playAgainCompletionPct = 50;
  let playAgainDormantMonths = 24;
  try {
    const config = getScoringConfig();
    weights = config.weights;
    thresholds = config.thresholds;
    backlogThreshold = getBacklogThreshold();
    playAgainCompletionPct = getPlayAgainCompletionPct();
    playAgainDormantMonths = getPlayAgainDormantMonths();
  } catch {
    // DB not initialized yet — render with defaults
  }

  let olderGames = 0;
  try {
    olderGames = countAutomaticBasisCandidates(session.user.id);
  } catch (error) {
    // The card is an extra; the form must still render without it.
    console.error('[settings/scoring] older-game count failed:', error);
  }

  return (
    <div className="space-y-6">
      <ScoringConfig
        initialWeights={weights}
        initialThresholds={thresholds}
        initialBacklogThreshold={backlogThreshold}
        initialPlayAgainCompletionPct={playAgainCompletionPct}
        initialPlayAgainDormantMonths={playAgainDormantMonths}
      />
      {olderGames > 0 && (
        <section
          aria-label="Older estimates"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-card p-4 text-sm"
        >
          <p>
            {olderGames === 1
              ? '1 older game still uses story hours first.'
              : `${olderGames} older games still use story hours first.`}
          </p>
          <Link
            href="/settings/scoring/estimates"
            className="inline-flex min-h-[44px] items-center rounded-md bg-secondary px-4 py-2 font-medium text-secondary-foreground transition-colors hover:bg-secondary/80"
          >
            Preview Automatic
          </Link>
        </section>
      )}
    </div>
  );
}
