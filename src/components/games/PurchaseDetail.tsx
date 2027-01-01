import type { ReactNode, RefObject } from 'react';
import { Check, ExternalLink } from 'lucide-react';
import type { EnrichedGame } from '@/types';
import { ExternalAppLink } from '../layout/ExternalAppLink';
import { PriceTag, PurchaseOffer, SaleBadge } from '../prices/PurchaseOffer';
import { duration, usd, type Hours, type Offer } from '../prices/purchaseDisplay';
import { SteamMark } from './PurchaseMarks';

export interface PurchaseSlots {
  art: ReactNode;
  title: ReactNode;
  metadata: ReactNode;
  pricing: ReactNode;
  offer: Offer;
  history: ReactNode;
  hours: ReactNode;
  sources: ReactNode;
  support: ReactNode;
  links: ReactNode;
}

/** The one quiet line of the header. Early Access stays here because it changes what you are buying. */
export function PurchaseReviews({ game }: { game: EnrichedGame }) {
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
    {game.isEarlyAccess && <span className="text-sm font-semibold text-foreground">Early Access</span>}
    <SteamMark game={game} detail />
  </div>;
}

type Fact = [name: string, value: string];

/** Who made it and when: true of the game, but not needed to decide, so it closes the About card. */
export function purchaseFacts(game: EnrichedGame): Fact[] {
  const refreshed = game.isEarlyAccess && game.metadataLastUpdated
    ? new Date(game.metadataLastUpdated).toLocaleDateString('en-US', { timeZone: 'UTC' }) : null;
  return [['Developer', game.developer], ['Released', game.releaseDate], ['Early Access details refreshed', refreshed]]
    .filter((fact): fact is Fact => Boolean(fact[1]));
}

export function PurchaseFacts({ facts }: { facts: Fact[] }) {
  if (!facts.length) return null;
  return <dl className="flex [p+&]:mt-4 flex-wrap gap-x-8 gap-y-2 text-sm">
    {facts.map(([name, value]) => <div key={name}>
      <dt className="text-xs text-muted-foreground">{name}</dt><dd>{value}</dd>
    </div>)}
  </dl>;
}

/** A name with the mark of an outside link held to its last word, so a long name never leaves it alone on a line. */
function MarkedName({ name }: { name: string }) {
  const end = name.lastIndexOf(' ') + 1;
  return <span>{name.slice(0, end)}<span className="inline-flex items-center gap-1.5">{name.slice(end)}<ExternalLink aria-hidden size={14} className="shrink-0" /></span></span>;
}

export function Pricing({ offer }: { offer: Offer }) {
  if (offer.amount == null) return <p className="text-lg text-muted-foreground">No price data</p>;
  return <section className="flex flex-wrap items-baseline gap-x-3 gap-y-2">
    <h2 className="sr-only">Price</h2>
    <PriceTag amount={offer.amount} detail />
    {offer.store && (offer.url
      ? <ExternalAppLink href={offer.url} target="_blank" rel="noopener noreferrer"
          className="inline-flex min-h-11 items-center font-medium text-primary hover:underline">
          <MarkedName name={offer.store} />
        </ExternalAppLink>
      : <span className="font-medium">{offer.store}</span>)}
    {offer.dateLabel && <p className="text-sm text-muted-foreground">{offer.dateLabel}</p>}
  </section>;
}

export function PurchaseMath({ game, hours, offer }: { game: EnrichedGame; hours: Hours; offer: Offer }) {
  const { goal } = hours;
  const sample = game.steamPlaytimeSampleSize;
  return <div className="space-y-1 text-sm">
    {offer.conflict && <p>Low from IsThereAnyDeal; sale history from Hoard.</p>}
    {hours.hltb && <p>{game.hltbManual ? 'Story: entered by you.' : 'Story: cached HowLongToBeat estimate.'}</p>}
    {hours.steam_reviews && <p>Median time played by {sample != null ? `${sample.toLocaleString('en-US')} ` : ''}Steam reviewers, not time to finish.</p>}
    {(['hltb', 'steam_reviews'] as const).map(source => {
      const row = hours[source];
      if (row?.cost == null || !offer.amount) return null;
      const rounded = Number(row.cost.toFixed(2)) !== row.cost;
      return <p key={source}>{usd(offer.amount)} ÷ {duration(row.hours)} {rounded ? '≈' : '='} {usd(row.cost, true)}/h</p>;
    })}
    {goal && offer.amount != null && <p>{usd(offer.amount)} ÷ {goal.rate} = {duration(goal.hours)} of your play. This isn’t a length estimate.</p>}
    {offer.ratio != null && offer.ratio > 1 && <p>{offer.estimateLabel}</p>}
    {game.explicitInterest == null && offer.paid && <p>Interest uses the default, not your rating.</p>}
  </div>;
}

interface AlertProps {
  watched: boolean;
  threshold?: number;
  input: RefObject<HTMLInputElement | null>;
  saving: boolean;
  saved: boolean;
  save: () => void;
  edit: () => void;
  watch: ReactNode;
  automatic: ReactNode;
  switches: ReactNode;
}

export function PurchaseAlerts({ watched, threshold, input, saving, saved, save, edit, watch, automatic, switches }: AlertProps) {
  return <section className="space-y-3">
    <h2 className="font-headline font-bold">Price alert</h2>
    {watched ? <div className="flex items-center gap-2">
      <span className="text-muted-foreground">$</span>
      <input ref={input} aria-label="Price alert" type="number" step="0.01" min="0" placeholder="No price target"
        defaultValue={threshold?.toFixed(2) ?? ''} onChange={edit} disabled={saving}
        className="min-h-11 min-w-0 flex-1 rounded-md border border-border bg-background px-3 text-sm focus-visible:ring-2 ring-ring" />
      <button type="button" disabled={saving} onClick={save}
        className="min-h-11 rounded-md bg-accent px-4 text-sm font-semibold hover:bg-primary hover:text-primary-foreground focus-visible:ring-2 ring-ring">Save</button>
      {saved && <Check role="img" aria-label="Saved" className="text-price-low" />}
    </div> : watch}
    {automatic}
    {watched && <details><summary className="cursor-pointer py-2 text-sm text-muted-foreground hover:text-foreground">Alert settings</summary>
      <div className="space-y-2 pt-1">{switches}{watch}</div></details>}
  </section>;
}

interface DetailProps extends PurchaseSlots {
  interest: ReactNode;
  alerts: ReactNode;
  sidebar: ReactNode;
  threshold?: number;
  /** One column. Only the browser knows: until it has said so, CSS alone puts things in place. */
  stacked: boolean;
}

/**
 * The header is the art, the title, the price and one line of reviews. Everything the owner sets
 * sits beside the price history on a wide screen and straight after it in one column.
 *
 * The aside comes second in the document, so keyboard and screen reader meet those settings where
 * they are seen. In one column its tail is seen last, so there the tail also closes the document;
 * `order-last` already shows it there before the browser has said that there is one column.
 */
export function PurchaseDetail({ art, title, metadata, pricing, offer, interest, alerts, threshold, history, hours, sources, support, sidebar, links, stacked }: DetailProps) {
  const tail = <div className="order-last space-y-4">{sidebar}{links}</div>;
  return <div className="space-y-8 tabular-nums [overflow-wrap:anywhere]">
    <header className="space-y-5 lg:space-y-7">
      {art}
      <div className="space-y-2">
        <h1 className="text-balance font-headline text-3xl font-extrabold leading-tight tracking-tight lg:text-[2.5rem] lg:leading-[1.1]">{title}</h1>
        <div className="flex flex-col gap-2 lg:flex-row lg:flex-wrap lg:items-baseline lg:gap-x-8">{pricing}{metadata}</div>
      </div>
    </header>
    {/* The second row takes up what a tall aside adds, so no hole opens under the price history. */}
    <div className="flex flex-col gap-5 lg:grid lg:grid-cols-3 lg:grid-rows-[auto_1fr] lg:items-start lg:gap-x-6">
      <div className="min-w-0 lg:col-span-2">
        {offer.amount == null ? history : <section className="space-y-3 rounded-xl bg-card p-4">
          <h2 className="font-headline font-bold">Price History</h2>
          <SaleBadge offer={offer} detail />
          <PurchaseOffer offer={offer} detail threshold={threshold} />
          {history}
        </section>}
      </div>
      <aside className="contents lg:row-span-2 lg:block lg:min-w-0 lg:space-y-4">
        <div className="divide-y divide-border rounded-xl bg-card px-4">
          <div className="py-3">{interest}</div>
          <div className="py-4">{alerts}</div>
        </div>
        {!stacked && tail}
      </aside>
      <div className="min-w-0 space-y-5 lg:col-span-2">
        {hours}
        <details className="rounded-xl bg-card px-4">
          <summary className="min-h-11 cursor-pointer py-3 font-semibold">Sources and math</summary>
          <div className="space-y-4 pb-4">{sources}</div>
        </details>
        {support}
      </div>
      {stacked && tail}
    </div>
  </div>;
}
