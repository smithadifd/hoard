'use client';

import { useState } from 'react';
import { CheckCircle2, AlertTriangle, XCircle } from 'lucide-react';
import type { MissReason } from '@/lib/sync/price-check-reasons';
import { RefreshGameButton } from './RefreshGameButton';

const DAY_MS = 1000 * 60 * 60 * 24;
/** A row older than this many days is amber. */
const STALE_DAYS = 7;
/** The same for the price of a game the daily check follows. */
const FOLLOWED_PRICE_STALE_DAYS = 3;

/** How a "Checked daily" line ends. The reasons that pass by themselves are not named. */
const MISS_TEXT: Record<MissReason, string | null> = {
  noId: 'not found on IsThereAnyDeal',
  failedLookup: null,
  sharedId: 'another game has the same IsThereAnyDeal link',
  noAnswer: 'IsThereAnyDeal returned nothing for it',
  noPrice: 'IsThereAnyDeal has no current US dollar price',
  failedBatch: null,
  notSaved: null,
};

function daysSince(dateStr: string, now: number): number {
  return Math.floor((now - new Date(dateStr).getTime()) / DAY_MS);
}

function formatTimeAgo(dateStr: string, now: number): string {
  const days = daysSince(dateStr, now);
  if (days === 0) return 'Today';
  if (days === 1) return '1 day ago';
  if (days < 30) return `${days} days ago`;
  const months = Math.floor(days / 30);
  return months === 1 ? '1 month ago' : `${months} months ago`;
}

function DataStatusRow({
  label,
  dateStr,
  now,
  staleAfterDays = STALE_DAYS,
}: {
  label: string;
  dateStr?: string;
  now: number;
  staleAfterDays?: number;
}) {
  if (!dateStr) {
    return (
      <div className="flex items-center justify-between text-xs">
        <span className="text-muted-foreground">{label}</span>
        <span className="flex items-center gap-1 text-muted-foreground/60">
          <XCircle className="h-3 w-3" />
          No data
        </span>
      </div>
    );
  }

  const isStale = daysSince(dateStr, now) > staleAfterDays;

  return (
    <div className="flex items-center justify-between text-xs">
      <span className="text-muted-foreground">{label}</span>
      <span className={`flex items-center gap-1 ${isStale ? 'text-amber-500' : 'text-teal'}`}>
        {isStale ? <AlertTriangle className="h-3 w-3" /> : <CheckCircle2 className="h-3 w-3" />}
        {formatTimeAgo(dateStr, now)}
      </span>
    </div>
  );
}

/** The one line under the Prices row, or null when there is nothing to say. */
function priceCheckNote({
  followed,
  heldUnreleased,
  demoMode,
  days,
  missReason,
}: {
  followed: boolean;
  heldUnreleased: boolean;
  demoMode: boolean;
  days: number | undefined;
  missReason: MissReason | null;
}): string | null {
  // The demo runs no daily check.
  if (demoMode) return null;
  if (!followed) return 'Not on your wishlist or watchlist, so prices are not checked daily.';
  if (heldUnreleased) return null;
  const reason = missReason && MISS_TEXT[missReason];
  const end = reason ? `: ${reason}.` : '.';
  if (days === undefined) return `Checked daily, but no price found yet${end}`;
  if (days > FOLLOWED_PRICE_STALE_DAYS) return `Checked daily, but no new price for ${days} days${end}`;
  return null;
}

export function DataStatus({
  gameId,
  reviewLastUpdated,
  hltbLastUpdated,
  priceLastUpdated,
  followed,
  heldUnreleased,
  demoMode,
  missReason,
}: {
  /** When set, shows the "Refresh from Steam" button. */
  gameId?: number;
  reviewLastUpdated?: string;
  hltbLastUpdated?: string;
  priceLastUpdated?: string;
  /** On the wishlist or the watchlist, which is what the daily price check covers. */
  followed: boolean;
  /** Known to be unreleased, which the daily price check holds back. */
  heldUnreleased: boolean;
  demoMode: boolean;
  /** Why the last finished price check left the game without a price. */
  missReason: MissReason | null;
}) {
  const [now] = useState(() => Date.now());
  const note = priceCheckNote({
    followed,
    heldUnreleased,
    demoMode,
    days: priceLastUpdated ? daysSince(priceLastUpdated, now) : undefined,
    missReason,
  });

  return (
    <section className="rounded-xl bg-card p-4 space-y-2">
      <h2 className="text-sm font-semibold">Data Status</h2>
      <DataStatusRow label="Reviews" dateStr={reviewLastUpdated} now={now} />
      <DataStatusRow label="Duration (HLTB)" dateStr={hltbLastUpdated} now={now} />
      <DataStatusRow
        label="Prices"
        dateStr={priceLastUpdated}
        now={now}
        staleAfterDays={followed && !heldUnreleased && !demoMode ? FOLLOWED_PRICE_STALE_DAYS : STALE_DAYS}
      />
      {note && <p className="text-xs text-muted-foreground">{note}</p>}
      {gameId !== undefined && <RefreshGameButton gameId={gameId} />}
    </section>
  );
}
