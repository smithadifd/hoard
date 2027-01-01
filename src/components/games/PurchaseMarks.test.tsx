// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { EnrichedGame } from '@/types';
import { GameCard } from './GameCard';
import { SteamMark } from './PurchaseMarks';

vi.mock('./GameImage', () => ({ GameImage: () => null }));
afterEach(cleanup);
function draw(extra: Partial<EnrichedGame>) {
  const game = { id: 1, title: 'Beacon', personalInterest: 3, steamPlaytimeSampleSize: 200, ...extra } as EnrichedGame;
  render(<GameCard from="wishlist" game={game} />);
}

it.each([undefined, 1, 3, 5])('draws only explicit hearts: %s', explicitInterest => {
  draw({ explicitInterest });
  const mark = screen.getByLabelText(explicitInterest ? `Interest ${explicitInterest} of 5` : 'Not rated');
  expect(mark.querySelectorAll('svg').length).toBe(explicitInterest ? 5 : 1);
  expect(mark.querySelectorAll('svg[fill="currentColor"]').length).toBe(explicitInterest ?? 0);
  if (!explicitInterest) expect(mark.textContent).toBe('Not rated');
});

it.each([[1, 1], [49, 1], [50, 2], [499, 2], [500, 3], [1000, 3], [2100, 3]])('counts %i reviews, not samples', (reviewCount, bars) => {
  draw({ reviewCount, reviewScore: 0 });
  const mark = screen.getByLabelText(`0% positive, ${reviewCount.toLocaleString('en-US')} Steam review${reviewCount === 1 ? '' : 's'}`);
  expect(mark.textContent).toContain(reviewCount === 2100 ? '2.1K' : reviewCount === 1000 ? '1K' : String(reviewCount));
  expect(mark.querySelectorAll('rect[fill="currentColor"]').length).toBe(bars);
  expect(mark.querySelectorAll('rect').length).toBe(3);
});

it.each([[90, undefined, '90% positive on Steam'], [undefined, 64, '64 Steam reviews'], [undefined, 0, 'No reviews']] as const)(
  'handles incomplete Steam data %s / %s', (reviewScore, reviewCount, label) => {
    draw({ reviewScore, reviewCount });
    expect(screen.getByLabelText(label).querySelector('rect')).toBeNull();
  });

const reviewed = { reviewScore: 96, reviewCount: 742_318, steamPlaytimeMedian: 68.7, steamPlaytimeSampleSize: 20 };
function headerLine(extra: Partial<EnrichedGame>) {
  const game = { id: 1, title: 'Beacon', ...extra } as EnrichedGame;
  return render(<SteamMark game={game} detail />).container.querySelector('p')!;
}

it('says what half of the recent reviewers played, rounded down so that "or more" stays true', () => {
  expect(headerLine(reviewed).textContent)
    .toBe('96% positive, 742,318 Steam reviews, half of recent reviewers played 68 hours or more');
});

it.each([
  [0.1, 'under 1 hour'], [0.9, 'under 1 hour'], [1, '1 hour or more'], [1.9, '1 hour or more'],
  [2, '2 hours or more'], [1240.4, '1,240 hours or more'],
])('words a median of %s hours', (steamPlaytimeMedian, played) => {
  expect(headerLine({ ...reviewed, steamPlaytimeMedian }).textContent)
    .toBe(`96% positive, 742,318 Steam reviews, half of recent reviewers played ${played}`);
});

it.each([
  ['absent', { steamPlaytimeMedian: undefined }],
  ['zero', { steamPlaytimeMedian: 0 }],
  ['negative', { steamPlaytimeMedian: -3 }],
  ['not a number', { steamPlaytimeMedian: NaN }],
  ['not finite', { steamPlaytimeMedian: Infinity }],
  ['from too few reviews', { steamPlaytimeSampleSize: 19 }],
  ['from an unknown number of reviews', { steamPlaytimeSampleSize: undefined }],
  ['of an unreleased game', { isReleased: false }],
])('leaves the header line as it was when the median is %s', (_case, extra) => {
  // A story length is known, and it must never stand in for what recent reviewers played.
  expect(headerLine({ ...reviewed, hltbMain: 52, ...extra }).innerHTML).toBe('96% positive, 742,318 Steam reviews');
});

it.each(['auto', 'hltb', 'steam_reviews'] as const)('names the median whichever $/hr basis the game is on: %s', playtimeSource => {
  expect(headerLine({ ...reviewed, playtimeSource, hltbMain: 52 }).textContent)
    .toContain('half of recent reviewers played 68 hours or more');
});

it.each([
  [undefined, undefined, 'Half of recent reviewers played 68 hours or more'],
  [90, 0, 'Half of recent reviewers played 68 hours or more'],
  [90, undefined, '90% positive on Steam, half of recent reviewers played 68 hours or more'],
  [undefined, 64, '64 Steam reviews, half of recent reviewers played 68 hours or more'],
  [100, 1, '100% positive, 1 Steam review, half of recent reviewers played 68 hours or more'],
])('keeps the hours with an incomplete score %s / count %s, with no separator left over', (reviewScore, reviewCount, text) => {
  expect(headerLine({ ...reviewed, reviewScore, reviewCount }).textContent).toBe(text);
});

it('keeps each part of the header line whole, its comma with it', () => {
  const line = headerLine(reviewed);
  const parts = [...line.children];
  expect(parts.map(part => part.textContent))
    .toEqual(['96% positive,', '742,318 Steam reviews,', 'half of recent reviewers played 68 hours or more']);
  expect([...parts[2].children].map(part => part.textContent)).toEqual(['half of recent reviewers played', '68 hours or more']);
  for (const part of line.querySelectorAll('span')) expect(part.className).toBe('inline-block');
});

it('says nothing of hours played on a card', () => {
  draw(reviewed);
  expect(screen.getByLabelText('96% positive, 742,318 Steam reviews').textContent).not.toMatch(/hour|played/);
});
