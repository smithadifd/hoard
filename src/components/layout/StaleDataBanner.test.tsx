// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { StaleDataBanner } from './StaleDataBanner';

const now = '2026-12-20T12:00:00Z';
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('shows persistent playtime warnings from the authenticated source and keeps them across read failures until observed recovery', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(now));
  let warning: { affected: number; message: string; nextStep: string } | null = {
    affected: 3, message: '3 wishlist games need a usable Steam playtime sample.', nextStep: 'Refresh from Steam; cached hours are kept.',
  };
  let unavailable = false;
  const fetchMock = vi.fn(async (path: string) => {
    if (path === '/api/health') return new Response(JSON.stringify({ checks: { lastSyncs: Object.fromEntries(['steam_library', 'steam_wishlist', 'itad_prices', 'metadata_refresh', 'backup'].map(source => [source, now])) } }));
    if (unavailable) return new Response('{}', { status: 503 });
    return new Response(JSON.stringify({ data: { sources: [{ source: 'steam_playtime', playtime: { warning } }] } }));
  });
  vi.stubGlobal('fetch', fetchMock);
  await act(async () => { render(<StaleDataBanner />); });
  expect(screen.getByRole('status').textContent).toContain('3 wishlist games');
  expect(screen.getByRole('link').getAttribute('href')).toBe('/settings/system');
  expect(fetchMock).toHaveBeenCalledWith('/api/sync/sources');
  expect(screen.queryByText(/syncs? (is|are) overdue/)).toBeNull();
  unavailable = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(screen.getByRole('status').textContent).toContain('cached hours are kept');
  unavailable = false;
  warning = null;
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(screen.queryByRole('status')).toBeNull();
});

it('does not call a retired HLTB sync overdue when it has never run', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(now));
  const fetchMock = vi.fn(async (path: string) => {
    if (path === '/api/health') return new Response(JSON.stringify({ checks: { lastSyncs: Object.fromEntries(['steam_library', 'steam_wishlist', 'itad_prices', 'metadata_refresh', 'backup'].map(source => [source, now])) } }));
    return new Response(JSON.stringify({ data: { sources: [] } }));
  });
  vi.stubGlobal('fetch', fetchMock);
  await act(async () => { render(<StaleDataBanner />); });
  expect(screen.queryByText(/overdue/)).toBeNull();
  expect(screen.queryByText(/HLTB/)).toBeNull();
});
