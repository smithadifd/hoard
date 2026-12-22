// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

function stage(name: DrainStage, processed: number, total: number): DrainStageProgress {
  return { stage: name, processed, total, apiCalls: processed };
}

const progress: DrainProgress = {
  stage: 'steam-playtime',
  stages: {
    'price-history': stage('price-history', 10, 10),
    metadata: stage('metadata', 10, 10),
    hltb: stage('hltb', 10, 10),
    reviews: stage('reviews', 10, 10),
    'steam-playtime': stage('steam-playtime', 3, 8),
  },
  running: true,
  paused: false,
  pauseReason: null,
  pausedUntil: null,
  mode: 'full',
  overallProcessed: 43,
  overallTotal: 48,
  startedAt: '2026-12-22T00:00:00.000Z',
  completedAt: null,
};

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ data: progress }) })));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Step6DrainProgress', () => {
  it('shows the Steam reviewer hours stage after the four earlier stages', async () => {
    render(<Step6DrainProgress {...props} />);

    const row = await screen.findByText('Reviewer hours (Steam)');
    expect(row).toBeTruthy();
    expect(screen.getByText('3/8')).toBeTruthy();

    const labels = ['Prices', 'Metadata', 'Play-time (HLTB)', 'Reviews', 'Reviewer hours (Steam)'];
    const rendered = labels.map((label) => screen.getByText(label));
    for (let i = 1; i < rendered.length; i++) {
      // DOCUMENT_POSITION_FOLLOWING: each label comes after the previous one.
      expect(rendered[i - 1].compareDocumentPosition(rendered[i]) & 4).toBe(4);
    }
  });
});
