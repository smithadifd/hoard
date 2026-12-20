import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// health.ts and the scheduler import the DB, Discord and notification layers;
// none of them run here, so stub them out.
vi.mock('../db/queries', () => ({ getRecentSyncStats: vi.fn(), getSyncLogsSince: vi.fn() }));
vi.mock('../discord/client', () => ({ getDiscordClient: vi.fn() }));
vi.mock('../notifications/dispatch', () => ({ emitNotification: vi.fn() }));

import { taskToSource } from './index';
import { SUCCESS_RATE_THRESHOLDS } from '../sync/health';

/**
 * The success-rate alert looks a threshold up by the task's `sync_log` source. A
 * task that is missing from the scheduler's name map is looked up under its raw
 * task name, finds no threshold, and the alert is skipped without a trace. The
 * steam-playtime task sat in that state, so its threshold never fired.
 */
describe('success-rate alert wiring', () => {
  const instrumentation = readFileSync(join(__dirname, '../../instrumentation.ts'), 'utf8');
  const registeredTasks = [...instrumentation.matchAll(/registerTask\(\s*'([^']+)'/g)].map((m) => m[1]);
  const reachableSources = new Set(registeredTasks.map(taskToSource));

  it('finds the tasks registered on boot', () => {
    // Guards the regex above: if instrumentation.ts changes shape, fail loudly
    // here instead of letting the wiring check pass on an empty list.
    expect(registeredTasks).toContain('review-enrichment');
    expect(registeredTasks).toContain('steam-playtime');
  });

  it.each(Object.keys(SUCCESS_RATE_THRESHOLDS))('has a registered task whose run is checked against the %s threshold', (source) => {
    expect(reachableSources.has(source)).toBe(true);
  });
});
