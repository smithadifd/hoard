import type { ReactNode, RefObject } from 'react';
import { Check } from 'lucide-react';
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

export function PurchaseMetadata({ game }: { game: EnrichedGame }) {
  return <>
    <p className="text-sm text-muted-foreground">{[game.developer, game.releaseDate, game.isEarlyAccess && 'Early Access'].filter(Boolean).join(' · ')}</p>
    {game.isEarlyAccess && game.metadataLastUpdated && <p className="text-xs text-muted-foreground">
      In Early Access — last refreshed {new Date(game.metadataLastUpdated).toLocaleDateString('en-US', { timeZone: 'UTC' })}
    </p>}
    <SteamMark game={game} detail />
  </>;
}

export function Pricing({ offer }: { offer: Offer }) {
  if (offer.amount == null) return <PurchaseOffer offer={offer} detail />;
  const store = offer.store && (offer.url
    ? <ExternalAppLink href={offer.url} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">{offer.store}</ExternalAppLink>
    : <span>{offer.store}</span>);
  return <section className={`flex flex-wrap gap-3 ${offer.paid ? 'items-center' : 'items-baseline'}`}>
    <h2 className="font-headline font-bold">Pricing</h2>
    {offer.paid ? <><PriceTag amount={offer.amount} detail />{store}</>
      : <PurchaseOffer offer={offer} detail store={store} />}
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
  return <section className="space-y-2 rounded-xl bg-card p-3">
    <h2 className="text-sm font-semibold">Price alert</h2>
    {watched ? <>
      <div className="flex items-center gap-2">
        $<input ref={input} aria-label="Price alert" type="number" step="0.01" min="0" placeholder="No price target"
          defaultValue={threshold?.toFixed(2) ?? ''} onChange={edit} disabled={saving}
          className="min-w-0 flex-1 rounded bg-background px-2 py-2 text-sm focus-visible:ring-2 ring-ring" />
        <button type="button" disabled={saving} onClick={save} className="min-h-11 rounded bg-primary px-3 font-semibold text-primary-foreground">Save</button>
        {saved && <Check role="img" aria-label="Saved" className="text-price-low" />}
      </div>
      <details><summary className="cursor-pointer py-3 text-sm">Alert settings</summary>{watch}{switches}</details>
    </> : watch}
    {automatic}
  </section>;
}

interface DetailProps extends PurchaseSlots {
  interest: ReactNode;
  alerts: ReactNode;
  sidebar: ReactNode;
  threshold?: number;
}

export function PurchaseDetail({ art, title, metadata, pricing, offer, interest, alerts, threshold, history, hours, sources, support, sidebar, links }: DetailProps) {
  return <div className="grid grid-cols-1 gap-6 lg:grid-cols-3 tabular-nums [overflow-wrap:anywhere]">
    <div className="min-w-0 space-y-5 lg:col-span-2">
      <div className="grid gap-4 lg:grid-cols-[2fr_3fr]">
        <div className="relative aspect-[460/215] overflow-hidden rounded-xl">{art}</div>
        <div className="min-w-0 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h1 className="font-headline text-3xl font-extrabold">{title}</h1>{interest}
          </div>
          {metadata}{pricing}{alerts}
        </div>
      </div>
      {offer.amount == null ? history : <section className="space-y-3 rounded-xl bg-card p-4">
        <h2 className="font-headline font-bold">Price History</h2>
        <SaleBadge offer={offer} detail />
        {offer.paid && <PurchaseOffer offer={offer} detail threshold={threshold} />}
        {history}
      </section>}
      {hours}
      <details className="rounded-xl bg-card px-4">
        <summary className="min-h-11 cursor-pointer py-3 font-semibold">Sources and math</summary>
        <div className="space-y-4 pb-4">{sources}</div>
      </details>
      {support}
    </div>
    <aside className="min-w-0 space-y-4">{sidebar}{links}</aside>
  </div>;
}
