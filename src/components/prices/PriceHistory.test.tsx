// @vitest-environment jsdom
import { StrictMode } from 'react';
import type { PropsWithChildren } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
// A new router object on every render: the provider must not depend on its identity.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: PropsWithChildren) => <>{children}</>,
  AreaChart: ({ data }: { data: Array<{ snapshotDate: string }> }) => (
    <div data-testid="chart">{data.map((row) => row.snapshotDate).join(' ')}</div>
  ),
  Area: () => null,
  XAxis: () => null,
  YAxis: () => null,
  Tooltip: () => null,
  ReferenceLine: () => null,
  CartesianGrid: () => null,
}));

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
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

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
