// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { EnrichedGame } from '@/types';
import { GameCard } from './GameCard';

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
