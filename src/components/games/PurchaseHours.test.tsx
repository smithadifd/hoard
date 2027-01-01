// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import type { EnrichedGame } from '@/types';
import type { PlaytimePreference } from '@/lib/playtimeSource';
import { basisFor, purchaseDisplay, purchaseHours } from '../prices/purchaseDisplay';
import { PurchaseHours } from './PurchaseHours';

afterEach(cleanup);

function draw(playtimeSource: PlaytimePreference, overrides: Partial<EnrichedGame> = {}) {
  const game = { currentPrice: 24, hltbMain: 20, steamPlaytimeMedian: 32, steamPlaytimeSampleSize: 200, playtimeSource,
    valueTargetState: 'hours', valueTargetHours: 8, valueTargetHourlyRate: 3, ...overrides } as EnrichedGame;
  const basis = basisFor(game);
  render(<PurchaseHours hours={purchaseHours(game, basis, purchaseDisplay(game, basis))} preference={playtimeSource} basis={basis}
    saving={false} storyBlocked={false} steamAvailable select={() => {}} />);
  return screen.getByRole('group');
}

// jsdom has no layout, so these two check the structure and classes that align
// the columns and draw the controls, not pixels.
it('keeps hours and cost in shared columns with both marks on the longest label', () => {
  const group = draw('steam_reviews');
  expect(group.className).toContain('grid-cols-[minmax(0,1fr)_auto_auto]');
  for (const [name, hours, cost] of [['Main story', '20h', '$1.20/h'], ['Steam reviewers’ median', '32h', '$0.75/h']]) {
    const label = screen.getByRole('button', { name }).parentElement!;
    const cells = [label, screen.getByText(hours), screen.getByText(cost)];
    for (const cell of cells) expect(cell.parentElement, cell.textContent!).toBe(group);
    expect(label.nextElementSibling).toBe(cells[1]);
    expect(cells[1].nextElementSibling).toBe(cells[2]);
    expect(cells[2].nextElementSibling!.className).toContain('col-span-full');
    expect(label.className).not.toMatch(/flex-wrap|col-span/);
    for (const cell of cells.slice(1)) expect(cell.className).toMatch(/whitespace-nowrap.*text-right/);
  }
  const marked = screen.getByRole('button', { name: 'Steam reviewers’ median' }).parentElement;
  expect(screen.getByText('Selected').parentElement).toBe(marked);
  expect(screen.getByText('In use').parentElement).toBe(marked);
});

it('fills the cost column with the hours when nothing costs anything', () => {
  draw('auto', { currentPrice: 0, valueTargetState: 'free' });
  for (const hours of ['20h', '32h']) expect(screen.getByText(hours).className).toContain('col-span-2');
});

it('lets a missing estimate take the whole row so later cells stay in their columns', () => {
  draw('auto', { hltbMain: undefined });
  expect(screen.getByText('Main story · Not available').parentElement!.className).toContain('col-span-full');
});

it.each([
  ['Main story', { hltbMain: undefined }],
  ['Steam reviewers’ median', { steamPlaytimeMedian: undefined }],
] as const)('tells a screen reader that %s is not available, under the same button name', (missing, overrides) => {
  draw('auto', overrides);
  const button = screen.getByRole('button', { name: missing, description: 'Not available' });
  expect(button.textContent).toBe(`${missing} · Not available`);
  expect(screen.getAllByRole('button', { description: 'Not available' })).toEqual([button]);
  // Only the description: shown as well, the words would appear twice.
  expect(screen.getByText('Not available').hidden).toBe(true);
});

it.each(['auto', 'hltb', 'steam_reviews'] as const)('draws every choice as a control and sets the pressed one apart: %s', preference => {
  draw(preference);
  const buttons = screen.getAllByRole('button');
  expect(buttons.map(b => b.getAttribute('aria-label'))).toEqual(['Automatic', 'Main story', 'Steam reviewers’ median']);
  for (const button of buttons) {
    const classes = button.className.split(' ');
    expect(classes).toEqual(expect.arrayContaining(['border', 'border-muted-foreground', 'min-h-11']));
    expect(classes).toEqual(expect.arrayContaining(['aria-pressed:border-primary', 'aria-pressed:bg-accent']));
  }
  expect(screen.getAllByRole('button', { pressed: true })).toHaveLength(1);
});
