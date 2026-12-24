'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
} from 'react';
import type { ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useApiMutation } from '@/hooks/useApiMutation';

/** Why a game has no price history to show. */
export type PriceHistoryState = 'fetching' | 'failed' | 'not-linked' | 'no-history';

/** Who shows the state: the chart reloads its own data, the no-price card needs a page refresh. */
export type PriceHistoryHost = 'chart' | 'no-price-card';

interface PriceHistoryContextValue {
  state: PriceHistoryState;
  /** Changes when the chart must read its prices again. */
  reloadKey: number;
  reloadChart: () => void;
  /** Asks for the full history once, on a button press. */
  retry: (host: PriceHistoryHost) => Promise<void>;
}

const PriceHistoryContext = createContext<PriceHistoryContextValue | null>(null);

export function usePriceHistory(): PriceHistoryContextValue {
  const value = useContext(PriceHistoryContext);
  if (!value) throw new Error('usePriceHistory needs a PriceHistoryProvider above it');
  return value;
}

interface EnsureHistoryReply {
  status?: unknown;
  inserted?: unknown;
  itadLinked?: unknown;
  missCount?: unknown;
}

interface AutomaticFetchResult {
  state: PriceHistoryState;
  /** True only when the fetch stored new prices, so there is something to reload. */
  added: boolean;
  /** The game has no link yet, because looking it up failed. Not set when no reply could be read. */
  lookupFailed?: boolean;
}

const FAILED: AutomaticFetchResult = { state: 'failed', added: false };

const FINISHED_STATUSES: readonly unknown[] = [
  'backfilled',
  'already-backfilled',
  'cooling-down',
  'gave-up',
  'no-itad-link',
];

/** Anything this does not recognise counts as a failed fetch. */
function readEnsureReply(reply: EnsureHistoryReply | undefined): AutomaticFetchResult {
  if (reply?.status === 'lookup-failed') return { ...FAILED, lookupFailed: true };
  if (reply?.status === 'in-progress') return { state: 'fetching', added: false };
  if (
    !reply ||
    !FINISHED_STATUSES.includes(reply.status) ||
    typeof reply.itadLinked !== 'boolean' ||
    typeof reply.missCount !== 'number' ||
    (reply.status === 'backfilled' && typeof reply.inserted !== 'number')
  ) {
    return FAILED;
  }

  const added =
    reply.status === 'backfilled' && typeof reply.inserted === 'number' && reply.inserted > 0;
  const lookupFailed = false;
  if (!reply.itadLinked) return { state: 'not-linked', added, lookupFailed };
  if (reply.missCount > 0) return { state: 'failed', added, lookupFailed };
  return { state: 'no-history', added, lookupFailed };
}

async function sendAutomaticFetch(gameId: number): Promise<AutomaticFetchResult> {
  try {
    const res = await fetch(`/api/games/${gameId}/prices/ensure-history`, { method: 'POST' });
    if (!res.ok) return FAILED;
    const body = (await res.json()) as { data?: EnsureHistoryReply };
    return readEnsureReply(body.data);
  } catch {
    return FAILED;
  }
}

interface PriceHistoryProviderProps {
  gameId: number;
  children: ReactNode;
}

/**
 * The one owner of the automatic price-history fetch on a game page. It asks the
 * server once per page open (the route decides whether a pull is due) and shares
 * the outcome with whichever child shows the price history. While the game could
 * not be looked up, a button press asks the same way again.
 *
 * Render it outside the branches for looked-up, priced and unpriced games: the
 * page refresh it asks for can swap those branches, and a provider inside one of
 * them would remount and fetch again.
 */
export function PriceHistoryProvider({ gameId, children }: PriceHistoryProviderProps) {
  const router = useRouter();
  const [fetchState, setFetchState] = useState<PriceHistoryState>('fetching');
  const [reloadKey, setReloadKey] = useState(0);
  // Pending until the refreshed page arrives, so a game whose prices were just
  // stored never reads as having none in between.
  const [isRefreshing, startRefresh] = useTransition();
  const sentRef = useRef(false);
  const mountedRef = useRef(false);
  const lookupFailedRef = useRef(false);

  const { mutate } = useApiMutation<{ since: 'all' }, { data?: { inserted?: unknown } }>(
    `/api/games/${gameId}/prices/history`,
  );

  const reloadChart = useCallback(() => setReloadKey((key) => key + 1), []);
  const refreshPage = useCallback(() => startRefresh(() => router.refresh()), [router]);

  const fetchAutomatically = useCallback(async () => {
    const { state, added, lookupFailed } = await sendAutomaticFetch(gameId);
    // The reader may have left; a refresh now would reload some other page.
    if (!mountedRef.current) return;
    if (lookupFailed !== undefined) lookupFailedRef.current = lookupFailed;
    setFetchState(state);
    if (added) {
      reloadChart();
      refreshPage();
    }
  }, [gameId, reloadChart, refreshPage]);

  useEffect(() => {
    mountedRef.current = true;
    if (!sentRef.current) {
      sentRef.current = true;
      void fetchAutomatically();
    }
    return () => {
      mountedRef.current = false;
    };
  }, [fetchAutomatically]);

  const retry = useCallback(
    async (host: PriceHistoryHost) => {
      setFetchState('fetching');
      // The manual route refuses a game without a link; only the automatic fetch looks one up.
      if (lookupFailedRef.current) return fetchAutomatically();
      const reply = await mutate({ since: 'all' });
      if (!mountedRef.current) return;
      const inserted = reply?.data?.inserted;
      setFetchState(typeof inserted === 'number' ? 'no-history' : 'failed');
      if (host === 'chart') reloadChart();
      else if (typeof inserted === 'number' && inserted > 0) refreshPage();
    },
    [mutate, fetchAutomatically, reloadChart, refreshPage],
  );

  const state = isRefreshing ? 'fetching' : fetchState;
  const value = useMemo(
    () => ({ state, reloadKey, reloadChart, retry }),
    [state, reloadKey, reloadChart, retry],
  );

  return <PriceHistoryContext.Provider value={value}>{children}</PriceHistoryContext.Provider>;
}
