import { ArrowDown, ArrowUp, Bell, CircleDashed, Clock, Sparkle, Undo2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { cueFitsNarrowCard, duration, nearEnd, usd, type Offer } from './purchaseDisplay';

export function SaleBadge({ offer, detail = false }: { offer: Offer; detail?: boolean }) {
  const { kind, dateLabel, event, compactEvent, stale } = offer;
  const label = [dateLabel, event].filter(Boolean).join(' · ');
  if (!label) return null;
  const Icon = stale ? Clock : kind === 'repeat' ? Undo2 : kind === 'unknown' ? CircleDashed
    : kind === 'first-recorded' ? Sparkle : kind ? ArrowDown : ArrowUp;
  const tone = !stale && kind === 'new' ? 'bg-price-low text-price-low-foreground'
    : !stale && kind === 'repeat' ? 'bg-price-return text-price-return-foreground' : 'bg-accent text-foreground';
  return <div role="img" aria-label={label} data-recurrence-kind={kind}
    className={`relative flex w-fit items-center gap-1 rounded-xl px-2 py-1 text-xs font-semibold ${tone} ${detail ? '' : '-mt-3 mx-3'}`}>
    <Icon aria-hidden size={15} className="shrink-0" />
    {detail ? <span>{dateLabel}{dateLabel && event && <br />}{event}</span> : dateLabel?.replace(/, \d{4}$/, '') ?? compactEvent}
  </div>;
}

/** The one price tag: fixed size on a card, where the line positions it, larger on the game page. */
export function PriceTag({ amount, detail = false }: { amount: number; detail?: boolean }) {
  return <span className={`shrink-0 rounded-lg bg-price-tag font-bold text-price-tag-foreground ${detail ? 'px-2 py-1 text-xl'
    : 'inline-flex h-9 w-24 items-center justify-center text-lg'}`}>{usd(amount, amount === 0)}</span>;
}

function GoalClock({ offer, narrow }: { offer: Offer; narrow: boolean }) {
  const { goal, ratio, estimateLabel } = offer;
  if (!goal || offer.stale) return null;
  const hours = duration(goal.hours);
  return <span role="img" aria-label={`Play ${hours} to reach ${goal.rate}. ${estimateLabel}`}
    className="flex items-center gap-1 text-primary text-xs font-medium">
    <svg aria-hidden width="24" height="24" stroke="currentColor" fill="none"
      className={`shrink-0 ${narrow && !(ratio != null && ratio > 1) ? '[@container(min-width:228px)]:-mx-1' : ''}`}>
      <circle cx="12" cy="12" r="8" strokeDasharray={ratio == null ? '2 2' : undefined} fill={ratio != null && ratio >= 1 ? 'currentColor' : 'none'} />
      {ratio != null && ratio < 1 && <path fill="currentColor" stroke="none"
        d={`M12 12V4 A8 8 0 ${ratio > .5 ? 1 : 0} 1 ${12 + 8 * Math.sin(2 * Math.PI * ratio)} ${12 - 8 * Math.cos(2 * Math.PI * ratio)}Z`} />}
      {ratio != null && ratio > 1 && <circle cx="12" cy="12" r="11" strokeWidth="2" />}
    </svg>
    {hours} for {goal.rate}
  </span>;
}

export function HoursBar({ hours, maximum, goal, active }: { hours: number; maximum: number; goal?: number; active: boolean }) {
  const tick = goal && `${100 * goal / maximum}%`;
  return <svg aria-hidden width="100%" height="12" className="overflow-visible rounded bg-accent">
    <rect rx="3" width={`${100 * hours / maximum}%`} height="6" y="3" fill="currentColor" className={active ? 'text-primary' : 'text-muted-foreground'} />
    {tick && <line x1={tick} x2={tick} y2="12" stroke="currentColor" strokeWidth="3" className="text-foreground" />}
  </svg>;
}

function PriceLine({ offer, threshold, detail }: { offer: Offer; threshold?: number; detail: boolean }) {
  const { amount, low, usual, position, thin, conflict, diamond, notch, previous, dateLabel, stale } = offer;
  if (amount == null) return null;
  const exact = usd(amount, true);
  const showLow = !conflict && !thin && low != null;
  const showUsual = !conflict && usual != null;
  const point = position != null ? `${position * 100}%` : null;
  const target = detail && threshold != null && Number.isFinite(threshold) ? Math.round(threshold * 100) : null;
  const bell = point && target != null && low != null && usual != null && target >= low && target <= usual
    ? `${100 * (target - low) / (usual - low)}%` : null;
  const marks = [diamond && `At the low of ${exact}`, notch != null && previous != null && `Previous low ${usd(previous / 100, true)}`,
    stale && `Old price: ${exact}${offer.date ? ` from ${offer.date}` : ', date unknown'}`,
    bell && target != null && `Price alert at ${usd(target / 100, true)} or less`].filter(Boolean).join('. ');
  const label = [`${dateLabel ?? 'Today'} ${exact}`, thin && !conflict && 'Too little history for a low',
    showLow && `lowest ${usd(low / 100, true)}`, showUsual && `usual ${usd(usual / 100, true)}`].filter(Boolean).join(', ');
  const tag = <PriceTag amount={amount} />;
  const name = marks ? `${label}. ${marks}` : label;
  // The game page draws the tag above this line. With no position, no rail and no endpoint
  // there is nothing to picture here, so the name is said as text instead.
  const blank = detail && !point && !(thin && !conflict) && !showLow && !showUsual;
  // Only what nothing else on the page shows; the name above keeps every figure.
  const note = [thin && !conflict && 'Too little history for a low', marks].filter(Boolean).join('. ');
  return <>
    {blank ? <span className="sr-only">{name}</span> : <div role="img" aria-label={name} className="relative text-xs">
      {!detail && (point ? (
        <div className="mr-24 h-9">
          <svg aria-hidden width="100%" height="36" className="overflow-visible">
            <foreignObject x={point} width="96" height="36" className="overflow-visible">
              <div className="grid justify-items-center">{tag}</div>
            </foreignObject>
          </svg>
        </div>
      ) : tag)}
      {!detail && !point && stale && <svg aria-hidden width="16" height="16" className="inline-block text-muted-foreground">
        <circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" strokeWidth="2" />
      </svg>}
      {(point || (thin && !conflict)) && <div className="mx-2">
        <svg aria-hidden width="100%" height={bell ? 48 : 26} className="overflow-visible text-muted-foreground">
          <line y1="12" y2="12" x2="100%" stroke="currentColor" strokeWidth="2" strokeDasharray={thin ? '5 4' : undefined} />
          {point && <>
            {!thin && <line y1="12" y2="12" x2={point} stroke="currentColor" strokeWidth="5" className="text-primary" />}
            {notch != null && <line x1={`${notch * 100}%`} x2={`${notch * 100}%`} y1="3" y2="20" strokeWidth="3" stroke="currentColor" className="text-foreground" />}
            <svg x={point} y="12" className="overflow-visible">
              {!detail && <path d="M-6 -13H6L0 -6Z" fill="currentColor" className="text-price-tag" />}
              {diamond ? <path d="M0 -7L7 0 0 7 -7 0Z" fill="currentColor" className="text-price-low" />
                : <>
                  {stale && <circle r="6" fill="currentColor" className="text-card" />}
                  <circle r="5" fill={stale ? 'none' : 'currentColor'} stroke="currentColor" strokeWidth="2" className="text-foreground" />
                </>}
            </svg>
            {bell && <svg x={bell} y="23" className="overflow-visible text-primary"><Bell x={-9} size={18} /></svg>}
          </>}
        </svg>
      </div>}
      <div className="flex flex-wrap justify-between gap-1 text-muted-foreground">
        {showLow && <span>{usd(low / 100)} low</span>}
        {showUsual && <span className="ml-auto">{usd(usual / 100)} usual</span>}
      </div>
    </div>}
    {detail && note && <p className="text-xs text-muted-foreground" aria-hidden>{note}</p>}
  </>;
}

interface PurchaseOfferProps {
  offer: Offer;
  detail?: boolean;
  threshold?: number;
  title?: string;
  /** Store shown beside a free tag on the game page; the card names its own. */
  store?: ReactNode;
}

export function PurchaseOffer({ offer, detail = false, threshold, title, store }: PurchaseOfferProps) {
  if (offer.amount == null) return <p className="text-xs text-muted-foreground">No price data</p>;
  if (!offer.paid) return <div className="space-y-1 tabular-nums">
    <div className="flex items-center gap-2">
      <PriceTag amount={offer.amount} detail={detail} />
      {offer.stale && <svg role="img" aria-label={`Old price: $0.00${offer.date ? ` from ${offer.date}` : ', date unknown'}`}
        width="16" height="16" className="shrink-0 text-muted-foreground">
        <circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" strokeWidth="2" />
      </svg>}
      {detail ? store : offer.store && <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{offer.store}</span>}
    </div>
    <p className="text-xs text-muted-foreground">Free — no hourly target applies</p>
  </div>;
  // Beside the tag when its wider side has room. Around the midpoint, or for
  // long labels, let the cue take its own row above instead.
  const side = (offer.position ?? 0) < .5 ? 'right-0 items-end' : 'left-0 items-start';
  const narrow = cueFitsNarrowCard(offer, title);
  const wide = nearEnd(offer) && (offer.store?.length ?? 0) < 14 && (offer.goal?.rate.length ?? 0) < 9 && (offer.goal?.hours ?? 0) < 1000;
  const fit = narrow ? '[@container(min-width:228px)]:absolute [@container(min-width:228px)]:-top-0.5 [@container(min-width:228px)]:whitespace-nowrap'
    : wide ? '[@container(min-width:320px)]:absolute [@container(min-width:320px)]:max-w-[155px]' : '';
  return <div className="relative tabular-nums">
    {!detail && <div className={`top-0 flex flex-col text-xs text-muted-foreground [overflow-wrap:anywhere] ${side} ${fit}`}>
      {offer.store}<GoalClock offer={offer} narrow={narrow} />
    </div>}
    <PriceLine offer={offer} detail={detail} threshold={threshold} />
  </div>;
}
