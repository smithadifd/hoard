/**
 * Drain plan: which enrichment stages each onboarding mode runs, in what
 * order, how far each may go, and how the result is described.
 *
 * Pure and dependency-free so the wizard (client) and the orchestrator
 * (server) read the same plan.
 *
 * Steam reviewer hours go first in both Full and Lite: they need only the
 * Steam import, so a missing, failing or rate-limited IsThereAnyDeal key can
 * never hold them back, and the first medians land within seconds instead of
 * after the price and metadata passes over the whole library.
 */

import type { DrainMode, DrainStage } from './types';

/** Every stage, in run order. */
export const DRAIN_STAGE_ORDER: readonly DrainStage[] = ['steam-playtime', 'price-history', 'metadata', 'reviews'];

export const DRAIN_STAGES_BY_MODE: Record<DrainMode, readonly DrainStage[]> = {
  full: ['steam-playtime', 'price-history', 'metadata', 'reviews'],
  lite: ['steam-playtime', 'price-history', 'metadata'],
  // Cron only defers everything, Steam reviewer hours included, to the nightly jobs.
  'cron-only': [],
};

/** Stages that call IsThereAnyDeal and so need its key. */
const ITAD_STAGES: ReadonlySet<DrainStage> = new Set<DrainStage>(['price-history']);

export function stageNeedsItad(stage: DrainStage): boolean {
  return ITAD_STAGES.has(stage);
}

/**
 * The stages a drain in `mode` will run. Without an IsThereAnyDeal key the
 * price stage is left out rather than attempted, so prices are never implied.
 */
export function planDrainStages(mode: DrainMode, options: { itadAvailable: boolean }): DrainStage[] {
  return DRAIN_STAGES_BY_MODE[mode].filter((stage) => options.itadAvailable || !stageNeedsItad(stage));
}

/**
 * Games each stage may attempt in one drain. A stage stops once its running
 * attempt count reaches the budget; the nightly jobs take the rest.
 */
export const DRAIN_STAGE_BUDGETS: Record<DrainStage, number> = {
  'steam-playtime': 500, // up to ~1000 Steam calls (at most 2 review pages per game)
  'price-history': 3000,
  metadata: 750, // ~1500 Steam calls (2 per game)
  reviews: 500, // ~1000 Steam calls (2 per game)
};

/** Rough per-game cost of each stage, for the wizard's estimates. */
const STAGE_COST: Record<DrainStage, { seconds: number; calls: number }> = {
  'steam-playtime': { seconds: 3, calls: 2 },
  'price-history': { seconds: 1, calls: 1 },
  metadata: { seconds: 3, calls: 2 },
  reviews: { seconds: 3, calls: 2 },
};

/** Sticker-shock estimate for a drain over `librarySize` games; not a promise. */
export function estimateDrain(
  mode: DrainMode,
  librarySize: number,
  options: { itadAvailable: boolean },
): { seconds: number; calls: number } {
  let seconds = 0;
  let calls = 0;
  for (const stage of planDrainStages(mode, options)) {
    const games = Math.min(Math.max(0, librarySize), DRAIN_STAGE_BUDGETS[stage]);
    seconds += games * STAGE_COST[stage].seconds;
    calls += games * STAGE_COST[stage].calls;
  }
  return { seconds, calls };
}

const RESULT_NOUNS: Record<DrainStage, string> = {
  'steam-playtime': 'Steam reviewer hours',
  'price-history': 'price history',
  metadata: 'metadata',
  reviews: 'review scores',
};

/**
 * What a finished drain worked on, e.g. "Steam reviewer hours and metadata".
 * Names only the stages that ran, so a drain without prices never claims them.
 */
export function describeDrainStages(stages: readonly DrainStage[]): string {
  const nouns = stages.map((stage) => RESULT_NOUNS[stage]);
  if (nouns.length === 0) return 'nothing';
  if (nouns.length === 1) return nouns[0];
  return `${nouns.slice(0, -1).join(', ')} and ${nouns[nouns.length - 1]}`;
}
