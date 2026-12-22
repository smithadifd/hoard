// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, seedSetting, type TestDb } from '@/lib/db/test-helpers';
import { SHORT_STORY, USER_A, day, dump, seedOlderGame, type OlderGameOptions } from '@/lib/db/basis-switch-fixtures';
import type { BasisPreviewRow } from '@/lib/scoring/basisPreview';

// The screen on rows from the real query layer, so a wrong value and a wrong
// sentence about it both show here.
let db: TestDb;
vi.mock('@/lib/db/index', async () => ({
  getDb: () => db,
  schema: await vi.importActual('@/lib/db/schema'),
}));
vi.mock('next/link', () => ({
  default: ({ children, href }: { children?: ReactNode; href: string }) => createElement('a', { href }, children),
}));

import { getAutomaticBasisPreview, getEnrichedGameById, getScoringConfig } from '@/lib/db/queries';
import { BasisSwitchPreview } from './BasisSwitchPreview';

const fetchMock = vi.fn();

beforeEach(() => {
  db = createTestDb();
  // Replace the scoring settings cached by the previous test.
  getScoringConfig({ fresh: true });
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function rowFor(id: number): BasisPreviewRow {
  const row = getAutomaticBasisPreview(USER_A).rows.find((r) => r.gameId === id);
  expect(row, 'the game is listed').toBeDefined();
  return row!;
}

/** Seed one game, open the screen on every row, and return its row and card text. */
function open(options: OlderGameOptions = {}) {
  const id = seedOlderGame(db, options);
  const row = rowFor(id);
  render(<BasisSwitchPreview initialPreview={getAutomaticBasisPreview(USER_A)} />);
  fireEvent.click(screen.getByRole('button', { name: /^All \(/ }));
  const now = screen.getByRole('region', { name: `Now: ${row.title}` }).textContent ?? '';
  const automatic = screen.getByRole('region', { name: `With Automatic: ${row.title}` }).textContent ?? '';
  return { id, row, now, automatic, card: screen.getByTestId('basis-row').textContent ?? '' };
}

describe('preview values', () => {
  it('P1: both bases, their price per hour, and the score the live badge shows', () => {
    // $40 against a $30 low, so the regular price matters to the score.
    const offLow = seedOlderGame(db, { price: { priceCurrent: 40, isHistoricalLow: false } });
    expect(rowFor(offLow).current.score).toBe(getEnrichedGameById(offLow, USER_A)!.dealScore);

    db = createTestDb();
    const { row, now, automatic } = open();
    expect(row.current).toMatchObject({ source: 'hltb', hours: 20, storyOrigin: 'cached', dollarsPerHour: 1.5 });
    expect(row.automatic).toMatchObject({ source: 'steam_reviews', hours: 50, sampleSize: 120, dollarsPerHour: 0.6 });
    expect(now).toContain('20h main story (HowLongToBeat, cached)');
    expect(now).toContain('Estimated price per hour$1.50');
    expect(automatic).toContain("~50h reviewers' median playtime (from 120 reviews)");
    expect(automatic).toContain('Estimated price per hour$0.60');
  });

  it('P2: previewing, selecting and cancelling write nothing', () => {
    const id = seedOlderGame(db, { price: { dealScore: 1 } });
    const before = dump(db);
    getAutomaticBasisPreview(USER_A);
    const { title } = rowFor(id);
    render(<BasisSwitchPreview initialPreview={getAutomaticBasisPreview(USER_A)} />);
    fireEvent.click(screen.getByRole('checkbox', { name: `Switch ${title} to Automatic` }));
    fireEvent.click(screen.getByRole('button', { name: 'Review 1 game' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(dump(db)).toEqual(before);
  });

  it('P3: no median yet: listed, and nothing changes today', () => {
    const { row, card } = open({ game: { steamPlaytimeMedian: null, steamPlaytimeSampleSize: null } });
    expect(row).toMatchObject({ medianStatus: 'none', changesNow: false });
    expect([row.current.hours, row.automatic.hours]).toEqual([20, 20]);
    expect(card).toContain("No reviewers' median yet. Automatic keeps using your 20h story time, then moves to the median when Hoard has one.");
  });

  it('P4: no estimate either way', () => {
    const { row, now, automatic, card } = open({
      game: { hltbMain: null, steamPlaytimeMedian: null, steamPlaytimeSampleSize: null },
    });
    expect([row.current.hours, row.automatic.hours]).toEqual([null, null]);
    for (const side of [now, automatic]) {
      expect(side).toContain('value scored neutral');
      expect(side).toContain('HoursNo estimate');
      expect(side).toContain('Estimated price per hourNo estimate');
    }
    expect(card).toContain('No estimate either way yet. Automatic will use the median when Hoard has one.');
  });

  it('P5: a median from too few reviews, which switching would drop', () => {
    const { row, card } = open({ game: { hltbMain: null, steamPlaytimeMedian: 9, steamPlaytimeSampleSize: 12 } });
    expect(row.medianStatus).toBe('too_few');
    expect(row.current).toMatchObject({ source: 'steam_reviews', hours: 9 });
    expect(row.automatic).toMatchObject({ source: null, hours: null });
    expect(card).toContain('The stored median comes from too few reviews for Automatic to use. Switching removes this estimate until there are enough reviews.');
  });

  it('P6: an unreleased game keeps story hours on both sides', () => {
    const { row, card } = open({ game: { isReleased: false } });
    expect(row.medianStatus).toBe('unreleased');
    expect([row.current.source, row.automatic.source]).toEqual(['hltb', 'hltb']);
    expect(card).toContain("Automatic ignores reviewers' playtime until release.");
  });

  it('P7: a stored story time of 0', () => {
    const { row, now } = open({ game: { hltbMain: 0 } });
    expect(row.current).toMatchObject({ source: 'hltb', hours: 0, dollarsPerHour: null });
    expect(row.automatic.hours).toBe(50);
    expect(now).toContain('0h stored, not usable');
    expect(now).toContain('Estimated price per hourNo estimate');
  });

  it('P8: story hours the user entered', () => {
    const { now, card } = open({ game: { hltbManual: true } });
    expect(now).toContain('20h main story (entered by you)');
    expect(card).toContain('Your 20h stays saved. Automatic uses it only when there is no usable median.');
  });

  it('P9: already on the median because there is no story time', () => {
    const { row, card } = open({ game: { hltbMain: null } });
    expect([row.current.source, row.automatic.source]).toEqual(['steam_reviews', 'steam_reviews']);
    expect(row.changesNow).toBe(false);
    expect(card).toContain("Already uses the reviewers' median. Automatic keeps it even if story hours are added later.");
  });

  it('P10: no price row', () => {
    const { row, now, card } = open({ price: null });
    expect(row).toMatchObject({ priceCurrent: null, rankBefore: null, rankAfter: null });
    expect(row.current).toMatchObject({ hours: 20, score: null, dollarsPerHour: null });
    expect(row.automatic).toMatchObject({ hours: 50, score: null, dollarsPerHour: null });
    expect(now).toContain('Hours20h');
    expect(card).toContain('No price yet');
  });

  it('P11: free now', () => {
    const { row, card } = open({ price: { priceCurrent: 0, historicalLowPrice: 0 } });
    expect(row).toMatchObject({ priceCurrent: 0, rankBefore: null, rankAfter: null });
    expect([row.current.score, row.automatic.score]).toEqual([null, null]);
    expect(card).toContain('Free now');
    expect(card).toContain('Not ranked');
  });

  it('P12: an old price is shown with its age', () => {
    const { row, card } = open({ price: { snapshotDate: day(5) } });
    expect(row.priceIsStale).toBe(true);
    expect(row.current.score).toBe(86);
    expect(card).toMatch(/\$30\.00price from \d days? ago/);
  });

  it('P13: wishlist position before and after, with ties sharing one', () => {
    // Score = 60% reviews + 40% value: 60 on story, 70 on the median.
    seedSetting(db, 'scoring_weights', JSON.stringify({
      priceWeight: 0, reviewWeight: 0.6, valueWeight: 0.4, interestWeight: 0,
    }));
    const unknownHours = { hltbMain: null, steamPlaytimeMedian: null, steamPlaytimeSampleSize: null };
    seedOlderGame(db, { game: { ...unknownHours, reviewScore: 100 } }); // 80
    seedOlderGame(db, { game: { reviewScore: 50, hltbMain: 100 } }); // 70
    seedOlderGame(db, { game: { reviewScore: 50, hltbMain: 100 } }); // 70
    const id = seedOlderGame(db, { game: { reviewScore: 50, hltbMain: 40, steamPlaytimeMedian: 100 } });
    const { rows, rankedCount } = getAutomaticBasisPreview(USER_A);
    expect(rows.map((row) => row.current.score).sort()).toEqual([60, 70, 70, 80]);
    const row = rows.find((r) => r.gameId === id)!;
    expect([row.current.score, row.automatic.score]).toEqual([60, 70]);
    expect([row.rankBefore, row.rankAfter, rankedCount]).toEqual([4, 2, 4]);

    render(<BasisSwitchPreview initialPreview={{ rows: [row], rankedCount }} />);
    expect(screen.getByText('4th → 2nd of 4 on your wishlist')).toBeTruthy();
    expect(screen.getByText('Score 60 → 70, up 10')).toBeTruthy();
  });

  it('P14: an owned game off the wishlist is not ranked and not in the total', () => {
    seedOlderGame(db);
    const id = seedOlderGame(db, { ...SHORT_STORY, membership: { isWishlisted: false, isOwned: true } });
    expect(rowFor(id)).toMatchObject({ rankBefore: null, rankAfter: null });
    expect(getAutomaticBasisPreview(USER_A).rankedCount).toBe(1);
  });

  it('P15: weights saved while the old ones are still cached', () => {
    const id = seedOlderGame(db);
    expect(rowFor(id).current.score).toBe(86);
    // Straight to the table: setSetting would clear the cached copy. Interest only: 3 of 5 is 50.
    seedSetting(db, 'scoring_weights', JSON.stringify({
      priceWeight: 0, reviewWeight: 0, valueWeight: 0, interestWeight: 1,
    }));
    expect(rowFor(id)).toMatchObject({ current: { score: 50 }, automatic: { score: 50 } });
  });
});
