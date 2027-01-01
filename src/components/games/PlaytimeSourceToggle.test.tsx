// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTestDb, type TestDb } from '@/lib/db/test-helpers';
import { USER_A, membership, seedOlderGame } from '@/lib/db/basis-switch-fixtures';

// The control on the real query layer: its request goes to the real handler.
let db: TestDb;
vi.mock('@/lib/db/index', async () => ({
  getDb: () => db,
  schema: await vi.importActual('@/lib/db/schema'),
}));
vi.mock('@/lib/auth-helpers', () => ({ requireUserIdFromRequest: async () => USER_A }));
vi.mock('@/lib/onboarding/milestones', () => ({ milestones: {} }));

import { getAutomaticBasisPreview, getEnrichedGameById, switchToAutomaticBasis } from '@/lib/db/queries';
import { resolvePurchaseBasis } from '@/lib/scoring/engine';
import { PATCH } from '@/app/api/games/[id]/route';
import { PlaytimeSourceToggle } from './PlaytimeSourceToggle';
import { purchaseDisplay, purchaseHours } from '../prices/purchaseDisplay';

const fetchMock = vi.fn(async (url: string, init: RequestInit) =>
  PATCH(new Request(`http://localhost:3000${url}`, { method: init.method, body: init.body }), {
    params: Promise.resolve({ id: url.split('/').pop()! }),
  }));

beforeEach(() => {
  db = createTestDb();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  // jsdom reports the control's reload as an unimplemented navigation.
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function open(id: number, purchase = false) {
  const game = getEnrichedGameById(id, USER_A)!;
  const basis = resolvePurchaseBasis({
    playtimePreference: game.playtimeSource ?? null,
    hltbMain: game.hltbMain ?? null,
    hltbManual: game.hltbManual ?? null,
    steamPlaytimeMedian: game.steamPlaytimeMedian ?? null,
    steamPlaytimeSampleSize: game.steamPlaytimeSampleSize ?? null,
    isReleased: game.isReleased ?? null,
  });
  render(
    <PlaytimeSourceToggle
      gameId={id}
      preference={basis.preference}
      chosenAt={game.playtimeSourceChosenAt}
      basis={basis}
      hltbMain={game.hltbMain}
      steamPlaytimeMedian={game.steamPlaytimeMedian}
      hours={purchase ? purchaseHours(game, basis, purchaseDisplay(game, basis)) : undefined}
    />,
  );
  return screen.getByRole('button', { name: purchase ? 'Main story' : /Story/ }) as HTMLButtonElement;
}

it('R6: a switched game with no story hours can go back to Story and its median fallback', async () => {
  const id = seedOlderGame(db, { game: { hltbMain: null } });
  const [{ gameId, token }] = getAutomaticBasisPreview(USER_A).rows;
  expect(switchToAutomaticBasis([{ gameId, token }], USER_A)).toMatchObject({ ok: true, applied: [id] });

  const story = open(id);
  expect(story.disabled).toBe(false);
  await act(async () => { fireEvent.click(story); });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(membership(db, id)).toMatchObject({ playtimeSource: 'hltb', playtimeSourceChosenAt: expect.any(String) });

  cleanup();
  // Already the stored choice, so there is nothing left to pick.
  expect(open(id).disabled).toBe(true);
  expect(screen.getByText(/^No story hours — \$\/hour is using Steam reviewers' median playtime/)).toBeTruthy();
});

it.each([
  [19, true, 50, 'Main story'], [20, true, 50, 'Steam reviewers’ median'],
  [20, false, 50, 'Main story'], [20, true, 0, 'Main story'],
] as const)('shows the effective Automatic row at %s samples, released=%s, median=%s', (steamPlaytimeSampleSize, isReleased, steamPlaytimeMedian, expected) => {
  const id = seedOlderGame(db, { game: { steamPlaytimeSampleSize, isReleased, steamPlaytimeMedian }, membership: { playtimeSource: 'auto' } });
  open(id, true);
  expect(screen.getByRole('button', { name: 'Automatic', pressed: true })).toBeTruthy();
  expect(screen.getByText('In use').parentElement?.textContent).toContain(expected);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('stamps an old Story choice only once and then switches to Automatic', async () => {
  const id = seedOlderGame(db, { game: { hltbMain: 5 } });
  const story = open(id, true);
  await act(async () => { fireEvent.click(story); });
  expect(membership(db, id).playtimeSourceChosenAt).toEqual(expect.any(String));
  cleanup();
  fireEvent.click(open(id, true));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Automatic' })); });
  expect(fetchMock.mock.calls.map(([, init]) => [init.method, init.body])).toEqual([
    ['PATCH', '{"playtimeSource":"hltb"}'], ['PATCH', '{"playtimeSource":"auto"}'],
  ]);
  cleanup();
  open(id, true);
  expect(screen.getByText('In use').parentElement?.textContent).toContain('Steam reviewers’ median');
  expect(getEnrichedGameById(id, USER_A)?.dealScore).toBe(86);
});

it('allows switching to missing Story once, showing the fallback only on the median row', async () => {
  const id = seedOlderGame(db, { game: { hltbMain: null }, membership: { playtimeSource: 'auto' } });
  const story = open(id, true);
  expect(story.disabled).toBe(false);
  await act(async () => { fireEvent.click(story); });
  cleanup();
  expect(open(id, true).disabled).toBe(true);
  expect(screen.getByRole('button', { name: 'Main story', pressed: true })).toBeTruthy();
  expect(screen.getByText('In use').parentElement?.textContent).toContain('Steam reviewers’ median');
  expect(screen.getByText('50h')).toBeTruthy();
});
