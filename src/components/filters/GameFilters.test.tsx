// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { GameFilters } from './GameFilters';

afterEach(cleanup);

it('spans the Genres block across two columns only from sm up', () => {
  render(
    <GameFilters
      filters={{ genres: ['Puzzle'] }}
      onFiltersChange={vi.fn()}
      availableGenres={['Puzzle', 'Strategy']}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Advanced filters' }));

  const wrapper = screen.getByText('Genres').parentElement!;
  expect(wrapper.classList.contains('sm:col-span-2')).toBe(true);
  expect(wrapper.classList.contains('col-span-2')).toBe(false);
});
