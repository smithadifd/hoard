// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PropsWithChildren } from 'react';
import { SourceHealthCard } from './SourceHealthCard';
import { SystemTopStatus } from './SystemTopStatus';
import type { SourceEntry } from '@/lib/sync/api-types';

vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: PropsWithChildren) => <>{children}</>,
  AreaChart: ({ children }: PropsWithChildren) => <svg>{children}</svg>,
  Area: () => null,
  YAxis: () => null,
}));
afterEach(cleanup);

const source: SourceEntry = {
  source: 'steam_playtime', label: 'Steam Playtime', description: '', service: 'steam',
  supportsManualRun: false, manualRunType: null, task: null, health: 'degraded', threshold: 0.3,
  minAttempts: 0, recentStats: [{ startedAt: '2026-12-20T12:00:00Z', status: 'success', itemsProcessed: 0, itemsAttempted: 2, itemsFailed: 0, apiCalls: 2 }],
  lastRun: null, apiCalls24h: 2,
  playtime: {
    state: 'stale', lastSampleAt: null,
    collections: [{ collection: 'Wishlist', eligible: 4, covered: 1, pending: 3, smallSamples: 2, fetchFailures: 1, due: 3, zeroYield: 1, lastSampleAt: null }],
    warning: { affected: 2, message: '2 wishlist games need a usable Steam playtime sample.', nextStep: 'Use Refresh from Steam. Cached hours are kept.' },
  },
};

describe('Steam playtime settings surface', () => {
  it('shows actual coverage, unknown sample history, separate failures and a next step rather than treating a successful skip as a sample', () => {
    render(<SourceHealthCard source={source} onOpen={() => undefined} onRunComplete={() => undefined} />);
    expect(screen.getByText('Wishlist: 1/4 covered')).toBeTruthy();
    expect(screen.getByText('Last real sample: unknown')).toBeTruthy();
    expect(screen.getByText(/3 pending · 2 small samples · 1 fetch failures/)).toBeTruthy();
    expect(screen.getByText('Sample yield: 0% over 2')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('Refresh from Steam');
    expect(screen.getByText(/Automatic sampling: wishlist first, then owned games/)).toBeTruthy();
    expect(screen.getByText('Sampling stalled')).toBeTruthy();
  });

  it('surfaces the persistent warning in overall system status', () => {
    render(<SystemTopStatus sources={[source]} apiCallsByService7d={{ steam: 2, itad: 0 }} loadedAtMs={Date.parse('2026-12-20T12:00:00Z')} />);
    expect(screen.getByText('Some sources degraded')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('2 wishlist games');
    expect(screen.getByText('Steam')).toBeTruthy();
    expect(screen.getByText('ITAD')).toBeTruthy();
    expect(screen.queryByText('HLTB')).toBeNull();
  });
});
