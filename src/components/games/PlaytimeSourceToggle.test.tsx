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

function open(id: number) {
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
    />,
  );
  return screen.getByRole('button', { name: /Story/ }) as HTMLButtonElement;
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
