// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TriageHltbEditor } from './TriageHltbEditor';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue(Response.json({ data: { message: 'Updated' } }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe.each([['compact', true], ['mobile', false]] as const)('triage story times (%s)', (_layout, compact) => {
  it.each([false, true])('edits manually without lookup or losing other durations (cached=%s)', async (cached) => {
    const onSaved = vi.fn();
    render(<TriageHltbEditor gameId={1} hltbMainExtra={cached ? 12 : undefined} hltbCompletionist={cached ? 20 : undefined} onSaved={onSaved} compact={compact} />);
    expect(screen.queryByRole('button', { name: /Search/ })).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: cached ? 'Edit story times' : 'Enter story times' })); });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((screen.getByLabelText('Main + extras') as HTMLInputElement).value).toBe(cached ? '12' : '');
    expect((screen.getByLabelText('Completionist') as HTMLInputElement).value).toBe(cached ? '20' : '');
    fireEvent.change(screen.getByLabelText('Main story'), { target: { value: '6.5' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save story times' })); });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/games/1', expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ hltbMain: 6.5, hltbMainExtra: cached ? 12 : null, hltbCompletionist: cached ? 20 : null }),
    }));
    expect(onSaved).toHaveBeenCalledOnce();
  });
});
