// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Step6DrainProgress } from './Step6DrainProgress';
import type { StepProps } from '../OnboardingWizard';
import type { DrainProgress, DrainStage, DrainStageProgress } from '@/lib/onboarding/types';

const props: StepProps = {
  step: 6,
  totalSteps: 7,
  shared: {} as StepProps['shared'],
  setShared: () => undefined,
  onNext: () => undefined,
  onBack: () => undefined,
};

function stage(name: DrainStage, processed: number, total: number, succeeded = 0): DrainStageProgress {
  return { stage: name, processed, total, succeeded, apiCalls: processed };
}

const running: DrainProgress = {
  stage: 'reviews',
  stages: {
    'steam-playtime': stage('steam-playtime', 8, 8, 5),
    'price-history': stage('price-history', 10, 10),
    metadata: stage('metadata', 10, 10),
    reviews: stage('reviews', 3, 8),
  },
  plannedStages: ['steam-playtime', 'price-history', 'metadata', 'reviews'],
  running: true,
  paused: false,
  pauseReason: null,
  pausedUntil: null,
  mode: 'full',
  overallProcessed: 31,
  overallTotal: 36,
  startedAt: '2026-12-22T00:00:00.000Z',
  completedAt: null,
};

function serve(progress: DrainProgress) {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ data: progress }) })));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Step6DrainProgress', () => {
  it('lists Steam reviewer hours first, with the medians found so far', async () => {
    serve(running);
    render(<Step6DrainProgress {...props} />);

    expect(await screen.findByText('Reviewer hours (Steam)')).toBeTruthy();
    expect(screen.getByText('5 reviewer medians found')).toBeTruthy();
    expect(screen.getByText('3/8')).toBeTruthy();

    const labels = ['Reviewer hours (Steam)', 'Prices', 'Metadata', 'Reviews'];
    const rendered = labels.map((label) => screen.getByText(label));
    for (let i = 1; i < rendered.length; i++) {
      // DOCUMENT_POSITION_FOLLOWING: each label comes after the previous one.
      expect(rendered[i - 1].compareDocumentPosition(rendered[i]) & 4).toBe(4);
    }
    expect(screen.queryByText(/HLTB/)).toBeNull();
    expect(screen.queryByText(/Prices are skipped/)).toBeNull();
  });

  it('says prices are skipped when the running drain has no IsThereAnyDeal key', async () => {
    serve({
      ...running,
      stage: 'steam-playtime',
      mode: 'lite',
      stages: { ...running.stages, 'steam-playtime': stage('steam-playtime', 1, 50, 1), 'price-history': stage('price-history', 0, 0), metadata: stage('metadata', 0, 0), reviews: stage('reviews', 0, 0) },
      plannedStages: ['steam-playtime', 'metadata'],
    });
    render(<Step6DrainProgress {...props} />);

    expect(await screen.findByText('1 reviewer medians found')).toBeTruthy();
    expect(screen.getByText(/Prices are skipped: no IsThereAnyDeal key is set/)).toBeTruthy();
    expect(screen.queryByText('Prices')).toBeNull();
  });

  it('shows a drain cut short by a restart as stopped, not as still running or cancelled', async () => {
    serve({
      ...running,
      stage: null,
      stages: {
        'steam-playtime': stage('steam-playtime', 0, 0),
        'price-history': stage('price-history', 0, 0),
        metadata: stage('metadata', 0, 0),
        reviews: stage('reviews', 0, 0),
      },
      plannedStages: [],
      running: false,
      paused: true,
      pauseReason: 'interrupted',
      overallProcessed: 0,
      overallTotal: 0,
    });
    render(<Step6DrainProgress {...props} />);

    expect(await screen.findByText('Drain stopped')).toBeTruthy();
    expect(screen.getByText(/server restarted/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Finish setup anyway' })).toBeTruthy();
    expect(screen.queryByText(/Spinning up/)).toBeNull();
    expect(screen.queryByText('You cancelled the drain')).toBeNull();
  });
});
