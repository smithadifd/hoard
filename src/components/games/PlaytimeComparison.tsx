import { formatTargetHours } from '@/lib/scoring/valueTargetCopy';
import { comparePlaytimes, type PlaytimeComparisonInput } from '@/lib/utils/playtime';

const EXPLANATION = {
  above:
    'Reviewer hours are all the time reviewers have on record. Time beyond the story can be side content, idle time, multiplayer or repeat play; these figures cannot say which.',
  below:
    'Reviewer hours are all the time reviewers have on record. Reviews can be written before the story is finished, so a lower median does not mean the story is shorter.',
  equal:
    'Reviewer hours are all the time reviewers have on record, on anything in the game. A match does not show that reviewers finished the story.',
} as const;

/**
 * How the Steam reviewers' median compares with the main-story length. Renders
 * nothing unless both measures are usable; each figure keeps its own tile on
 * the page either way. Reads the stored measures, so it does not change with
 * the $/hour basis.
 */
export function PlaytimeComparison({ game }: { game: PlaytimeComparisonInput }) {
  const comparison = comparePlaytimes(game);
  if (
    comparison.kind === 'single-source' ||
    comparison.kind === 'insufficient-sample' ||
    comparison.kind === 'neither'
  ) {
    return null;
  }

  const reviewers = formatTargetHours(comparison.reviewerHours);
  const story = formatTargetHours(comparison.storyHours);
  const gap = formatTargetHours(comparison.differenceHours);
  const headline =
    comparison.kind === 'equal'
      ? `Reviewers' median and the main story match at ${story}`
      : `Reviewers' median is ${gap} ${comparison.kind === 'above' ? 'more' : 'less'} than the main story`;

  return (
    <section className="rounded-xl bg-card p-5 space-y-1" data-testid="playtime-comparison">
      <h2 className="text-xs font-label font-semibold uppercase tracking-widest text-muted-foreground">
        Reviewer hours and story length
      </h2>
      <p className="text-sm font-medium">{headline}</p>
      <p className="text-xs text-muted-foreground">
        {`Reviewers' median: ${reviewers} (Steam, from ${comparison.sampleSize.toLocaleString('en-US')} reviews)`}
      </p>
      <p className="text-xs text-muted-foreground">
        {`Main story: ${story} (${comparison.storyOrigin === 'manual' ? 'entered by you' : 'HowLongToBeat, cached'})`}
      </p>
      <p className="text-xs text-muted-foreground">{EXPLANATION[comparison.kind]}</p>
    </section>
  );
}
