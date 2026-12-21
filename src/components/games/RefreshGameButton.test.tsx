// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { RefreshGameButton } from './RefreshGameButton';
const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
it('reports only Steam results after refresh', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: { reviews: 'updated', playtime: 'updated' } })));
  render(<RefreshGameButton gameId={1} />);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh from Steam' })); });
  expect(screen.getByText('reviews updated · playtime updated')).toBeTruthy();
  expect(refresh).toHaveBeenCalledOnce();
});
