'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { SCROLL_CONTAINER_ID } from '@/hooks/scrollRestorationTracking';
import type { EnrichedGame } from '@/types';

interface UseInfiniteScrollOptions {
  initialGames: EnrichedGame[];
  initialTotal: number;
  /** Called with the next page number; return the full URL to fetch */
  buildUrl: (page: number) => string;
}

interface UseInfiniteScrollResult {
  games: EnrichedGame[];
  total: number;
  isLoading: boolean;
  hasMore: boolean;
  /**
   * Attach to a sentinel div at the end of the list. Keep anything that comes
   * and goes with loading below it: a failed request that moves the sentinel
   * out of range and back would be requested again, over and over.
   */
  sentinelRef: React.RefCallback<HTMLDivElement>;
}

export function useInfiniteScroll({
  initialGames,
  initialTotal,
  buildUrl,
}: UseInfiniteScrollOptions): UseInfiniteScrollResult {
  const [games, setGames] = useState<EnrichedGame[]>(initialGames);
  const [total, setTotal] = useState(initialTotal);
  const [isLoading, setIsLoading] = useState(false);
  const pageRef = useRef(1);
  const isFetchingRef = useRef(false);
  const sentinelNodeRef = useRef<HTMLDivElement | null>(null);
  const observerRef = useRef<IntersectionObserver | null>(null);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const gamesLengthRef = useRef(initialGames.length);
  const totalRef = useRef(initialTotal);

  const hasMore = games.length < total;

  // Reset when initialGames changes (filter change causes server re-render).
  // Adjusting state during render (rather than in an effect) avoids rendering
  // the stale list for a frame before the reset lands.
  const [prevInitial, setPrevInitial] = useState({ games: initialGames, total: initialTotal });
  if (prevInitial.games !== initialGames || prevInitial.total !== initialTotal) {
    setPrevInitial({ games: initialGames, total: initialTotal });
    setGames(initialGames);
    setTotal(initialTotal);
  }

  // Keep the fetch guard's refs in sync with state. Fetches only start from
  // IntersectionObserver callbacks, which fire after commit, so the guard
  // always sees the committed values.
  useEffect(() => {
    gamesLengthRef.current = games.length;
    totalRef.current = total;
  }, [games.length, total]);

  // Paging restarts from the first page whenever the initial data changes.
  useEffect(() => {
    pageRef.current = 1;
  }, [initialGames, initialTotal]);

  // An observer reports only changes, so an end that is still in range after
  // the list changes would never be reported again. Observing afresh reports
  // the current position. A failed request leaves these values alone, so it
  // does not ask again.
  useEffect(() => {
    const node = sentinelNodeRef.current;
    if (!node || !observerRef.current) return;
    observerRef.current.unobserve(node);
    observerRef.current.observe(node);
  }, [games.length, initialGames, initialTotal]);

  const fetchNextPage = useCallback(async () => {
    if (isFetchingRef.current || gamesLengthRef.current >= totalRef.current) return;
    isFetchingRef.current = true;
    setIsLoading(true);
    const nextPage = pageRef.current + 1;
    try {
      const res = await fetch(buildUrl(nextPage));
      if (!res.ok) return;
      const json = await res.json();
      const newGames = json.data as EnrichedGame[];
      setGames((prev) => {
        const updated = [...prev, ...newGames];
        gamesLengthRef.current = updated.length;
        return updated;
      });
      setTotal((prevTotal) => {
        const newTotal = json.meta?.total ?? prevTotal;
        totalRef.current = newTotal;
        return newTotal;
      });
      pageRef.current = nextPage;
    } catch {
      // Non-critical: user can scroll up slightly to re-trigger
    } finally {
      setIsLoading(false);
      isFetchingRef.current = false;
    }
  }, [buildUrl]);

  const sentinelRef: React.RefCallback<HTMLDivElement> = useCallback(
    (node) => {
      observerRef.current?.disconnect();
      resizeObserverRef.current?.disconnect();
      sentinelNodeRef.current = node;
      if (!node) return;

      const observe = (options: IntersectionObserverInit) => {
        observerRef.current?.disconnect();
        observerRef.current = new IntersectionObserver((entries) => {
          // The last entry is the current position.
          if (entries[entries.length - 1].isIntersecting) {
            void fetchNextPage();
          }
        }, options);
        observerRef.current.observe(node);
      };

      // The list scrolls inside this element, not the window, and a margin
      // only reaches past the edge of the observer's root.
      const root = node.closest<HTMLElement>(`#${SCROLL_CONTAINER_ID}`);
      if (!root) {
        observe({ rootMargin: '200px' });
        return;
      }

      // One screen of head start. In pixels, because a percentage in
      // rootMargin is taken from the root's width.
      let height = root.clientHeight;
      const observeAhead = () => observe({ root, rootMargin: `0px 0px ${height}px 0px` });
      observeAhead();

      if (typeof ResizeObserver === 'undefined') return;
      resizeObserverRef.current = new ResizeObserver(() => {
        if (root.clientHeight === height) return;
        height = root.clientHeight;
        observeAhead();
      });
      resizeObserverRef.current.observe(root);
    },
    [fetchNextPage],
  );

  return { games, total, isLoading, hasMore, sentinelRef };
}
