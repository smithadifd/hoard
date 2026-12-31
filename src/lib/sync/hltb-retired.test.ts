import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SYNC_SOURCES } from './sources';
import { SUCCESS_RATE_THRESHOLDS, MIN_ATTEMPTS_FOR_ALERT } from './health';
import { syncTriggerSchema } from '../validations';

/**
 * HowLongToBeat is retired as a provider: cached and manually entered story
 * times stay, but nothing fetches, schedules, or monitors HLTB any more.
 */

const SRC = fileURLToPath(new URL('../..', import.meta.url));

function productionFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      out.push(...productionFiles(path));
    } else if (/\.(ts|tsx|mjs|js)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name)) {
      out.push(path);
    }
  }
  return out;
}

describe('retired HowLongToBeat provider', () => {
  it('has no outbound HLTB request or HLTB client import left in production code', () => {
    const offenders = productionFiles(SRC)
      .filter((path) => {
        const text = readFileSync(path, 'utf8');
        return /howlongtobeat\.com/i.test(text) || /from ['"](@\/lib|\.\.?)(\/[\w.-]+)*\/hltb(\/[\w.-]+)?['"]/.test(text);
      })
      .map((path) => relative(SRC, path));
    expect(offenders).toEqual([]);
  });

  it('keeps no proxy rule or caller for a retired HLTB API route', () => {
    const offenders = productionFiles(SRC)
      .filter((path) => {
        const text = readFileSync(path, 'utf8');
        return /\/api\\?\/hltb/.test(text);
      })
      .map((path) => relative(SRC, path));
    expect(offenders).toEqual([]);
  });

  it('lists no HLTB sync source, schedule, manual run or service', () => {
    const hltbSources = SYNC_SOURCES.filter(
      (source) =>
        source.key === 'hltb' ||
        source.taskName === 'hltb-sync' ||
        source.manualRunType === 'hltb' ||
        (source.service as string) === 'hltb',
    );
    expect(hltbSources).toEqual([]);
  });

  it('keeps no HLTB health threshold, so no alert can fire for the retired source', () => {
    expect(Object.keys(SUCCESS_RATE_THRESHOLDS)).not.toContain('hltb');
    expect(Object.keys(MIN_ATTEMPTS_FOR_ALERT)).not.toContain('hltb');
  });

  it('rejects a manual HLTB sync request', () => {
    expect(syncTriggerSchema.safeParse({ type: 'hltb' }).success).toBe(false);
    expect(syncTriggerSchema.safeParse({ type: 'reviews' }).success).toBe(true);
  });
});
