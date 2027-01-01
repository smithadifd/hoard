// @vitest-environment jsdom
import { StrictMode } from 'react';
import type { PropsWithChildren, ReactElement } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
// A new router object on every render: the provider must not depend on its identity.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
// Stands in for the drawing: the days, the values of each line ("-" where it has none), the
// tooltip of every point and the height of the low line.
vi.mock('recharts', async () => {
  const { cloneElement, createContext, useContext } = await import('react');
  type Point = { snapshotDate: string };
  interface AreaProps {
    dataKey: (point: Point) => number | null;
    name: string;
    stroke: string;
    strokeOpacity?: number;
    dot?: object | false;
  }
  const Points = createContext<Point[]>([]);
  return {
    ResponsiveContainer: ({ children }: PropsWithChildren) => <>{children}</>,
    AreaChart: ({ data, children }: PropsWithChildren<{ data: Point[] }>) => (
      <Points.Provider value={data}>
        <div data-testid="chart">{data.map((row) => row.snapshotDate).join(' ')}</div>
        {children}
      </Points.Provider>
    ),
    Area: ({ dataKey, name, stroke, strokeOpacity = 1, dot = false }: AreaProps) => (
      <div data-testid={`line: ${name}`} data-stroke={stroke} data-opacity={strokeOpacity} data-dot={Boolean(dot)}>
        {useContext(Points).map((point) => dataKey(point) ?? '-').join(' ')}
      </div>
    ),
    Tooltip: ({ content }: { content: ReactElement<Record<string, unknown>> }) => useContext(Points).map((point, i) => (
      <div key={i} data-testid="tooltip">
        {cloneElement(content, { active: true, label: point.snapshotDate, payload: [{ payload: point }] })}
      </div>
    )),
    ReferenceLine: ({ y, ifOverflow }: { y: number; ifOverflow?: string }) =>
      <div data-testid="low line" data-overflow={ifOverflow}>{y}</div>,
    XAxis: () => null,
    YAxis: () => null,
    CartesianGrid: () => null,
  };
});

import { NoPriceHistoryCard } from './PriceHistoryEmpty';
import { PriceHistoryChart } from './PriceHistoryChart';
import { PriceHistoryProvider } from './PriceHistoryProvider';

const FETCHING = 'Fetching price history from IsThereAnyDeal…';
const COULD_NOT_FETCH = 'Could not fetch price history from IsThereAnyDeal.';
const NOT_LINKED = 'This game is not linked to IsThereAnyDeal, so there is no price history to show.';
const NO_HISTORY = 'IsThereAnyDeal has no price history for this game yet.';
const EMPTY_MESSAGES = [FETCHING, COULD_NOT_FETCH, NOT_LINKED, NO_HISTORY];
const ONE_DAY = 'Hoard has prices from only one day for this game.';
const READ_FAILED = 'Failed to load price history';
const NOT_LATEST = 'Could not load the latest prices.';

const ENSURE = '/api/games/1/prices/ensure-history';
const MANUAL = '/api/games/1/prices/history';
const READ = '/api/games/1/prices?limit=5000';
const OTHER_GAME_READ = '/api/games/2/prices?limit=5000';

type Reply = () => Response | Promise<Response>;

let ensure: Reply;
let manual: Reply;
/** One reply per chart read; the last one repeats. */
let reads: Reply[];
let otherGameRead: Reply;
const fetchMock = vi.fn();

function row(snapshotDate: string) {
  return {
    snapshotDate,
    priceCurrent: 5,
    priceRegular: 10,
    historicalLowPrice: null,
    store: 'Steam',
    discountPercent: 50,
  };
}
/** The prices route answers newest first. */
const prices = (...newestFirst: string[]): Reply => () => Response.json({ data: newestFirst.map(row) });
const ensured = (data: Record<string, unknown>): Reply => () => Response.json({ data });
const failure = (status: number): Reply => () => Response.json({ error: 'no' }, { status });
/** A usable body under an error status, so only the status can give it away. */
const failureWith = (data: unknown): Reply => () => Response.json({ data }, { status: 500 });
const never: Reply = () => new Promise<Response>(() => {});

const BACKFILLED = { status: 'backfilled', inserted: 2, events: 2, itadLinked: true, missCount: 0 };
const NOTHING_DUE = { status: 'already-backfilled', itadLinked: true, missCount: 0 };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const sent = (url: string) => fetchMock.mock.calls.filter(([called]) => called === url);
const counts = () => ({
  ensure: sent(ENSURE).length,
  reads: sent(READ).length,
  refreshes: refresh.mock.calls.length,
});
const buttons = () => screen.queryAllByRole('button').map((button) => button.textContent);
const emptyMessages = () => EMPTY_MESSAGES.filter((message) => screen.queryByText(message));

/** Long enough for every settled reply to be read and rendered, and for a stray request to show. */
async function settle() {
  await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
}
async function press(name: string) {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
  await settle();
}

const chartPage = () => (
  <PriceHistoryProvider gameId={1}>
    <PriceHistoryChart gameId={1} />
  </PriceHistoryProvider>
);
const noPricePage = () => (
  <PriceHistoryProvider gameId={1}>
    <NoPriceHistoryCard />
  </PriceHistoryProvider>
);

beforeEach(() => {
  // The chart picks its default range from today, and the prices here are from December 2026.
  // Only Date is faked: settle() needs real timers.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T12:00:00') });
  vi.clearAllMocks();
  refresh.mockReturnValue(undefined);
  ensure = ensured(NOTHING_DUE);
  manual = failure(500);
  reads = [prices()];
  otherGameRead = prices();
  fetchMock.mockImplementation(async (url: string) => {
    if (url === ENSURE) return ensure();
    if (url === MANUAL) return manual();
    if (url === READ) return (reads.length > 1 ? reads.shift()! : reads[0])();
    if (url === OTHER_GAME_READ) return otherGameRead();
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('prices stored by the automatic fetch', () => {
  it('appear in a chart that had already read none', async () => {
    const reply = deferred<Response>();
    ensure = () => reply.promise;
    reads = [prices(), prices('2026-12-02', '2026-12-01')];
    render(chartPage());
    await settle();
    expect(emptyMessages()).toEqual([FETCHING]);

    reply.resolve(Response.json({ data: BACKFILLED }));
    await settle();
    expect(screen.getByTestId('chart').textContent).toBe('2026-12-01 2026-12-02');
  });

  it('cost one automatic fetch, two chart reads and one refresh, and a re-render adds none', async () => {
    reads = [prices(), prices('2026-12-02', '2026-12-01')];
    ensure = ensured(BACKFILLED);
    const view = render(chartPage());
    await settle();
    expect(counts()).toEqual({ ensure: 1, reads: 2, refreshes: 1 });

    view.rerender(chartPage());
    view.rerender(chartPage());
    await settle();
    expect(counts()).toEqual({ ensure: 1, reads: 2, refreshes: 1 });
  });

  it('never read as "no price history" while the chart is reading them', async () => {
    const second = deferred<Response>();
    ensure = ensured(BACKFILLED);
    reads = [prices(), () => second.promise];
    render(chartPage());
    await settle();
    expect(sent(READ)).toHaveLength(2);
    expect(emptyMessages()).toEqual([FETCHING]);
    second.resolve(Response.json({ data: [] }));
    await settle();
    expect(emptyMessages()).toEqual([NO_HISTORY]);
  });

  it('never read as "no price history" in the no-price card while the page is refreshing', async () => {
    const refreshed = deferred<void>();
    refresh.mockReturnValue(refreshed.promise);
    ensure = ensured(BACKFILLED);
    render(noPricePage());
    await settle();
    expect(counts()).toEqual({ ensure: 1, reads: 0, refreshes: 1 });
    expect(emptyMessages()).toEqual([FETCHING]);
    await act(async () => { refreshed.resolve(); });
    await settle();
    expect(emptyMessages()).toEqual([NO_HISTORY]);
  });

  it('send one fetch and still show the outcome when effects run twice', async () => {
    render(<StrictMode>{noPricePage()}</StrictMode>);
    await settle();
    expect(sent(ENSURE)).toHaveLength(1);
    expect(emptyMessages()).toEqual([NO_HISTORY]);
  });

  it('do not refresh another page after the reader has left', async () => {
    const reply = deferred<Response>();
    ensure = () => reply.promise;
    const view = render(chartPage());
    await settle();
    view.unmount();
    reply.resolve(Response.json({ data: BACKFILLED }));
    await settle();
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe('no refresh and no second chart read', () => {
  it.each([
    ['backfilled with nothing added', ensured({ ...BACKFILLED, inserted: 0 })],
    ['already-backfilled', ensured(NOTHING_DUE)],
    // `inserted` only counts on a "backfilled" reply.
    ['cooling-down', ensured({ status: 'cooling-down', inserted: 3, itadLinked: true, missCount: 1 })],
    ['gave-up', ensured({ status: 'gave-up', inserted: 3, itadLinked: true, missCount: 3 })],
    ['no-itad-link', ensured({ status: 'no-itad-link', inserted: 3, itadLinked: false, missCount: 1 })],
    ['lookup-failed', ensured({ status: 'lookup-failed', inserted: 3, itadLinked: false, missCount: 0 })],
    ['in-progress', ensured({ status: 'in-progress', inserted: 3, itadLinked: true, missCount: 0 })],
    ['an unknown status', ensured({ ...BACKFILLED, status: 'surprise' })],
    ['an HTTP error', failureWith(BACKFILLED)],
  ])('%s', async (_name, reply) => {
    ensure = reply;
    render(chartPage());
    await settle();
    expect(counts()).toEqual({ ensure: 1, reads: 1, refreshes: 0 });
  });
});

describe.each([
  ['chart', chartPage],
  ['no-price card', noPricePage],
])('the empty message in the %s', (_host, page) => {
  it.each<[string, Reply, string, string[]]>([
    ['the fetch is still running', never, FETCHING, []],
    ['another fetch is in progress', ensured({ status: 'in-progress', itadLinked: false, missCount: 2 }), FETCHING, []],
    ['the server answers with an error', failureWith(NOTHING_DUE), COULD_NOT_FETCH, ['Try again']],
    ['the network fails', () => Promise.reject(new TypeError('offline')), COULD_NOT_FETCH, ['Try again']],
    ['the reply is not JSON', () => new Response('<html>'), COULD_NOT_FETCH, ['Try again']],
    ['the status is unknown', ensured({ ...NOTHING_DUE, status: 'surprise' }), COULD_NOT_FETCH, ['Try again']],
    ['the reply leaves out the link', ensured({ ...NOTHING_DUE, itadLinked: undefined }), COULD_NOT_FETCH, ['Try again']],
    ['the reply leaves out the miss count', ensured({ ...NOTHING_DUE, missCount: undefined }), COULD_NOT_FETCH, ['Try again']],
    ['the reply leaves out what was added', ensured({ ...BACKFILLED, inserted: undefined }), COULD_NOT_FETCH, ['Try again']],
    ['the game is not linked, even with misses', ensured({ status: 'no-itad-link', itadLinked: false, missCount: 2 }), NOT_LINKED, []],
    ['the game could not be looked up', ensured({ status: 'lookup-failed', itadLinked: false, missCount: 0 }), COULD_NOT_FETCH, ['Try again']],
    ['earlier fetches missed', ensured({ status: 'gave-up', itadLinked: true, missCount: 3 }), COULD_NOT_FETCH, ['Try again']],
    ['there is no history', ensured(NOTHING_DUE), NO_HISTORY, ['Check again']],
  ])('%s', async (_case, reply, message, shownButtons) => {
    ensure = reply;
    render(page());
    await settle();
    expect(emptyMessages()).toEqual([message]);
    expect(buttons()).toEqual(shownButtons);
    expect(screen.queryByText(ONE_DAY)).toBeNull();
  });
});

describe('the buttons', () => {
  const nothingAdded: Reply = () => Response.json({ data: { gameId: 1, events: 0, inserted: 0, skipped: 0, unusable: 0 } });
  const twoAdded: Reply = () => Response.json({ data: { gameId: 1, events: 2, inserted: 2, skipped: 0, unusable: 0 } });

  it.each<[string, Reply, Reply, string, string]>([
    ['Try again', failure(500), nothingAdded, NO_HISTORY, 'Check again'],
    ['Try again', failure(500), failure(500), COULD_NOT_FETCH, 'Try again'],
    ['Check again', ensured(NOTHING_DUE), nothingAdded, NO_HISTORY, 'Check again'],
    ['Check again', ensured(NOTHING_DUE), failure(400), COULD_NOT_FETCH, 'Try again'],
  ])('%s sends one request for everything and reloads the chart (%#)', async (name, first, answer, message, nextButton) => {
    ensure = first;
    manual = answer;
    render(chartPage());
    await settle();
    await press(name);
    expect(sent(MANUAL)).toHaveLength(1);
    expect(sent(MANUAL)[0][1]).toMatchObject({ method: 'POST', body: JSON.stringify({ since: 'all' }) });
    expect(counts()).toEqual({ ensure: 1, reads: 2, refreshes: 0 });
    expect(emptyMessages()).toEqual([message]);
    expect(buttons()).toEqual([nextButton]);
  });

  it('offers no second press while the first is running', async () => {
    manual = never;
    render(chartPage());
    await settle();
    await press('Check again');
    expect(emptyMessages()).toEqual([FETCHING]);
    expect(buttons()).toEqual([]);
  });

  it('shows the prices a press added in the chart', async () => {
    manual = twoAdded;
    reads = [prices(), prices('2026-12-02', '2026-12-01')];
    render(chartPage());
    await settle();
    await press('Check again');
    expect(screen.getByTestId('chart').textContent).toBe('2026-12-01 2026-12-02');
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each<[string, Reply, number, string]>([
    ['refreshes the page once when prices were added', twoAdded, 1, NO_HISTORY],
    ['does not refresh when nothing was added', nothingAdded, 0, NO_HISTORY],
    ['does not refresh when the request failed', failure(500), 0, COULD_NOT_FETCH],
  ])('in the no-price card %s', async (_case, answer, refreshes, message) => {
    manual = answer;
    render(noPricePage());
    await settle();
    await press('Check again');
    expect(sent(MANUAL)).toHaveLength(1);
    expect(counts()).toEqual({ ensure: 1, reads: 0, refreshes });
    expect(emptyMessages()).toEqual([message]);
  });
});

describe('"Try again" after the game could not be looked up', () => {
  const lookupFailed = ensured({ status: 'lookup-failed', itadLinked: false, missCount: 0 });

  async function openThenPress(page: () => ReactElement, second: Reply) {
    ensure = lookupFailed;
    render(page());
    await settle();
    ensure = second;
    await press('Try again');
  }

  it.each([['chart', chartPage], ['no-price card', noPricePage]])(
    'repeats the automatic fetch, which can look the game up, in the %s',
    async (_host, page) => {
      await openThenPress(page, ensured(BACKFILLED));
      expect(sent(ENSURE)).toHaveLength(2);
      expect(sent(MANUAL)).toHaveLength(0);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(emptyMessages()).toEqual([NO_HISTORY]);
    },
  );

  it('shows the prices it added in the chart', async () => {
    reads = [prices(), prices('2026-12-02', '2026-12-01')];
    await openThenPress(chartPage, ensured(BACKFILLED));
    expect(screen.getByTestId('chart').textContent).toBe('2026-12-01 2026-12-02');
  });

  it('says that the game is not linked once IsThereAnyDeal says so', async () => {
    await openThenPress(noPricePage, ensured({ status: 'no-itad-link', itadLinked: false, missCount: 1 }));
    expect(emptyMessages()).toEqual([NOT_LINKED]);
    expect(buttons()).toEqual([]);
  });

  it.each<[string, Reply]>([
    ['the lookup failed again', lookupFailed],
    ['the network failed', () => Promise.reject(new TypeError('offline'))],
  ])('repeats it once more when %s', async (_case, second) => {
    await openThenPress(noPricePage, second);
    expect(emptyMessages()).toEqual([COULD_NOT_FETCH]);
    await press('Try again');
    expect(sent(ENSURE)).toHaveLength(3);
    expect(sent(MANUAL)).toHaveLength(0);
  });

  it('asks for the history itself again once the game is linked', async () => {
    await openThenPress(noPricePage, ensured({ status: 'gave-up', itadLinked: true, missCount: 3 }));
    await press('Try again');
    expect(sent(ENSURE)).toHaveLength(2);
    expect(sent(MANUAL)).toHaveLength(1);
  });
});

it('says so when there is exactly one day of prices, without claiming that tracking just started', async () => {
  reads = [prices('2026-12-01')];
  render(chartPage());
  await settle();
  expect(screen.getByText(ONE_DAY)).toBeTruthy();
  expect(screen.queryByText(/just started/i)).toBeNull();
  expect(buttons()).toEqual(['Backfill from ITAD']);
  expect(emptyMessages()).toEqual([]);
});

describe('what the backfill button says after a press', () => {
  const pulled = (inserted: number, skipped: number, unusable: number): Reply => () =>
    Response.json({
      data: { gameId: 1, events: inserted + skipped + unusable, inserted, skipped, unusable },
    });
  const oneDay = prices('2026-12-01');
  const twoDays = prices('2026-12-02', '2026-12-01');
  const SAME_DAY = /from the same day/;
  const NOTHING_AT_ALL = 'IsThereAnyDeal returned no price history for this game.';
  const NOTHING_IN_PERIOD = 'IsThereAnyDeal returned no price history for the chosen period.';
  const chooseDepth = (value: string) =>
    fireEvent.change(screen.getByLabelText('Backfill depth'), { target: { value } });

  describe.each<[string, Reply, string]>([
    ['one day of prices', oneDay, 'Backfill from ITAD'],
    ['a drawn chart', twoDays, 'Refresh from ITAD'],
  ])('under %s', (_view, read, button) => {
    it.each<[string, Reply, string]>([
      ['nothing was returned', pulled(0, 0, 0), NOTHING_AT_ALL],
      ['nothing could be used', pulled(0, 0, 12), 'IsThereAnyDeal returned 12 price changes, but none that Hoard can use.'],
      ['the one price could not be used', pulled(0, 0, 1), 'IsThereAnyDeal returned 1 price change, but Hoard cannot use it.'],
      ['every store and day already had a price', pulled(0, 3, 0), 'Nothing new: for the 3 usable price changes from IsThereAnyDeal, Hoard already has a price from the same store and day.'],
      ['the one store and day already had a price', pulled(0, 1, 0), 'Nothing new: for the 1 usable price change from IsThereAnyDeal, Hoard already has a price from the same store and day.'],
      ['some store days already had a price and the rest was unusable', pulled(0, 3, 2), 'Nothing new: for the 3 usable price changes from IsThereAnyDeal, Hoard already has a price from the same store and day.'],
    ])('%s', async (_case, answer, message) => {
      manual = answer;
      reads = [read];
      render(chartPage());
      await settle();
      await press(button);
      expect(sent(READ)).toHaveLength(2);
      expect(screen.getByText(message)).toBeTruthy();
      expect(buttons()).toContain(button);
    });

    it('nothing was returned for a limited period, whatever is chosen afterwards', async () => {
      manual = pulled(0, 0, 0);
      reads = [read];
      render(chartPage());
      await settle();
      chooseDepth('1y');
      await press(button);
      expect(sent(MANUAL)[0][1].body).not.toBe(JSON.stringify({ since: 'all' }));
      expect(screen.getByText(NOTHING_IN_PERIOD)).toBeTruthy();

      chooseDepth('all');
      expect(screen.getByText(NOTHING_IN_PERIOD)).toBeTruthy();
      expect(screen.queryByText(NOTHING_AT_ALL)).toBeNull();
    });
  });

  it.each<[string, Reply, string]>([
    ['prices', pulled(2, 1, 0), 'Added 2 prices, all from the same day. The chart needs prices from two days.'],
    ['one price', pulled(1, 0, 0), 'Added 1 price from the same day. The chart needs prices from two days.'],
  ])('%s added, but the chart still has one day', async (_case, answer, message) => {
    manual = answer;
    reads = [oneDay];
    render(chartPage());
    await settle();
    await press('Backfill from ITAD');
    expect(sent(READ)).toHaveLength(2);
    expect(screen.getByText(message)).toBeTruthy();
    expect(screen.getByText(ONE_DAY)).toBeTruthy();
  });

  it.each<[string, Reply, string]>([
    ['prices', pulled(2, 1, 1), 'Added 2 price points (4 events scanned).'],
    ['one price', pulled(1, 0, 0), 'Added 1 price point (1 events scanned).'],
  ])('%s added under a drawn chart', async (_case, answer, message) => {
    manual = answer;
    reads = [twoDays];
    render(chartPage());
    await settle();
    await press('Refresh from ITAD');
    expect(sent(READ)).toHaveLength(2);
    expect(screen.getByText(message)).toBeTruthy();
    expect(screen.queryByText(SAME_DAY)).toBeNull();
  });

  it('says nothing about the stored days while the reload after the press runs', async () => {
    const reload = deferred<Response>();
    manual = pulled(2, 0, 0);
    reads = [oneDay, () => reload.promise];
    render(chartPage());
    await settle();
    await press('Backfill from ITAD');
    expect(sent(READ)).toHaveLength(2);
    expect(screen.getByText('Added 2 price points (2 events scanned).')).toBeTruthy();
    expect(screen.queryByText(SAME_DAY)).toBeNull();

    reload.resolve(Response.json({ data: [row('2026-12-01')] }));
    await settle();
    expect(screen.getByText(SAME_DAY)).toBeTruthy();
    expect(screen.queryByText(/events scanned/)).toBeNull();
  });

  it('says nothing about the stored days when the reload after the press failed', async () => {
    manual = pulled(2, 0, 0);
    reads = [oneDay, failure(500)];
    render(chartPage());
    await settle();
    await press('Backfill from ITAD');
    expect(sent(READ)).toHaveLength(2);
    expect(screen.getByText(NOT_LATEST)).toBeTruthy();
    expect(screen.getByText('Added 2 price points (2 events scanned).')).toBeTruthy();
    expect(screen.queryByText(SAME_DAY)).toBeNull();
  });

  it('drops the message of the first press while a second press runs', async () => {
    const second = deferred<Response>();
    manual = pulled(0, 0, 0);
    reads = [oneDay];
    render(chartPage());
    await settle();
    await press('Backfill from ITAD');
    expect(screen.getByText(NOTHING_AT_ALL)).toBeTruthy();

    manual = () => second.promise;
    await press('Backfill from ITAD');
    expect(sent(MANUAL)).toHaveLength(2);
    expect(buttons()).toEqual(['Backfilling…']);
    expect(screen.queryByText(NOTHING_AT_ALL)).toBeNull();

    second.resolve(await pulled(0, 0, 12)());
    await settle();
    expect(screen.getByText('IsThereAnyDeal returned 12 price changes, but none that Hoard can use.')).toBeTruthy();
    expect(screen.queryByText(NOTHING_AT_ALL)).toBeNull();
  });
});

describe('a failed chart read', () => {
  it.each<[string, Reply]>([
    ['an error status', failureWith([])],
    ['a network failure', () => Promise.reject(new TypeError('offline'))],
  ])('%s says so instead of naming an empty history', async (_case, reply) => {
    reads = [reply];
    render(chartPage());
    await settle();
    expect(screen.getByText(READ_FAILED)).toBeTruthy();
    expect(screen.queryByText(NOT_LATEST)).toBeNull();
    expect(emptyMessages()).toEqual([]);
    expect(screen.queryByText(ONE_DAY)).toBeNull();
  });

  it('gives way to the chart when the reload succeeds', async () => {
    const reply = deferred<Response>();
    ensure = () => reply.promise;
    reads = [failure(500), prices('2026-12-02', '2026-12-01')];
    render(chartPage());
    await settle();
    expect(screen.getByText(READ_FAILED)).toBeTruthy();
    reply.resolve(Response.json({ data: BACKFILLED }));
    await settle();
    expect(screen.queryByText(READ_FAILED)).toBeNull();
    expect(screen.getByTestId('chart')).toBeTruthy();
  });
});

describe('a failed reload', () => {
  const twoDays = prices('2026-12-02', '2026-12-01');
  const nothingNew: Reply = () => Response.json({ data: { gameId: 1, events: 2, inserted: 0, skipped: 2, unusable: 0 } });

  it.each<[string, Reply]>([
    ['an error status', failureWith([])],
    ['a network failure', () => Promise.reject(new TypeError('offline'))],
  ])('after %s keeps the chart, says it is not the latest, and asks for nothing more', async (_case, reply) => {
    ensure = ensured(BACKFILLED);
    reads = [twoDays, reply];
    render(chartPage());
    await settle();
    expect(screen.getByTestId('chart').textContent).toBe('2026-12-01 2026-12-02');
    expect(screen.getByText(NOT_LATEST)).toBeTruthy();
    expect(screen.queryByText(READ_FAILED)).toBeNull();
    expect(counts()).toEqual({ ensure: 1, reads: 2, refreshes: 1 });
    expect(sent(MANUAL)).toHaveLength(0);
  });

  it('keeps the one-day view for one day of prices', async () => {
    ensure = ensured(BACKFILLED);
    reads = [prices('2026-12-01'), failure(500)];
    render(chartPage());
    await settle();
    expect(sent(READ)).toHaveLength(2);
    expect(screen.getByText(ONE_DAY)).toBeTruthy();
    expect(buttons()).toEqual(['Backfill from ITAD']);
    expect(screen.getByText(NOT_LATEST)).toBeTruthy();
    expect(screen.queryByText(READ_FAILED)).toBeNull();
  });

  it('keeps the rows through a second failure, and drops the line after the next good read', async () => {
    ensure = ensured(BACKFILLED);
    manual = nothingNew;
    reads = [twoDays, failure(500), failure(500), prices('2026-12-03', '2026-12-02', '2026-12-01')];
    render(chartPage());
    await settle();
    await press('Refresh from ITAD');
    expect(sent(READ)).toHaveLength(3);
    expect(screen.getByTestId('chart').textContent).toBe('2026-12-01 2026-12-02');
    expect(screen.getByText(NOT_LATEST)).toBeTruthy();

    await press('Refresh from ITAD');
    expect(sent(READ)).toHaveLength(4);
    expect(screen.getByTestId('chart').textContent).toBe('2026-12-01 2026-12-02 2026-12-03');
    expect(screen.queryByText(NOT_LATEST)).toBeNull();
  });

  it('says the history failed to load when the last good read had no prices', async () => {
    ensure = ensured(BACKFILLED);
    reads = [prices(), failure(500)];
    render(chartPage());
    await settle();
    expect(sent(READ)).toHaveLength(2);
    expect(screen.getByText(READ_FAILED)).toBeTruthy();
    expect(screen.queryByText(NOT_LATEST)).toBeNull();
    expect(emptyMessages()).toEqual([]);
  });

  it("never shows one game's prices for another, while its read runs or after it fails", async () => {
    const page = (gameId: number) => (
      <PriceHistoryProvider gameId={gameId}>
        <PriceHistoryChart gameId={gameId} />
      </PriceHistoryProvider>
    );
    const reply = deferred<Response>();
    reads = [twoDays];
    otherGameRead = () => reply.promise;
    const view = render(page(1));
    await settle();
    expect(screen.getByTestId('chart')).toBeTruthy();

    view.rerender(page(2));
    await settle();
    expect(sent(OTHER_GAME_READ)).toHaveLength(1);
    expect(screen.queryByTestId('chart')).toBeNull();

    reply.resolve(Response.json({ error: 'no' }, { status: 500 }));
    await settle();
    expect(screen.queryByTestId('chart')).toBeNull();
    expect(screen.getByText(READ_FAILED)).toBeTruthy();
    expect(screen.queryByText(NOT_LATEST)).toBeNull();
  });
});

describe('prices of an earlier IsThereAnyDeal entry', () => {
  type Values = { priceRegular?: number; historicalLowPrice?: number; store?: string; isEarlierLink?: boolean };
  const now = (snapshotDate: string, priceCurrent: number, over: Values = {}) =>
    ({ ...row(snapshotDate), priceCurrent, priceRegular: 20, isEarlierLink: false, ...over });
  const before = (snapshotDate: string, priceCurrent: number, over: Values = {}) =>
    now(snapshotDate, priceCurrent, { priceRegular: 60, store: 'Old store', isEarlierLink: true, ...over });

  const lines = () => Object.fromEntries(
    ['Price', 'Regular', 'Earlier entry, price', 'Earlier entry, regular']
      .map((name) => [name, screen.getByTestId(`line: ${name}`).textContent]),
  );
  const tooltips = () => screen.getAllByTestId('tooltip').map((tooltip) => tooltip.textContent);
  const sentences = () => screen.queryAllByText(/earlier IsThereAnyDeal entry and may be/).map((line) => line.textContent);
  const MARK = 'From an earlier IsThereAnyDeal entry';
  const LOW_LABEL = /All-Time Low/;

  /** Draws all of `oldestFirst`; the default range would depend on today's date. */
  async function draw(...oldestFirst: Array<ReturnType<typeof now>>) {
    reads = [() => Response.json({ data: [...oldestFirst].reverse() })];
    render(chartPage());
    await settle();
    await press('All');
  }

  it('have muted lines of their own and a mark in the tooltip', async () => {
    await draw(before('2026-11-01', 4), before('2026-11-05', 6), now('2026-12-10', 12), now('2026-12-11', 10));

    expect(lines()).toEqual({
      'Price': '- - 12 10',
      'Regular': '- - 20 20',
      'Earlier entry, price': '4 6 - -',
      'Earlier entry, regular': '60 60 - -',
    });
    for (const [current, muted] of [['Price', 'Earlier entry, price'], ['Regular', 'Earlier entry, regular']]) {
      expect(Number(screen.getByTestId(`line: ${current}`).dataset.opacity)).toBe(1);
      expect(Number(screen.getByTestId(`line: ${muted}`).dataset.opacity)).toBeLessThanOrEqual(0.5);
    }
    const stroke = (name: string) => screen.getByTestId(`line: ${name}`).dataset.stroke;
    expect(stroke('Earlier entry, price')).not.toBe(stroke('Price'));

    expect(tooltips().map((text) => text?.includes(MARK))).toEqual([true, true, false, false]);
    expect(screen.getAllByText(/^Price: /).map(p => p.className)).toEqual([
      'text-chart-muted', 'text-chart-muted', 'text-chart-price', 'text-chart-price',
    ]);
  });

  it('get one sentence with the first day that counts, whatever range is shown, and a chart without them gets none', async () => {
    const current = [now('2026-12-10', 12), now('2026-12-11', 10), now('2026-12-12', 11)];
    await draw(before('2025-11-01', 4), before('2026-01-05', 6), ...current);
    const sentence = 'Prices before Dec 10, 2026 come from an earlier IsThereAnyDeal entry and may be for another '
      + 'edition. Hoard does not use them for lows, scores or alerts.';
    expect(sentences()).toEqual([sentence]);
    expect(screen.getByText('Historical data from Dec 2026')).toBeTruthy();

    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-20T12:00:00') });
    try {
      await press('30d');
    } finally {
      vi.useRealTimers();
    }
    expect(screen.getByTestId('chart').textContent).toBe('2026-12-10 2026-12-11 2026-12-12');
    expect(sentences()).toEqual([sentence]);

    cleanup();
    await draw(...current);
    expect(screen.getByTestId('chart').textContent).toBe('2026-12-10 2026-12-11 2026-12-12');
    expect(sentences()).toEqual([]);
    expect(tooltips().some((text) => text?.includes(MARK))).toBe(false);
  });

  it.each([20.01, 0, null])('uses the purchase reference %s instead of the cheapest store’s low', async (low) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-12T12:00:00Z') });
    try {
      reads = [() => Response.json({ data: [
        now('2026-12-11', 22, { historicalLowPrice: 19.99 }), now('2026-12-10', 24),
      ] })];
      render(<PriceHistoryProvider gameId={1}><PriceHistoryChart gameId={1} purchaseLow={low} /></PriceHistoryProvider>);
      await settle();
      await press('30d');
      expect(screen.getByTestId('chart')).toBeTruthy();
      expect(screen.queryByText(LOW_LABEL)).toBeNull();
      if (low == null) {
        expect(screen.queryByText(/Best recorded price/)).toBeNull();
        expect(screen.queryByTestId('low line')).toBeNull();
      } else {
        expect(screen.getByText(`Best recorded price · $${low.toFixed(2)}`)).toBeTruthy();
        expect(screen.getByTestId('low line').textContent).toBe(String(low));
        expect(screen.getByTestId('low line').dataset.overflow).toBe('extendDomain');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['below the chart and quiet on the purchase page', 20, true],
    ['above the chart and prominent everywhere else', undefined, false],
  ])('put the refresh %s', async (_where, purchaseLow, below) => {
    reads = [() => Response.json({ data: [now('2026-12-08', 22), now('2026-12-07', 24)] })];
    render(<PriceHistoryProvider gameId={1}><PriceHistoryChart gameId={1} purchaseLow={purchaseLow} /></PriceHistoryProvider>);
    await settle();
    const chart = screen.getByTestId('chart');
    const refreshButton = screen.getByRole('button', { name: 'Refresh from ITAD' });
    for (const node of [refreshButton, screen.getByText('Historical data from Dec 2026')]) {
      expect(Boolean(chart.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(below);
    }
    expect(refreshButton.className.split(' ').includes('bg-primary')).toBe(!below);
  });

  it('give no all-time low, neither as a number nor as a line', async () => {
    await draw(before('2026-11-01', 2, { historicalLowPrice: 2 }), now('2026-12-10', 12), now('2026-12-11', 10));
    expect(screen.queryByText(LOW_LABEL)).toBeNull();
    expect(screen.queryByTestId('low line')).toBeNull();
  });

  it('leave the all-time low of the current entry as it is', async () => {
    await draw(
      before('2026-11-01', 2, { historicalLowPrice: 2 }),
      now('2026-12-10', 12, { historicalLowPrice: 8 }),
      now('2026-12-11', 10),
    );
    expect(screen.getByText(LOW_LABEL).textContent).toBe('All-Time Low ($8.00)');
    expect(screen.getByTestId('low line').textContent).toBe('8');
  });

  it.each([
    ['week', '2025-06-02', '2025-06-02 2026-12-07 2026-12-07 2026-12-21'],
    ['month', '2022-06-15', '2022-06-01 2026-12-01 2026-12-01 2027-01-01'],
  ])('never share a %s with current prices', async (_name, first, days) => {
    await draw(
      before(first, 30),
      before('2026-12-08', 4),
      now('2026-12-10', 12, { priceRegular: 24 }),
      now('2026-12-11', 10),
      now(days.endsWith('2026-12-21') ? '2026-12-22' : '2027-01-05', 15),
    );

    expect(screen.getByTestId('chart').textContent).toBe(days);
    expect(lines()).toEqual({
      'Price': '- - 10 15',
      'Regular': '- - 22 20',
      'Earlier entry, price': '30 4 - -',
      'Earlier entry, regular': '60 60 - -',
    });
    expect(tooltips().map((text) => [text?.includes(MARK), /Store: (Old store|Steam)/.exec(text ?? '')?.[1]]))
      .toEqual([[true, 'Old store'], [true, 'Old store'], [false, 'Steam'], [false, 'Steam']]);
    expect(sentences()).toEqual([expect.stringContaining('Prices before Dec 10, 2026 come')]);
  });

  it.each([
    ['the first current price', [before('2026-11-01', 4), before('2026-11-05', 6), now('2026-12-10', 12)], 'true', 'false'],
    ['the only earlier price', [before('2026-11-05', 6), now('2026-12-10', 12), now('2026-12-11', 10)], 'false', 'true'],
  ])('%s is drawn as a dot, because one point makes no line', async (_name, rows, current, earlier) => {
    await draw(...rows);
    expect(screen.getByTestId('line: Price').dataset.dot).toBe(current);
    expect(screen.getByTestId('line: Regular').dataset.dot).toBe(current);
    expect(screen.getByTestId('line: Earlier entry, price').dataset.dot).toBe(earlier);
    expect(screen.getByTestId('line: Earlier entry, regular').dataset.dot).toBe(earlier);
  });
});
