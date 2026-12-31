// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { NotificationBell } from './NotificationBell';

vi.mock('./NotificationPanel', () => ({ NotificationPanel: () => null }));
vi.mock('@/components/notifications/DealDigestModal', () => ({ DealDigestModal: () => null }));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each([[1, '1'], [12, '12'], [150, '99+']] as const)(
  'places the %s unread badge above and away from the icon', async (count, displayed) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: { count } })));
    await act(async () => { render(<NotificationBell />); });
    const badge = screen.getByText(displayed);
    expect(badge.classList.contains('z-10')).toBe(true);
    expect(badge.classList.contains('-top-1')).toBe(true);
    expect(badge.classList.contains('left-5')).toBe(true);
    expect(badge.classList.contains('top-1.5')).toBe(false);
    expect(badge.classList.contains('right-1.5')).toBe(false);
    expect(screen.getByRole('button', { name: `Notifications (${count} unread)` })).toBeTruthy();
  },
);

it('shows no badge when there are no unread notifications', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: { count: 0 } })));
  await act(async () => { render(<NotificationBell />); });
  expect(screen.getByRole('button', { name: 'Notifications' }).querySelector('span')).toBeNull();
});
