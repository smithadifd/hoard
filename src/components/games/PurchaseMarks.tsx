import { Fragment } from 'react';
import { Heart, ThumbsUp } from 'lucide-react';
import type { EnrichedGame } from '@/types';
import { basisFor } from '../prices/purchaseDisplay';

const levels = [1, 2, 3, 4, 5];
function InterestHeart({ filled, dotted, large }: { filled: boolean; dotted?: boolean; large?: boolean }) {
  return <Heart aria-hidden size={large ? 22 : 16} strokeDasharray={dotted ? '2 3' : undefined}
    className={filled ? 'text-interest-heart' : 'text-muted-foreground'} fill={filled ? 'currentColor' : 'none'} />;
}

export function InterestMark({ rating }: { rating?: number }) {
  return <span role="img" aria-label={rating ? `Interest ${rating} of 5` : 'Not rated'} className="flex items-center text-xs">
    {rating ? levels.map(n => <InterestHeart key={n} filled={n <= rating} />)
      : <><InterestHeart filled={false} dotted /><span className="ml-1">Not rated</span></>}
  </span>;
}

export function InterestButtons({ rating, onChange, saving }: { rating?: number; onChange: (value: number) => void; saving: boolean }) {
  return <div className="flex flex-wrap items-center justify-between gap-x-3">
    <div>
      <h2 className="font-headline font-bold">Interest</h2>
      {!rating && <p className="text-xs text-muted-foreground">Not rated</p>}
    </div>
    {/* Pulled out by the button's padding, so that on a row of its own the first heart meets the heading. */}
    <div className="-ml-[11px] -mr-2 flex">
      {levels.map(n => <button key={n} type="button" className="grid size-11 place-items-center rounded focus-visible:ring-2 ring-ring"
        aria-label={`Set interest to ${n} of 5`} aria-pressed={n === rating} disabled={saving} onClick={() => onChange(n)}>
        <InterestHeart filled={rating != null && n <= rating} large />
      </button>)}
    </div>
  </div>;
}

/**
 * What the header may say half of the recent reviewers played, or null. The stored figure is the median of
 * the total hours on record of a game's recent Steam reviewers. It is named under the conditions of
 * the automatic $/hr basis, whichever basis this game is on, and rounded down so that "or more"
 * stays true.
 */
function reviewerHours(game: EnrichedGame): string | null {
  const { source, hours } = basisFor(game, 'auto');
  if (source !== 'steam_reviews' || hours == null) return null;
  if (hours < 1) return 'under 1 hour';
  const whole = Math.floor(hours);
  return `${whole.toLocaleString('en-US')} hour${whole === 1 ? '' : 's'} or more`;
}

/** The header's line. Each part moves down whole: no comma starts a line and no word is left alone. */
function ReviewLine({ said, played }: { said: string[]; played: string }) {
  return <p className="text-sm tabular-nums">
    {said.map(part => <Fragment key={part}><span className="inline-block">{`${part},`}</span>{' '}</Fragment>)}
    <span className="inline-block">
      <span className="inline-block">{said.length ? 'half' : 'Half'} of recent reviewers played</span>{' '}
      <span className="inline-block">{played}</span>
    </span>
  </p>;
}

export function SteamMark({ game, detail }: { game: EnrichedGame; detail?: boolean }) {
  const { reviewCount: count, reviewScore: score } = game;
  const reviews = count ? `${count.toLocaleString('en-US')} Steam review${count === 1 ? '' : 's'}` : null;
  const said = score == null || count === 0 ? (reviews ? [reviews] : [])
    : reviews ? [`${score}% positive`, reviews] : [`${score}% positive on Steam`];
  const label = said.join(', ') || 'No reviews';
  if (detail) {
    const played = reviewerHours(game);
    return played ? <ReviewLine said={said} played={played} /> : <p className="text-sm tabular-nums">{label}</p>;
  }
  const bars = !count ? 0 : count < 50 ? 1 : count < 500 ? 2 : 3;
  return <span role="img" aria-label={label} className="flex items-center gap-1 text-xs text-muted-foreground">
    {score == null || count === 0 ? label : <>
      <ThumbsUp aria-hidden size={14} />{score}%
      {count != null && <>
        <svg aria-hidden width="17" height="16" stroke="currentColor">
          {[1, 2, 3].map(i => <rect key={i} x={1 + (i - 1) * 6} y={15 - i * 4} width="3" height={i * 4} fill={i <= bars ? 'currentColor' : 'none'} />)}
        </svg>
        {count < 1000 ? count : `${Number((count / 1000).toFixed(1))}K`}
      </>}
    </>}
  </span>;
}
