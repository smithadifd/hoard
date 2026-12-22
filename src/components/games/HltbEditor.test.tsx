// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HltbEditor } from './HltbEditor';

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockResolvedValue(Response.json({ data: { message: 'Updated' } }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function click(name: string) {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
}

describe('story time editor', () => {
  it('identifies cached and manual estimates without fetching on open or cancel', async () => {
    const { unmount } = render(<HltbEditor gameId={1} hltbMain={8} hltbMainExtra={12} hltbCompletionist={20} />);
    expect(screen.getByText('Cached HLTB')).toBeTruthy();
    expect(screen.getByText('12h main + extras')).toBeTruthy();
    expect(screen.getByText('20h completionist')).toBeTruthy();
    await click('Edit story times');
    expect((screen.getByLabelText('Main story') as HTMLInputElement).value).toBe('8');
    expect((screen.getByLabelText('Main + extras') as HTMLInputElement).value).toBe('12');
    expect((screen.getByLabelText('Completionist') as HTMLInputElement).value).toBe('20');
    await click('Cancel');
    expect(fetchMock).not.toHaveBeenCalled();
    unmount();
    render(<HltbEditor gameId={1} hltbMain={8} hltbManual />);
    expect(screen.getByText('Manually entered')).toBeTruthy();
  });

  it('offers manual entry for unknown times and saves three distinct fields', async () => {
    render(<HltbEditor gameId={1} />);
    expect(screen.getByText('Story time unknown. Enter hours manually.')).toBeTruthy();
    await click('Enter story times');
    expect(fetchMock).not.toHaveBeenCalled();
    for (const [label, value] of [['Main story', '8.25'], ['Main + extras', '12'], ['Completionist', '20']]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    await click('Save story times');
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/games/1', expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ hltbMain: 8.25, hltbMainExtra: 12, hltbCompletionist: 20 }),
    }));
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('keeps extras-only records editable and only clears on explicit request', async () => {
    render(<HltbEditor gameId={1} hltbMainExtra={12} hltbCompletionist={20} hltbManual />);
    expect(screen.queryByText('Excluded from HLTB sync')).toBeNull();
    await click('Edit story times');
    await click('Clear story times');
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/games/1', expect.objectContaining({
      body: JSON.stringify({ hltbMain: null, hltbMainExtra: null, hltbCompletionist: null }),
    }));
  });

  it.each([false, true])('offers no scheduled-sync control for an unknown time (excluded before=%s)', async (excluded) => {
    render(<HltbEditor gameId={1} hltbManual={excluded} />);
    expect(screen.getByText('Story time unknown. Enter hours manually.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /sync|exclude/i })).toBeNull();
    await click('Enter story times');
    expect(screen.queryByText(/scheduled|HLTB sync/i)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the editor open and does not reload after a demo denial', async () => {
    fetchMock.mockResolvedValue(Response.json({ error: 'This action is disabled in demo mode.' }, { status: 403 }));
    render(<HltbEditor gameId={1} hltbMain={8} />);
    await click('Edit story times');
    await click('Save story times');
    expect(screen.getByRole('alert').textContent).toBe('This action is disabled in demo mode.');
    expect((screen.getByLabelText('Main story') as HTMLInputElement).value).toBe('8');
    expect(refresh).not.toHaveBeenCalled();
  });
});
