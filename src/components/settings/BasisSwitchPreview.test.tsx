// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BasisFigures, BasisPreview, BasisPreviewRow } from '@/lib/scoring/basisPreview';
import { BasisSwitchPreview } from './BasisSwitchPreview';

vi.mock('next/link', () => ({
  // Pass every prop on, so a tabIndex set on a link reaches the element.
  default: ({ children, href, ...rest }: { children?: ReactNode; href: string; className?: string; tabIndex?: number }) =>
    createElement('a', { href, ...rest }, children),
}));

const STALE = 'Some of these games changed since you opened this page. This request switched nothing.';
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const story: BasisFigures = {
  source: 'hltb', hours: 5, storyOrigin: 'cached', sampleSize: null, dollarsPerHour: 6, score: 68,
};
const median: BasisFigures = {
  source: 'steam_reviews', hours: 50, storyOrigin: null, sampleSize: 120, dollarsPerHour: 0.6, score: 86,
};

function row(gameId: number, overrides: Partial<BasisPreviewRow> = {}): BasisPreviewRow {
  return {
    gameId,
    title: `Game ${String(gameId).padStart(3, '0')}`,
    isOwned: false,
    isWishlisted: true,
    isWatchlisted: false,
    current: story,
    automatic: median,
    medianStatus: 'usable',
    changesNow: true,
    priceCurrent: 30,
    priceIsStale: false,
    priceAgeHours: 0,
    rankBefore: 14,
    rankAfter: 6,
    token: `token-${gameId}`,
    ...overrides,
  };
}

function rows(count: number): BasisPreviewRow[] {
  return Array.from({ length: count }, (_, i) => row(i + 1));
}

function preview(list: BasisPreviewRow[]): BasisPreview {
  return { rows: list, rankedCount: 212 };
}

function open(list: BasisPreviewRow[] | null) {
  return render(<BasisSwitchPreview initialPreview={list && preview(list)} />);
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const freshPreview = (list: BasisPreviewRow[]) => json({ data: preview(list) });
const applied = (...ids: number[]) => json({ data: { applied: ids, alreadyApplied: [] } });

const checkbox = (gameId: number) =>
  screen.getByRole('checkbox', { name: `Switch Game ${String(gameId).padStart(3, '0')} to Automatic` }) as HTMLInputElement;
const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
const click = (name: string | RegExp) => fireEvent.click(button(name));
const settle = (action: () => void) => act(async () => { action(); });

/** Every native control, in document order. */
const nativeControls = () => [...document.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea')];

/** "kind name", for example "button Cancel". */
function describeControl(el: HTMLElement): string {
  const kind = el instanceof HTMLInputElement ? el.type : el.localName;
  const name = el.getAttribute('aria-label') ?? el.closest('label')?.textContent ?? el.textContent ?? '';
  return `${kind} ${name.trim()}`;
}

/**
 * Every native control that Tab reaches. One that is disabled, or that sets a
 * tabindex other than 0, is left out.
 */
function tabStops(): string[] {
  return nativeControls().filter((el) => el.tabIndex === 0 && !el.matches(':disabled')).map(describeControl);
}

/** Controls outside the action bar that could stop underneath it when focused. */
function underBar(): string[] {
  const bar = screen.getByTestId('basis-action-bar');
  return nativeControls()
    .filter((el) => !bar.contains(el) && !el.classList.contains('scroll-mb-56'))
    .map(describeControl);
}

/** Bodies of every POST sent so far. */
function posts(): Array<{ entries: Array<{ gameId: number; token: string }> }> {
  return fetchMock.mock.calls
    .filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')
    .map(([, init]) => JSON.parse((init as RequestInit).body as string));
}

/** Select these games, review them and press "Switch". */
async function selectAndSwitch(...ids: number[]) {
  for (const id of ids) fireEvent.click(checkbox(id));
  click(/^Review /);
  await settle(() => click(/^Switch /));
}

describe('choosing games', () => {
  it('U1: nothing starts selected', () => {
    open(rows(3));
    expect(screen.getAllByRole('checkbox').map((box) => (box as HTMLInputElement).checked)).toEqual([false, false, false]);
    expect(button(/^Review /).disabled).toBe(true);
  });

  it('U2: says that an old default and an old choice look the same', () => {
    open(rows(1));
    expect(screen.getByText(/old default, or because you picked it\. Hoard did not record which at the time, so both look the same here\./)).toBeTruthy();
  });

  it('U3: Cancel sends nothing, keeps the selection and returns focus', () => {
    open(rows(3));
    fireEvent.click(checkbox(1));
    fireEvent.click(checkbox(2));
    click('Review 2 games');
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Review 2 games' }));
    click('Cancel');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: 'Review 2 games' })).toBeNull();
    expect([checkbox(1).checked, checkbox(2).checked, checkbox(3).checked]).toEqual([true, true, false]);
    expect(document.activeElement).toBe(button('Review 2 games'));
  });

  it('U12: Show more keeps the selection', () => {
    open(rows(120));
    expect(screen.getAllByTestId('basis-row')).toHaveLength(50);
    fireEvent.click(checkbox(1));
    click('Show 50 more');
    expect(screen.getAllByTestId('basis-row')).toHaveLength(100);
    expect(checkbox(1).checked).toBe(true);
  });

  it('U13: a selection stops at 500 and goes in one request', async () => {
    open(rows(600));
    click('Select all 600 matching');
    expect(screen.getByText(/^500 selected/).textContent).toContain('Up to 500 games at a time');
    fetchMock.mockResolvedValueOnce(applied(1)).mockResolvedValueOnce(freshPreview([]));
    click('Review 500 games');
    await settle(() => click('Switch 500 games'));
    expect(posts()).toHaveLength(1);
    expect(posts()[0].entries).toHaveLength(500);
  });

  it('U14: a search hides a selected game without dropping it', async () => {
    open(rows(3));
    fireEvent.click(checkbox(1));
    fireEvent.click(checkbox(2));
    fireEvent.change(screen.getByLabelText('Search titles'), { target: { value: 'game 001' } });
    expect(screen.getByText('2 selected, 1 hidden')).toBeTruthy();
    fetchMock.mockResolvedValueOnce(applied(1, 2)).mockResolvedValueOnce(freshPreview([row(3)]));
    click('Review 2 games');
    await settle(() => click('Switch 2 games'));
    expect(posts()[0].entries.map((entry) => entry.gameId)).toEqual([1, 2]);
  });

  it('U17: every list and confirm control is a native, named tab stop, in document order', () => {
    // One row past the first page, so "Show 50 more" is there too.
    open(rows(51));
    fireEvent.click(checkbox(1));
    const list = [
      'search Search titles',
      'button Changes now (51)',
      'button No change yet (0)',
      'button All (51)',
      'button Select all 51 matching',
      ...rows(50).flatMap(({ title }) => [`checkbox Switch ${title} to Automatic`, `a ${title}`]),
      'button Show 50 more',
    ];
    const actionBar = ['button Clear', 'button Review 1 game'];
    expect(tabStops()).toEqual([...list, ...actionBar]);
    click('Review 1 game');
    expect(tabStops()).toEqual([...list, 'button Switch 1 game', 'button Cancel', ...actionBar]);
    expect(screen.getByRole('link', { name: 'Game 001' }).getAttribute('href')).toBe('/games/1');
  });

  it('U18: the small-screen classes fix the action bar above the tab bar and pad the list', () => {
    open(rows(50));
    const bar = screen.getByTestId('basis-action-bar').classList;
    expect(bar.contains('fixed')).toBe(true);
    // 4rem is the height of the mobile tab bar.
    expect(bar.contains('bottom-[calc(4rem+env(safe-area-inset-bottom))]')).toBe(true);
    expect(screen.getByTestId('basis-list').classList.contains('pb-36')).toBe(true);
  });

  // jsdom has no layout, so the rest of this group checks the classes that a browser needs.
  it('a long unbroken title can wrap inside its link, in the list and in the result', async () => {
    const title = 'Extraordinarily'.repeat(6);
    open([row(1, { title }), row(2)]);
    expect(screen.getByRole('link', { name: title }).className).toContain('[overflow-wrap:anywhere]');
    fetchMock.mockResolvedValueOnce(applied(1)).mockResolvedValueOnce(freshPreview([row(2)]));
    fireEvent.click(screen.getByRole('checkbox', { name: `Switch ${title} to Automatic` }));
    click('Review 1 game');
    await settle(() => click('Switch 1 game'));
    expect(screen.getByRole('link', { name: title }).className).toContain('[overflow-wrap:anywhere]');
  });

  it('focus scrolls clear of the action bar', () => {
    open(rows(120));
    fireEvent.click(checkbox(1));
    click('Review 1 game');
    expect(screen.getByRole('heading', { name: 'Review 1 game' }).className).toContain('scroll-mb-96');
    // U17 lists what this state holds: search, filters, "Select all", rows, "Show 50 more", Switch and Cancel.
    expect(button('Cancel')).toBeTruthy();
    expect(underBar()).toEqual([]);
    fireEvent.change(screen.getByLabelText('Search titles'), { target: { value: 'no such game' } });
    expect(button('Show all')).toBeTruthy();
    expect(underBar()).toEqual([]);
    cleanup();

    open([row(1, { automatic: story, changesNow: false })]);
    expect(button('Show "No change yet"')).toBeTruthy();
    expect(underBar()).toEqual([]);
  });

  it('focus on either "Try again" scrolls clear of the action bar', async () => {
    open(rows(1));
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    await selectAndSwitch(1);
    expect(button('Try again')).toBeTruthy();
    expect(underBar()).toEqual([]);
    // A stale retry whose refresh fails swaps it for the load error's own button.
    fetchMock
      .mockResolvedValueOnce(json({ data: { rejected: [1] }, error: STALE }, 409))
      .mockRejectedValueOnce(new TypeError('offline'));
    await settle(() => click('Try again'));
    expect(screen.getByText('Could not load the preview.')).toBeTruthy();
    expect(button('Try again')).toBeTruthy();
    expect(underBar()).toEqual([]);
  });

  it('focus on a switched game link scrolls clear of the action bar, in a box tall enough for it', async () => {
    open(rows(3));
    fetchMock.mockResolvedValueOnce(applied(1, 2)).mockResolvedValueOnce(freshPreview([row(3)]));
    await selectAndSwitch(1, 2);
    const list = screen.getByRole('link', { name: 'Game 001' }).closest('ul')!;
    expect([...list.querySelectorAll('a')].map((link) => link.textContent)).toEqual(['Game 001', 'Game 002']);
    expect(underBar()).toEqual([]);
    // The link's margin (224px) plus a title of six lines (120px) must fit in the box.
    expect(list.classList.contains('max-h-[22rem]')).toBe(true);
  });

  it('focus on the load error box scrolls clear of the action bar', async () => {
    open(rows(2));
    fetchMock.mockResolvedValueOnce(applied(1)).mockRejectedValueOnce(new TypeError('offline'));
    await selectAndSwitch(1);
    const box = screen.getByRole('alert');
    expect(box.textContent).toContain('Could not load the preview.');
    expect(document.activeElement).toBe(box);
    expect(box.className).toContain('scroll-mb-56');
  });

  it('focus on the changed-titles box scrolls clear of the action bar and keeps its beginning in view', async () => {
    open(rows(2));
    fetchMock
      .mockResolvedValueOnce(json({ data: { rejected: [1] }, error: STALE }, 409))
      .mockResolvedValueOnce(freshPreview(rows(2)));
    await selectAndSwitch(1);
    const box = screen.getByRole('alert');
    expect(box.textContent).toContain(STALE);
    expect(document.activeElement).toBe(box);
    expect(box.className).toContain('scroll-mb-56');
    expect(box.className).toContain('scroll-mt-8');
  });

  it('focus on the box of switched games keeps its beginning in view', async () => {
    open(rows(2));
    fetchMock.mockResolvedValueOnce(applied(1)).mockResolvedValueOnce(freshPreview([row(2)]));
    await selectAndSwitch(1);
    const box = document.activeElement as HTMLElement;
    expect(box.textContent).toContain('Switched 1 game to Automatic.');
    expect(box.className).toContain('scroll-mb-56');
    expect(box.className).toContain('scroll-mt-40');
  });
});

describe('focus after a button that can disappear', () => {
  const same = (gameId: number) => row(gameId, { automatic: story, changesNow: false });
  const searchFor = (value: string) => fireEvent.change(screen.getByLabelText('Search titles'), { target: { value } });
  const focused = () => describeControl(document.activeElement as HTMLElement);

  /**
   * Press a focused button, from the keyboard unless `detail` counts pointer clicks.
   * Returns the options of every focus call the press caused.
   */
  function press(name: string | RegExp, detail = 0): unknown[] {
    const target = button(name);
    target.focus();
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    fireEvent.click(target, { detail });
    const options = focus.mock.calls.map(([option]) => option);
    focus.mockRestore();
    return options;
  }

  it('Clear goes to the first row, also with the review panel open', () => {
    open(rows(3));
    fireEvent.click(checkbox(2));
    press('Clear');
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();
    expect(document.activeElement).toBe(checkbox(1));

    fireEvent.click(checkbox(2));
    click('Review 1 game');
    press('Clear');
    expect(screen.queryByRole('heading', { name: /^Review / })).toBeNull();
    expect(document.activeElement).toBe(checkbox(1));
  });

  it('Clear goes to the button in the empty box when no row is shown', () => {
    open([same(1)]);
    click(/^All /);
    fireEvent.click(checkbox(1));
    click(/^Changes now /);
    press('Clear');
    expect(document.activeElement).toBe(button('Show "No change yet"'));

    click(/^All /);
    fireEvent.click(checkbox(1));
    searchFor('no such game');
    press('Clear');
    expect(document.activeElement).toBe(button('Show all'));
  });

  it('Clear with a pointer goes to the list area, never to a checkbox', () => {
    open(rows(3));
    const list = screen.getByTestId('basis-list');
    fireEvent.click(checkbox(2));
    expect(press('Clear', 1)).toEqual([{ preventScroll: true }]);
    expect(document.activeElement).toBe(list);
    expect(document.activeElement?.matches('input')).toBe(false);
    // Focusable from code only, and without an outline.
    expect(list.tabIndex).toBe(-1);
    expect(list.classList.contains('focus:outline-none')).toBe(true);

    // The same with the button of the empty box in place of the rows.
    fireEvent.click(checkbox(2));
    searchFor('no such game');
    expect(press('Clear', 1)).toEqual([{ preventScroll: true }]);
    expect(button('Show all')).toBeTruthy();
    expect(document.activeElement).toBe(list);
  });

  it('Show 50 more goes to the first new row, whether or not the button stays', () => {
    open(rows(120));
    press('Show 50 more');
    expect(button('Show 50 more')).toBeTruthy();
    expect(focused()).toBe('checkbox Switch Game 051 to Automatic');
    press('Show 50 more');
    expect(screen.queryByRole('button', { name: 'Show 50 more' })).toBeNull();
    expect(focused()).toBe('checkbox Switch Game 101 to Automatic');
  });

  it('Show all goes to the first row now shown', () => {
    open([same(1), row(2)]);
    searchFor('no such game');
    press('Show all');
    expect(document.activeElement).toBe(checkbox(1));
  });

  it('Show "No change yet" goes to the first row now shown', () => {
    open([same(1), same(2)]);
    press('Show "No change yet"');
    expect(document.activeElement).toBe(checkbox(1));
  });

  it('a row whose checkbox is disabled by the limit gets focus on its title link', () => {
    // 500 games fill the limit under one filter, which disables all 60 under the other.
    open(rows(560).map((game) => (game.gameId <= 500 ? same(game.gameId) : game)));
    click(/^No change yet /);
    click('Select all 500 matching');
    click(/^Changes now /);
    press('Show 50 more');
    expect(checkbox(551).disabled).toBe(true);
    expect(focused()).toBe('a Game 551');
    // Clear lifts the limit, so the checkbox can take focus again.
    press('Clear');
    expect(focused()).toBe('checkbox Switch Game 501 to Automatic');
  });

  it.each([
    ['Clear', () => { open(rows(1)); fireEvent.click(checkbox(1)); }],
    ['Show 50 more', () => { open(rows(51)); }],
    ['Show all', () => { open(rows(1)); searchFor('no such game'); }],
    ['Show "No change yet"', () => { open([same(1)]); }],
  ])('%s scrolls to the new place from the keyboard, but not for a pointer', (name, setUp) => {
    setUp();
    expect(press(name, 0)).toEqual([{ preventScroll: false }]);
    cleanup();
    setUp();
    expect(press(name, 1)).toEqual([{ preventScroll: true }]);
  });

  it('the first render, typing and a filter button move nothing', () => {
    open([row(1), same(2)]);
    expect(document.activeElement).toBe(document.body);
    // An earlier press must not take the focus back later.
    fireEvent.click(checkbox(1));
    press('Clear');
    expect(document.activeElement).toBe(checkbox(1));

    const search = screen.getByLabelText('Search titles');
    search.focus();
    searchFor('game');
    expect(document.activeElement).toBe(search);
    searchFor('no such game');
    expect(document.activeElement).toBe(search);
    searchFor('');
    for (const name of [/^No change yet /, /^All /, /^Changes now /]) {
      expect(press(name)).toEqual([]);
      expect(document.activeElement).toBe(button(name));
    }
  });

  it('a refresh moves nothing, and the notice wins over an earlier press', async () => {
    open(rows(120));
    fireEvent.click(checkbox(1));
    press('Clear');
    let reply: (response: Response) => void = () => {};
    let refreshed: (response: Response) => void = () => {};
    fetchMock
      .mockReturnValueOnce(new Promise<Response>((resolve) => { reply = resolve; }))
      .mockReturnValueOnce(new Promise<Response>((resolve) => { refreshed = resolve; }));
    await selectAndSwitch(1);
    // Every checkbox is disabled while the request is on its way.
    press('Show 50 more');
    expect(focused()).toBe('a Game 051');
    await settle(() => reply(json({ data: { rejected: [1] }, error: STALE }, 409)));
    expect(document.activeElement).toBe(screen.getByRole('alert'));
    await settle(() => refreshed(freshPreview([row(1, { token: 'token-1-new' }), ...rows(120).slice(1)])));
    expect(screen.getByText('Changed, review again')).toBeTruthy();
    expect(checkbox(1).disabled).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole('alert'));
  });
});

describe('empty and loading states', () => {
  it('U9: no candidates', () => {
    open([]);
    expect(screen.getByText('No older games to update. Every game is on Automatic or a basis you picked.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to Scoring' }).getAttribute('href')).toBe('/settings/scoring');
    expect(screen.queryByTestId('basis-action-bar')).toBeNull();
  });

  it('U10: games that would not change today', () => {
    open([row(1, { automatic: story, changesNow: false })]);
    expect(screen.getByText(/^Nothing would change today\./)).toBeTruthy();
    expect(screen.queryByText(/^No older games to update/)).toBeNull();
    click('Show "No change yet"');
    expect(checkbox(1)).toBeTruthy();
  });

  it('U16: a demo visitor can look and select, but not review', () => {
    vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', 'true');
    open(rows(2));
    fireEvent.click(checkbox(1));
    expect(checkbox(1).checked).toBe(true);
    expect(screen.getByText('Switching is disabled in demo mode.')).toBeTruthy();
    expect(button('Review 1 game').disabled).toBe(true);
  });
});

describe('confirming', () => {
  it('U4: one request with exactly the selected games and their tokens', async () => {
    open(rows(3));
    fetchMock.mockResolvedValueOnce(applied(1, 3)).mockResolvedValueOnce(freshPreview([row(2)]));
    await selectAndSwitch(1, 3);
    expect(posts()).toEqual([{ entries: [{ gameId: 1, token: 'token-1' }, { gameId: 3, token: 'token-3' }] }]);
  });

  it('U5: a stale game is cleared and marked, the other kept, and nothing is sent again', async () => {
    open(rows(2));
    fetchMock
      .mockResolvedValueOnce(json({ data: { rejected: [2] }, error: STALE }, 409))
      .mockResolvedValueOnce(freshPreview([row(1), row(2, { token: 'token-2-new' })]));
    await selectAndSwitch(1, 2);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain(STALE);
    expect(alert.textContent).toContain('Game 002');
    expect(document.activeElement).toBe(alert);
    expect([checkbox(1).checked, checkbox(2).checked]).toEqual([true, false]);
    expect(screen.getAllByText('Changed, review again')).toHaveLength(1);
    expect(posts()).toHaveLength(1);
  });

  it('U6: a refresh that fails after a stale confirm keeps confirming disabled', async () => {
    open(rows(2));
    fetchMock
      .mockResolvedValueOnce(json({ data: { rejected: [2] }, error: STALE }, 409))
      .mockRejectedValueOnce(new TypeError('offline'));
    await selectAndSwitch(1, 2);
    expect(screen.getByText('Could not load the preview.')).toBeTruthy();
    expect(button(/^Review /).disabled).toBe(true);
    expect(checkbox(1).disabled).toBe(true);
    expect(button('Try again').disabled).toBe(false);
  });

  it('U7: a lost reply says so, and Try again sends the same body', async () => {
    open(rows(2));
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    await selectAndSwitch(1);
    expect(screen.getByRole('alert').textContent).toContain('Could not confirm whether the switch was saved.');
    expect(screen.queryByText(/switched nothing/)).toBeNull();
    fetchMock.mockResolvedValueOnce(applied(1)).mockResolvedValueOnce(freshPreview([row(2)]));
    await settle(() => click('Try again'));
    expect(posts()).toHaveLength(2);
    expect(posts()[1]).toEqual(posts()[0]);
    expect(screen.getByText(/^Switched 1 game to Automatic\./)).toBeTruthy();
  });

  it('a server error is an unknown result, and a refusal is not', async () => {
    open(rows(1));
    fetchMock.mockResolvedValueOnce(json({ error: 'Failed to switch games to Automatic' }, 500));
    await selectAndSwitch(1);
    expect(screen.getByText('Could not confirm whether the switch was saved.')).toBeTruthy();
    cleanup();

    open(rows(1));
    fetchMock.mockResolvedValueOnce(json({ error: 'Authentication required' }, 401));
    await selectAndSwitch(1);
    expect(screen.getByText('Authentication required')).toBeTruthy();
    expect(screen.getByText('Nothing was switched.')).toBeTruthy();
  });

  it('U8: success counts the games, links them and shows the list without them', async () => {
    open(rows(2));
    fetchMock.mockResolvedValueOnce(applied(1)).mockResolvedValueOnce(freshPreview([row(2)]));
    await selectAndSwitch(1);
    expect(screen.getByText('Switched 1 game to Automatic. You can change any game back on its page.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Game 001' }).getAttribute('href')).toBe('/games/1');
    expect(screen.queryByRole('checkbox', { name: 'Switch Game 001 to Automatic' })).toBeNull();
    expect(checkbox(2).checked).toBe(false);
  });

  it('U15: a second click while switching sends nothing', async () => {
    open(rows(1));
    let reply: (response: Response) => void = () => {};
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { reply = resolve; }));
    await selectAndSwitch(1);
    expect(checkbox(1).disabled).toBe(true);
    click('Switching…');
    expect(posts()).toHaveLength(1);
    fetchMock.mockResolvedValueOnce(freshPreview([]));
    await settle(() => reply(applied(1)));
    await waitFor(() => expect(screen.getByText(/^Switched 1 game/)).toBeTruthy());
    expect(posts()).toHaveLength(1);
  });

  it('U22: a stale retry after a lost reply does not claim nothing was ever switched', async () => {
    open(rows(2));
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    await selectAndSwitch(1);
    fetchMock
      .mockResolvedValueOnce(json({ data: { rejected: [1] }, error: STALE }, 409))
      .mockResolvedValueOnce(freshPreview([row(2)]));
    await settle(() => click('Try again'));
    const text = screen.getByRole('alert').textContent;
    expect(text).toContain('This request switched nothing.');
    expect(text).toContain('Some games are no longer listed. They may already have been switched.');
    expect(document.body.textContent).not.toContain('Nothing was switched');
  });

  it('U23: a refused retry after a lost reply speaks only for that attempt', async () => {
    open(rows(2));
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    await selectAndSwitch(1);
    fetchMock.mockResolvedValueOnce(json({ error: 'Authentication required' }, 401));
    await settle(() => click('Try again'));
    expect(posts()).toHaveLength(2);
    const text = screen.getByRole('alert').textContent;
    expect(text).toContain('Authentication required');
    expect(text).toContain('This attempt switched nothing.');
    expect(document.body.textContent).not.toContain('Nothing was switched');
  });

  it('U24: selection and Review stay disabled while the result is unknown', async () => {
    open(rows(2));
    expect([checkbox(1).disabled, checkbox(2).disabled]).toEqual([false, false]);
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    await selectAndSwitch(1);
    expect(screen.getByText('Could not confirm whether the switch was saved.')).toBeTruthy();
    // Not still sending, refreshing or failing to load, which disable them too.
    expect(button('Try again').disabled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/^Could not load the preview/)).toBeNull();

    expect(screen.getAllByTestId('basis-row')).toHaveLength(2);
    // Still selected, so an empty selection is not what disables Review.
    expect([checkbox(1).checked, checkbox(2).checked]).toEqual([true, false]);
    const controls = [checkbox(1), checkbox(2), button('Select all 2 matching'), button('Clear'), button('Review 1 game')];
    expect(controls.map((control) => control.disabled)).toEqual([true, true, true, true, true]);
  });

  it('a stale alert keeps focus when the fresh list is empty', async () => {
    open(rows(1));
    // The refresh answers later, after the alert is on screen with focus.
    let reply: (response: Response) => void = () => {};
    fetchMock
      .mockResolvedValueOnce(json({ data: { rejected: [1] }, error: STALE }, 409))
      .mockReturnValueOnce(new Promise<Response>((resolve) => { reply = resolve; }));
    await selectAndSwitch(1);
    expect(document.activeElement).toBe(screen.getByRole('alert'));
    await settle(() => reply(freshPreview([])));
    expect(screen.getByText(/^No older games to update/)).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('alert'));
  });
});
