// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DrainStatusCard } from './DrainStatusCard';
import type { DrainProgress, DrainStage, DrainStageProgress } from '@/lib/onboarding/types';

const STAGES: DrainStage[] = ['steam-playtime', 'price-history', 'metadata', 'reviews'];

function makeProgress(stage: DrainStage, processed: number, total: number): DrainProgress {
  const stages = Object.fromEntries(
    STAGES.map((s) => [s, { stage: s, processed: 0, total: 0, succeeded: 0, apiCalls: 0 }]),
  ) as Record<DrainStage, DrainStageProgress>;
  stages[stage] = { stage, processed, total, succeeded: 0, apiCalls: processed };
  return {
    stage,
    stages,
    plannedStages: STAGES,
    running: true,
    paused: false,
    pauseReason: null,
    pausedUntil: null,
    mode: 'full',
    overallProcessed: processed,
    overallTotal: total,
    startedAt: '2026-12-22T00:00:00.000Z',
    completedAt: null,
  };
}

beforeEach(() => {
  // Keep the initial snapshot on screen: the poll never answers.
  vi.stubGlobal('fetch', vi.fn(() => new Promise<never>(() => undefined)));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('DrainStatusCard', () => {
  it('names the Steam reviewer hours stage and its progress while it runs', () => {
    render(<DrainStatusCard initial={makeProgress('steam-playtime', 12, 50)} />);

    expect(screen.getByText('Steam reviewer hours')).toBeTruthy();
    expect(screen.getByText('12 / 50')).toBeTruthy();
  });
});
