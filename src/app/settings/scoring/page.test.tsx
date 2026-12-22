// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { countCandidates, getPreview } = vi.hoisted(() => ({ countCandidates: vi.fn(), getPreview: vi.fn() }));
vi.mock('@/lib/auth-helpers', () => ({ getSession: async () => ({ user: { id: 'user-a' } }) }));
vi.mock('@/lib/db/queries', () => ({
  countAutomaticBasisCandidates: countCandidates,
  getAutomaticBasisPreview: getPreview,
  getBacklogThreshold: () => 10,
  getPlayAgainCompletionPct: () => 50,
  getPlayAgainDormantMonths: () => 24,
  getScoringConfig: () => ({
    weights: { priceWeight: 0.3, reviewWeight: 0.25, valueWeight: 0.25, interestWeight: 0.2 },
    thresholds: {
      maxDollarsPerHour: { overwhelminglyPositive: 4, veryPositive: 3, positive: 2, mixed: 1, negative: 0.5 },
    },
  }),
}));
vi.mock('next/navigation', () => ({ redirect: () => { throw new Error('redirect'); } }));

import ScoringPage from './page';
import EstimatesPage from './estimates/page';
import EstimatesLoading from './estimates/loading';

beforeEach(() => {
  countCandidates.mockReset();
  getPreview.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('U19: the Scoring page counts the older games, and shows no card at zero', async () => {
  countCandidates.mockReturnValue(38);
  render(await ScoringPage());
  expect(countCandidates).toHaveBeenCalledWith('user-a');
  expect(screen.getByText('38 older games still use story hours first.')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Preview Automatic' }).getAttribute('href')).toBe('/settings/scoring/estimates');
  cleanup();

  countCandidates.mockReturnValue(0);
  render(await ScoringPage());
  expect(screen.getByRole('heading', { name: 'Deal Scoring' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Preview Automatic' })).toBeNull();
});

it('U20: the Scoring form still renders when the count fails', async () => {
  countCandidates.mockImplementation(() => { throw new Error('database is locked'); });
  render(await ScoringPage());
  expect(screen.getByRole('button', { name: 'Save Scoring Config' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Preview Automatic' })).toBeNull();
});

it('U11: a preview that cannot be read is an error with a retry, not an empty list', async () => {
  getPreview.mockImplementation(() => { throw new Error('database is locked'); });
  render(await EstimatesPage());
  expect(screen.getByRole('alert').textContent).toContain('Could not load the preview. Nothing was changed.');
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  expect(screen.queryByText(/^No older games to update/)).toBeNull();
});

it('U21: loading shows placeholder rows, not the empty state', () => {
  render(<EstimatesLoading />);
  expect(screen.getByRole('status').textContent).toBe('Loading the preview…');
  expect(screen.getAllByTestId('basis-skeleton-row').length).toBeGreaterThan(1);
  expect(screen.queryByText(/^No older games to update/)).toBeNull();
});
