import { ArrowDown, ArrowUp, Bell, CircleDashed, Clock, Sparkle, Undo2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { duration, usd, type Offer } from './purchaseDisplay';

/** On a card the badge hangs from the foot of its region, so a second line grows up over the art. */
export function SaleBadge({ offer, detail = false }: { offer: Offer; detail?: boolean }) {
  const { kind, dateLabel, event, compactEvent, stale } = offer;
  const label = [dateLabel, event].filter(Boolean).join(' · ');
  if (!label) return null;
  const Icon = stale ? Clock : kind === 'repeat' ? Undo2 : kind === 'unknown' ? CircleDashed
    : kind === 'first-recorded' ? Sparkle : kind ? ArrowDown : ArrowUp;
  const tone = !stale && kind === 'new' ? 'bg-price-low text-price-low-foreground'
    : !stale && kind === 'repeat' ? 'bg-price-return text-price-return-foreground' : 'bg-accent text-foreground';
  return <div role="img" aria-label={label} data-recurrence-kind={kind}
    className={`${detail ? 'relative' : 'absolute inset-x-3 bottom-3'} flex w-fit items-center gap-1 rounded-xl px-2 py-1 text-xs font-semibold ${tone}`}>
    <Icon aria-hidden size={15} className="shrink-0" />
    {detail ? <span>{dateLabel}{dateLabel && event && <br />}{event}</span> : dateLabel?.replace(/, \d{4}$/, '') ?? compactEvent}
  </div>;
}

/** The one price tag: fixed size on a card, larger on the game page. */
export function PriceTag({ amount, detail = false }: { amount: number; detail?: boolean }) {
  return <span className={`shrink-0 rounded-lg bg-price-tag font-bold text-price-tag-foreground ${detail ? 'px-2 py-1 text-xl'
    : 'inline-flex h-9 w-24 items-center justify-center text-lg'}`}>{usd(amount, amount === 0)}</span>;
}

function GoalClock({ offer }: { offer: Offer }) {
  const { goal, ratio, estimateLabel } = offer;
  if (!goal || offer.stale) return null;
  const hours = duration(goal.hours);
  return <span role="img" aria-label={`Play ${hours} to reach ${goal.rate}. ${estimateLabel}`}
    className="flex items-center gap-1 text-primary text-xs font-medium">
    <svg aria-hidden width="24" height="24" stroke="currentColor" fill="none" className="shrink-0">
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

/** Which parts of the price line have a price to stand on. */
function lineParts({ low, usual, position, thin, conflict }: Offer) {
  return {
    point: position != null ? `${position * 100}%` : null,
    short: thin && !conflict,
    lowest: conflict || thin ? null : low,
    regular: conflict ? null : usual,
  };
}

/** The whole price line in words, and apart from it what only its marks say. */
function lineWords(offer: Offer, amount: number, alert: number | null = null) {
  const { diamond, notch, previous, dateLabel, stale } = offer;
  const { short, lowest, regular } = lineParts(offer);
  const exact = usd(amount, true);
  const marks = [diamond && `At the low of ${exact}`, notch != null && previous != null && `Previous low ${usd(previous / 100, true)}`,
    stale && `Old price: ${exact}${offer.date ? ` from ${offer.date}` : ', date unknown'}`,
    alert != null && `Price alert at ${usd(alert / 100, true)} or less`].filter(Boolean).join('. ');
  const thinHistory = short && 'Too little history for a low';
  const label = [`${dateLabel ?? 'Today'} ${exact}`, thinHistory,
    lowest != null && `lowest ${usd(lowest / 100, true)}`, regular != null && `usual ${usd(regular / 100, true)}`].filter(Boolean).join(', ');
  return { name: marks ? `${label}. ${marks}` : label, note: [thinHistory, marks].filter(Boolean).join('. ') };
}

/** The drawn line. Nothing to place and no thin history to show leaves nothing to draw. */
function Rail({ offer, bell = null, detail = false }: { offer: Offer; bell?: string | null; detail?: boolean }) {
  const { thin, diamond, notch, stale } = offer;
  const { point, short } = lineParts(offer);
  if (!point && !short) return null;
  return <div className="mx-2">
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
  </div>;
}

function Endpoints({ offer }: { offer: Offer }) {
  const { lowest, regular } = lineParts(offer);
  return <div className="flex flex-wrap justify-between gap-1 text-muted-foreground">
    {lowest != null && <span>{usd(lowest / 100)} low</span>}
    {regular != null && <span className="ml-auto">{usd(regular / 100)} usual</span>}
  </div>;
}

/** The game page draws the tag above this line. */
function DetailLine({ offer, amount, threshold }: { offer: Offer; amount: number; threshold?: number }) {
  const { low, usual } = offer;
  const { point, short, lowest, regular } = lineParts(offer);
  const target = threshold != null && Number.isFinite(threshold) ? Math.round(threshold * 100) : null;
  const alert = point && target != null && low != null && usual != null && target >= low && target <= usual ? target : null;
  const bell = alert != null && low != null && usual != null ? `${100 * (alert - low) / (usual - low)}%` : null;
  const { name, note } = lineWords(offer, amount, alert);
  // With no position, no rail and no endpoint there is nothing to picture here, so the
  // name is said as text instead.
  const blank = !point && !short && lowest == null && regular == null;
  return <>
    {blank ? <span className="sr-only">{name}</span> : <div role="img" aria-label={name} className="relative text-xs">
      <Rail offer={offer} bell={bell} detail />
      <Endpoints offer={offer} />
    </div>}
    {/* Only what nothing else on the page shows; the name above keeps every figure. */}
    {note && <p className="text-xs text-muted-foreground" aria-hidden>{note}</p>}
  </>;
}

/** A hollow dot for an old price. Without a label it is decoration for a name given elsewhere. */
function OldDot({ label, className = '' }: { label?: string; className?: string }) {
  return <svg {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
    width="16" height="16" className={`shrink-0 text-muted-foreground ${className}`}>
    <circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" strokeWidth="2" />
  </svg>;
}

const NO_TARGET = 'Free — no hourly target applies';
const oldFree = ({ stale, date }: Offer) => stale ? `Old price: $0.00${date ? ` from ${date}` : ', date unknown'}` : undefined;

/**
 * The lower four regions of a Wishlist card: price and store, play goal, price line, low and
 * usual. All four are drawn for every offer, and each holds its one-line height when empty.
 * The tag stays at the left whatever the price; only the pointer on the line moves.
 */
function CardOffer({ offer }: { offer: Offer }) {
  const { amount, paid, stale, store } = offer;
  // With no place on the line, the mark of an old price sits on the corner of the tag it speaks of:
  // alone in the row it reads as a control, and beside the tag it would push the store aside.
  const oldDot = stale && offer.position == null
    && <OldDot label={paid ? undefined : oldFree(offer)} className="absolute -right-1.5 -top-1.5 rounded-full bg-card" />;
  return <>
    <div className="flex min-h-11 items-start gap-2 px-3 pb-2 text-xs text-muted-foreground">
      {amount == null ? <p className="flex min-h-9 items-center text-xs text-muted-foreground">No price data</p> : <>
        {paid ? <span role="img" aria-label={lineWords(offer, amount).name} className="relative flex shrink-0"><PriceTag amount={amount} />{oldDot}</span>
          : oldDot ? <span className="relative flex shrink-0"><PriceTag amount={amount} />{oldDot}</span> : <PriceTag amount={amount} />}
        {store && <span className="flex min-h-9 min-w-0 items-center [overflow-wrap:anywhere]">{store}</span>}
      </>}
    </div>
    <div className="min-h-8 px-3 pb-2">
      {amount != null && !paid ? <p className="text-xs leading-6 text-muted-foreground">{NO_TARGET}</p> : <GoalClock offer={offer} />}
    </div>
    {/* The name on the tag says everything these two draw. */}
    <div aria-hidden className="min-h-[30px] px-3 pb-1">{paid && <Rail offer={offer} />}</div>
    <div aria-hidden className="min-h-7 px-3 pb-3 text-xs">{paid && <Endpoints offer={offer} />}</div>
  </>;
}

interface PurchaseOfferProps {
  offer: Offer;
  detail?: boolean;
  threshold?: number;
  /** Store shown beside a free tag on the game page; the card names its own. */
  store?: ReactNode;
}

export function PurchaseOffer({ offer, detail = false, threshold, store }: PurchaseOfferProps) {
  if (!detail) return <CardOffer offer={offer} />;
  if (offer.amount == null) return <p className="text-xs text-muted-foreground">No price data</p>;
  if (!offer.paid) return <div className="space-y-1 tabular-nums">
    <div className="flex items-center gap-2">
      <PriceTag amount={offer.amount} detail />
      {offer.stale && <OldDot label={oldFree(offer)} />}
      {store}
    </div>
    <p className="text-xs text-muted-foreground">{NO_TARGET}</p>
  </div>;
  return <div className="relative tabular-nums">
    <DetailLine offer={offer} amount={offer.amount} threshold={threshold} />
  </div>;
}
