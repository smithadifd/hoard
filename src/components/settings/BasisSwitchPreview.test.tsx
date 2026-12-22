// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BasisFigures, BasisPreview, BasisPreviewRow } from '@/lib/scoring/basisPreview';
import { BasisSwitchPreview } from './BasisSwitchPreview';

vi.mock('next/link', () => ({
  default: ({ children, href, className }: { children?: ReactNode; href: string; className?: string }) =>
    createElement('a', { href, className }, children),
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

  it('U17: every control is a native, named element', () => {
    open(rows(2));
    fireEvent.click(checkbox(1));
    click('Review 1 game');
    expect(screen.getByRole('checkbox', { name: 'Switch Game 001 to Automatic' }).tagName).toBe('INPUT');
    expect(screen.getByRole('link', { name: 'Game 001' }).getAttribute('href')).toBe('/games/1');
    for (const name of ['Changes now (2)', 'Select all 2 matching', 'Review 1 game', 'Switch 1 game', 'Cancel']) {
      expect(button(name).tabIndex).toBe(0);
    }
  });

  it('U18: the list is padded clear of the fixed action bar on small screens', () => {
    open(rows(50));
    expect(screen.getByTestId('basis-action-bar').className).toMatch(/(^| )fixed /);
    expect(screen.getByTestId('basis-list').className).toMatch(/(^| )pb-36( |$)/);
  });

  // jsdom has no layout, so these two check the classes that a browser needs.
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
    const controls = [
      checkbox(1), screen.getByRole('link', { name: 'Game 001' }), button('Show 50 more'), button('Switch 1 game'), button('Cancel'),
    ];
    for (const control of controls) expect(control.className).toContain('scroll-mb-36');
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
