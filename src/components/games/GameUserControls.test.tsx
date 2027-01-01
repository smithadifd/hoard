// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EnrichedGame } from '@/types';
import { purchaseDisplay } from '../prices/purchaseDisplay';
import { GameUserControls } from './GameUserControls';

const request = vi.fn();
beforeEach(() => {
  request.mockReset().mockImplementation(async () => Response.json({ data: true }));
  vi.stubGlobal('fetch', request);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const bell = /Price alert at [$]20.00 or less/;
const game = { title: 'Ink', currentPrice: 24, historicalLow: 0, regularPrice: 30 } as EnrichedGame;
function open(props = {}) {
  render(<GameUserControls gameId={7} steamAppId={42} interest={3} isIgnored={false} autoAlertDisabled={false}
    isWishlisted isWatchlisted alertActive priceThreshold={20} {...props}
    purchase={{ offer: purchaseDisplay(game), art: null, title: game.title, metadata: null,
      pricing: null, history: null, hours: <p>Hours</p>, sources: null, support: <p>About</p>, links: <p>Links</p> }} />);
}
const autoAlerts = (on: boolean) => screen.getByRole('switch', { name: 'Auto deal alerts', checked: on });
async function click(text: string) {
  await act(async () => { fireEvent.click(screen.getByText(text)); });
}
const calls = () => request.mock.calls.map(([url, init]) => [url, init.method, JSON.parse(init.body)]);
const input = () => screen.getByPlaceholderText('No price target') as HTMLInputElement;

it('opens without a write and sends only the chosen rating, even for three', async () => {
  open();
  await click('Sources and math');
  await click('Alert settings');
  expect(request).not.toHaveBeenCalled();
  expect(screen.getByText('Not rated')).toBeTruthy();
  const three = screen.getByRole('button', { name: 'Set interest to 3 of 5', pressed: false });
  await act(async () => { fireEvent.click(three); });
  expect(screen.getByRole('button', { pressed: true })).toBe(three);
  expect(calls()).toEqual([['/api/games/7', 'PATCH', { personalInterest: 3 }]]);
});

it('moves only the saved marker, preserving cents', async () => {
  open();
  expect(input().value).toBe('20.00');
  fireEvent.change(input(), { target: { value: '' } });
  await click('Save');
  expect(request).not.toHaveBeenCalled();
  fireEvent.change(input(), { target: { value: '20.01' } });
  expect(screen.getByLabelText(bell)).toBeTruthy();
  await click('Save');
  expect(calls()).toEqual([['/api/games/7', 'PATCH', { priceThreshold: 20.01 }]]);
  expect(screen.getByLabelText(/Price alert at [$]20.01 or less/)).toBeTruthy();
  expect(screen.getByLabelText('Saved')).toBeTruthy();
});

it('does not confirm a failed save', async () => {
  open();
  request.mockResolvedValueOnce(Response.json({ error: 'not saved' }, { status: 400 }));
  fireEvent.change(input(), { target: { value: '22' } });
  await click('Save');
  expect(request).toHaveBeenCalledOnce();
  expect(screen.queryByLabelText('Saved')).toBeNull();
  expect(screen.getByLabelText(bell)).toBeTruthy();
});

it.each([{ alertActive: false }, { notifyOnThreshold: false }, { priceThreshold: 31 }])('keeps the amount but not the bell: %j', props => {
  open(props);
  expect(input().value).toBe(props.priceThreshold === 31 ? '31.00' : '20.00');
  expect(screen.queryByLabelText(/Price alert at/)).toBeNull();
});

it('respects zero and saves switches independently', async () => {
  open({ priceThreshold: 0 });
  expect(input().value).toBe('0.00');
  expect(screen.getByLabelText(/Price alert at [$]0.00 or less/)).toBeTruthy();
  await click('Alert settings');
  await click('Alert at price threshold');
  expect(screen.queryByLabelText(/Price alert at/)).toBeNull();
  await click('Alert at all-time low');
  await click('Remove from Watchlist');
  expect(screen.queryByPlaceholderText('No price target')).toBeNull();
  await act(async () => { fireEvent.click(autoAlerts(true)); });
  expect(autoAlerts(false)).toBeTruthy();
  expect(calls()).toEqual([
    ['/api/alerts', 'POST', { gameId: 7, notifyOnThreshold: false }],
    ['/api/alerts', 'POST', { gameId: 7, notifyOnAllTimeLow: false }],
    ['/api/games/7', 'PATCH', { isWatchlisted: false }], ['/api/games/7', 'PATCH', { autoAlertDisabled: true }],
  ]);
});

it('leaves the amber to the price: no control in the settings card is filled with it', () => {
  open();
  const card = screen.getByRole('heading', { name: 'Interest' }).closest('.bg-card')!;
  const buttons = [...card.querySelectorAll('button')];
  expect(buttons.map(button => button.textContent)).toEqual(expect.arrayContaining(['Save', 'Auto deal alerts', 'Remove from Watchlist']));
  expect(buttons.filter(button => button.className.split(' ').includes('bg-primary'))).toEqual([]);
});

// What is seen in one column, top to bottom. With two, the tail sits under the settings in the
// right column, and the right column is read before the rest of the left one.
it.each([
  ['one column', false, ['Price History', 'Interest', 'Price alert', 'Hours', 'Sources and math', 'About', 'Remove from Wishlist', 'Notes', 'Links']],
  ['two columns', true, ['Price History', 'Interest', 'Price alert', 'Remove from Wishlist', 'Notes', 'Links', 'Hours', 'Sources and math', 'About']],
])('reads in the order it is seen in %s, and follows a resize without losing an edit', async (_case, wide, order) => {
  let columns = !wide;
  let change = () => {};
  vi.stubGlobal('matchMedia', (media: string) => ({
    get matches() { return media === '(min-width: 1024px)' && columns; },
    addEventListener: (_type: string, listener: () => void) => { change = listener; },
    removeEventListener: () => {},
  }));
  open();
  const field = input();
  fireEvent.change(field, { target: { value: '18.75' } });
  fireEvent.change(screen.getByPlaceholderText('Add personal notes...'), { target: { value: 'Later' } });
  act(() => { columns = wide; change(); });
  const places = order.map(text => screen.getByText(text));
  for (let i = 1; i < places.length; i++) {
    expect(places[i - 1].compareDocumentPosition(places[i]) & Node.DOCUMENT_POSITION_FOLLOWING, `${order[i - 1]} before ${order[i]}`).toBeTruthy();
  }
  expect(input()).toBe(field);
  expect(field.value).toBe('18.75');
  expect((screen.getByPlaceholderText('Add personal notes...') as HTMLTextAreaElement).value).toBe('Later');
});

it('keeps one sidebar with independent membership, exclusion and notes controls', async () => {
  open({ isWatchlisted: false, autoAlertDisabled: true });
  expect(screen.queryByPlaceholderText('No price target')).toBeNull();
  expect(screen.queryByLabelText(bell)).toBeNull();
  await click('Add to Watchlist');
  await act(async () => { fireEvent.click(autoAlerts(false)); });
  await click('Remove from Wishlist');
  // The alerts are about the Wishlist, so their switch leaves with it.
  expect(screen.queryByRole('switch')).toBeNull();
  expect(screen.getByText('Remove from Steam too').getAttribute('href')).toBe('https://store.steampowered.com/app/42/');
  await click('Add to Wishlist');
  expect(screen.queryByText('Remove from Steam too')).toBeNull();
  await click('Exclude from Backlog');
  await click('Excluded from Backlog');
  const notes = screen.getByPlaceholderText('Add personal notes...');
  expect(notes.getAttribute('rows')).toBe('3');
  fireEvent.change(notes, { target: { value: 'Later' } });
  await act(async () => { fireEvent.blur(notes); });
  expect(calls()).toEqual([{ isWatchlisted: true }, { autoAlertDisabled: false }, { isWishlisted: false },
    { isWishlisted: true }, { isIgnored: true }, { isIgnored: false }, { notes: 'Later' }].map(body => ['/api/games/7', 'PATCH', body]));
});
