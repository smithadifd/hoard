'use client';

import { usePriceHistory } from './PriceHistoryProvider';
import type { PriceHistoryHost, PriceHistoryState } from './PriceHistoryProvider';

const EMPTY_HISTORY: Record<PriceHistoryState, { message: string; action?: string }> = {
  fetching: { message: 'Fetching price history from IsThereAnyDeal…' },
  failed: {
    message: 'Could not fetch price history from IsThereAnyDeal.',
    action: 'Try again',
  },
  'not-linked': {
    message: 'This game is not linked to IsThereAnyDeal, so there is no price history to show.',
  },
  'no-history': {
    message: 'IsThereAnyDeal has no price history for this game yet.',
    action: 'Check again',
  },
};

interface PriceHistoryEmptyProps {
  host: PriceHistoryHost;
  /** The host is still reading prices, so the reason is not settled yet. */
  reloading?: boolean;
}

/** The one message that says why there is no price history, with its button if it has one. */
export function PriceHistoryEmpty({ host, reloading = false }: PriceHistoryEmptyProps) {
  const { state, retry } = usePriceHistory();
  const { message, action } = EMPTY_HISTORY[reloading ? 'fetching' : state];

  return (
    <>
      <p className="text-sm text-muted-foreground">{message}</p>
      {action && (
        <button
          type="button"
          onClick={() => void retry(host)}
          className="rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
        >
          {action}
        </button>
      )}
    </>
  );
}

/**
 * Stands where the Pricing card would be for a library game with no price. Reads
 * no prices itself: a game with any stored price has a current price.
 */
export function NoPriceHistoryCard() {
  return (
    <section className="rounded-xl bg-card p-5">
      <h2 className="text-xs font-label font-semibold uppercase tracking-widest text-muted-foreground mb-3">
        Price History
      </h2>
      <div className="flex flex-wrap items-center gap-3">
        <PriceHistoryEmpty host="no-price-card" />
      </div>
    </section>
  );
}
