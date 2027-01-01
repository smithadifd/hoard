// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SCROLL_CONTAINER_ID } from './scrollRestorationTracking';
import { useInfiniteScroll } from './useInfiniteScroll';
import type { EnrichedGame } from '@/types';

function game(id: number): EnrichedGame {
  return { id } as EnrichedGame;
}

const ids = (games: EnrichedGame[]) => games.map((g) => g.id);

type Callback = (entries: { isIntersecting: boolean }[]) => void;

let intersect: ((isIntersecting: boolean) => void) | null = null;
let deliver: Callback | null = null;
let observers: MockIntersectionObserver[] = [];
/** Whether the end of the list is within the observer's margin. */
let endInside = false;

// Like the real one, it reports the position once when observation starts and
// stays silent while the position does not change.
class MockIntersectionObserver {
  watching = false;
  constructor(
    private cb: Callback,
    readonly options?: IntersectionObserverInit,
  ) {
    observers.push(this);
    deliver = cb;
    intersect = (isIntersecting) => cb([{ isIntersecting }]);
  }
  observe() {
    this.watching = true;
    if (endInside) queueMicrotask(() => this.watching && this.cb([{ isIntersecting: true }]));
  }
  disconnect() {
    this.watching = false;
  }
  unobserve() {
    this.watching = false;
  }
}

const fetchMock = vi.fn();

function pageResponse(data: EnrichedGame[], total: number) {
  return { ok: true, json: async () => ({ data, meta: { total } }) };
}

const buildUrl = (page: number) => '/api/games?page=' + page;

beforeEach(() => {
  intersect = null;
  deliver = null;
  observers = [];
  endInside = false;
  document.body.innerHTML = '';
  fetchMock.mockReset();
  vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function setup(initialGames: EnrichedGame[], initialTotal: number) {
  const hook = renderHook(
    (props: { initialGames: EnrichedGame[]; initialTotal: number }) =>
      useInfiniteScroll({ ...props, buildUrl }),
    { initialProps: { initialGames, initialTotal } },
  );
  act(() => {
    hook.result.current.sentinelRef(document.createElement('div'));
  });
  return hook;
}

async function trigger() {
  await act(async () => {
    intersect?.(true);
  });
}

describe('useInfiniteScroll', () => {
  it('fetches the next page when the sentinel intersects and appends the games', async () => {
    fetchMock.mockResolvedValueOnce(pageResponse([game(3), game(4)], 4));
    const { result } = setup([game(1), game(2)], 4);
    expect(result.current.hasMore).toBe(true);

    await trigger();

    expect(fetchMock).toHaveBeenCalledWith('/api/games?page=2');
    expect(ids(result.current.games)).toEqual([1, 2, 3, 4]);
    expect(result.current.total).toBe(4);
    expect(result.current.hasMore).toBe(false);
  });

  it('does not fetch when everything is already loaded', async () => {
    setup([game(1), game(2)], 2);
    await trigger();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stops fetching once the loaded count reaches the total', async () => {
    fetchMock.mockResolvedValueOnce(pageResponse([game(3)], 3));
    setup([game(1), game(2)], 3);
    await trigger();
    await trigger();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('resets games and total when the initial props change', () => {
    const { result, rerender } = setup([game(1)], 5);
    rerender({ initialGames: [game(10), game(11)], initialTotal: 7 });
    expect(ids(result.current.games)).toEqual([10, 11]);
    expect(result.current.total).toBe(7);
    expect(result.current.hasMore).toBe(true);
  });

  it('restarts paging at page 2 after a reset', async () => {
    fetchMock.mockResolvedValue(pageResponse([game(99)], 10));
    const { rerender } = setup([game(1)], 10);
    await trigger(); // page 2
    await trigger(); // page 3
    expect(fetchMock).toHaveBeenLastCalledWith('/api/games?page=3');

    rerender({ initialGames: [game(20)], initialTotal: 10 });
    await trigger();
    expect(fetchMock).toHaveBeenLastCalledWith('/api/games?page=2');
  });

  it('applies the new total to the fetch guard after a reset', async () => {
    fetchMock.mockResolvedValue(pageResponse([game(99)], 10));
    const { rerender } = setup([game(1)], 10);
    await trigger(); // loads 2 of 10
    fetchMock.mockClear();

    // New filter result is fully loaded: the guard must use the new numbers.
    rerender({ initialGames: [game(20), game(21), game(22)], initialTotal: 3 });
    await trigger();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lets the guard allow fetching after the totals grow on reset', async () => {
    fetchMock.mockResolvedValue(pageResponse([game(99)], 9));
    const { rerender } = setup([game(1), game(2)], 2);
    await trigger();
    expect(fetchMock).not.toHaveBeenCalled();

    rerender({ initialGames: [game(1), game(2)], initialTotal: 9 });
    await trigger();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('goes by the latest position when several are reported at once', async () => {
    fetchMock.mockResolvedValue(pageResponse([game(2)], 5));
    setup([game(1)], 5);
    await act(async () => {
      deliver?.([{ isIntersecting: false }, { isIntersecting: true }]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not request a page again while it is in flight', async () => {
    fetchMock.mockReturnValue(new Promise(() => {}));
    setup([game(1)], 5);
    await trigger();
    await trigger();
    expect(fetchMock.mock.calls).toEqual([['/api/games?page=2']]);
  });
});

/** Let queued observer reports and the fetches they start run to completion. */
async function settle() {
  for (let i = 0; i < 10; i++) {
    await act(async () => {});
  }
}

describe('useInfiniteScroll with the end already in range', () => {
  it('requests page after page, each once, until everything is loaded', async () => {
    endInside = true;
    fetchMock.mockImplementation(async (url: string) =>
      pageResponse([game(Number(url.split('=')[1]))], 4),
    );
    const { result } = setup([game(1)], 4);
    await settle();

    expect(fetchMock.mock.calls).toEqual([
      ['/api/games?page=2'],
      ['/api/games?page=3'],
      ['/api/games?page=4'],
    ]);
    expect(ids(result.current.games)).toEqual([1, 2, 3, 4]);
  });

  it('requests again when a reset leaves the list the same length', async () => {
    fetchMock.mockReturnValue(new Promise(() => {}));
    const { rerender } = setup([game(1)], 5);
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();

    endInside = true;
    rerender({ initialGames: [game(20)], initialTotal: 5 });
    await settle();
    expect(fetchMock.mock.calls).toEqual([['/api/games?page=2']]);
  });

  type Settle = (resolve: (res: unknown) => void, reject: (err: Error) => void) => void;

  it.each<[string, Settle]>([
    ['an error status', (resolve) => resolve({ ok: false })],
    ['a network error', (_resolve, reject) => reject(new Error('offline'))],
  ])('does not retry by itself after %s', async (_name, fail) => {
    endInside = true;
    // The first request fails only after its loading state has rendered, as a
    // real one does. A later request stays pending, so a retry cannot hang.
    let failFirst = () => {};
    fetchMock.mockReturnValue(new Promise(() => {}));
    fetchMock.mockImplementationOnce(
      () => new Promise((resolve, reject) => (failFirst = () => fail(resolve, reject))),
    );
    const { result } = setup([game(1)], 5);
    await settle();
    expect(result.current.isLoading).toBe(true);

    await act(async () => failFirst());
    await settle();
    expect(result.current.isLoading).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not loop on a page that adds no games', async () => {
    endInside = true;
    fetchMock.mockReturnValue(new Promise(() => {}));
    for (let i = 0; i < 3; i++) fetchMock.mockResolvedValueOnce(pageResponse([], 5));
    setup([game(1)], 5);
    await settle();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('useInfiniteScroll observer options', () => {
  let resize: (() => void) | null = null;
  let resizeDisconnects = 0;

  beforeEach(() => {
    resize = null;
    resizeDisconnects = 0;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          resize = cb;
        }
        observe() {}
        disconnect() {
          resizeDisconnects++;
        }
      },
    );
  });

  function scroller(height: number) {
    const main = document.createElement('main');
    main.id = SCROLL_CONTAINER_ID;
    let clientHeight = height;
    Object.defineProperty(main, 'clientHeight', { get: () => clientHeight });
    const sentinel = main.appendChild(document.createElement('div'));
    document.body.appendChild(main);
    return {
      main,
      sentinel,
      setHeight: (next: number) => {
        clientHeight = next;
      },
    };
  }

  function attach(node: HTMLDivElement) {
    const games = [game(1)];
    const hook = renderHook(() =>
      useInfiniteScroll({ initialGames: games, initialTotal: 5, buildUrl }),
    );
    act(() => {
      hook.result.current.sentinelRef(node);
    });
    return hook;
  }

  const watching = () => observers.filter((o) => o.watching);

  it('observes within the element that scrolls', () => {
    const { main, sentinel } = scroller(700);
    attach(sentinel);
    expect(watching()).toHaveLength(1);
    expect(watching()[0].options?.root).toBe(main);
  });

  it('looks one height of that element past its bottom edge', () => {
    attach(scroller(700).sentinel);
    expect(watching()[0].options?.rootMargin).toBe('0px 0px 700px 0px');
  });

  it('follows a change of that height', () => {
    const { sentinel, setHeight } = scroller(700);
    attach(sentinel);

    act(() => resize?.());
    expect(observers).toHaveLength(1);

    setHeight(500);
    act(() => resize?.());
    expect(watching()).toHaveLength(1);
    expect(watching()[0].options?.rootMargin).toBe('0px 0px 500px 0px');
  });

  it('stops observing when the sentinel goes away', () => {
    const { result } = attach(scroller(700).sentinel);
    act(() => {
      result.current.sentinelRef(null);
    });
    expect(watching()).toHaveLength(0);
    expect(resizeDisconnects).toBe(1);
  });

  it('keeps the 200px margin and no root without a scrolling element', () => {
    const sentinel = document.body.appendChild(document.createElement('div'));
    attach(sentinel);
    expect(watching()[0].options).toEqual({ rootMargin: '200px' });
  });
});
