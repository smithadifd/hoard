import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PAGE_READS } from '@/lib/pageCheck';
import { DASHBOARD_READS } from './dashboard';
import { LIBRARY_READS } from './library';

const APP = join(process.cwd(), 'src/app');

/** The values (not types) a file imports from src/lib, by module. */
function libImports(source: string): Record<string, string[]> {
  const found: Record<string, string[]> = {};
  for (const [, names, path] of source.matchAll(/^import (?!type\b)([^;]*?) from '(@\/lib\/[^']+)';/gm)) {
    found[path] =names.replace(/[{}]/g, '').split(',').map((name) => name.trim()).filter(Boolean).sort();
  }
  return found;
}

// A read made in the page itself is one the check after a deploy never times.
// If this fails, move the read into src/lib/pageReads.
describe('the pages read the database only through their shared list', () => {
  it('front page', () => {
    expect(libImports(readFileSync(join(APP, 'page.tsx'), 'utf8'))).toEqual({
      '@/lib/auth-helpers': ['getSession'],
      // The onboarding step before the reads, which can write.
      '@/lib/db/queries': ['getUserGameCount'],
      '@/lib/onboarding/state': ['getOnboardingState', 'updateOnboardingState'],
      '@/lib/pageReads/dashboard': ['readDashboard'],
    });
  });

  it('library', () => {
    const source = readFileSync(join(APP, 'library/page.tsx'), 'utf8');
    expect(libImports(source)).toEqual({
      '@/lib/auth-helpers': ['getSession'],
      '@/lib/pageReads/library': ['LIBRARY_PAGE_SIZE', 'LIBRARY_READS', 'libraryFilters'],
    });
    const used = [...source.matchAll(/LIBRARY_READS\.(\w+)\(/g)].map(([, name]) => name);
    expect(used.sort()).toEqual(Object.keys(LIBRARY_READS).sort());
  });
});

it('the check runs every read of both lists, in the order the pages run them', () => {
  expect(PAGE_READS.map(([name]) => name)).toEqual([
    ...Object.keys(DASHBOARD_READS).map((name) => `dashboard.${name}`),
    ...Object.keys(LIBRARY_READS).map((name) => `library.${name}`),
  ]);
});
