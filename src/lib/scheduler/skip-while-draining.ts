import type { SyncResult } from '../sync/types';

/**
 * Wraps a cron callback so it short-circuits while the onboarding drain is
 * running — keeps the drain from racing with scheduled enrichment for the same
 * upstream APIs.
 *
 * The task's result must be passed through: the scheduler reads `result.stats`
 * to evaluate sync health, so dropping it silences every threshold alert.
 */
export function skipWhileDraining(
  isDraining: () => boolean,
  name: string,
  task: () => Promise<SyncResult | void>,
): () => Promise<SyncResult | void> {
  return async () => {
    if (isDraining()) {
      console.log(`[Scheduler] ${name} skipped — onboarding drain in progress`);
      return;
    }
    return await task();
  };
}
