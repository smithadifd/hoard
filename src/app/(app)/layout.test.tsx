import { beforeEach, expect, it, vi } from 'vitest';

const { getSession, redirect } = vi.hoisted(() => ({
  getSession: vi.fn(),
  redirect: vi.fn(() => { throw new Error('sign-in redirect'); }),
}));
vi.mock('@/lib/auth-helpers', () => ({ getSession }));
vi.mock('next/navigation', () => ({ redirect }));
vi.mock('@/components/layout/LayoutShell', () => ({ LayoutShell: () => null }));

import { LayoutShell } from '@/components/layout/LayoutShell';

beforeEach(() => { vi.clearAllMocks(); });
// Load inside each test so a missing route layout fails the behavior it guards.

it.each([null, { user: null }])('redirects to sign-in when the session has no user: %j', async (session) => {
  getSession.mockResolvedValue(session);
  const { default: AppLayout } = await import('./layout');
  await expect(AppLayout({ children: <p>Private page</p> })).rejects.toThrow('sign-in redirect');
  expect(redirect).toHaveBeenCalledWith('/login');
});

it('passes the signed-in identity and page to LayoutShell on the first render', async () => {
  getSession.mockResolvedValue({ user: { name: 'Test Player', email: 'player@example.test' } });
  const { default: AppLayout } = await import('./layout');
  const page = <p>Private page</p>;
  const tree = await AppLayout({ children: page });
  expect(tree.type).toBe(LayoutShell);
  expect(tree.props.user).toEqual({ name: 'Test Player', email: 'player@example.test' });
  expect(tree.props.children).toBe(page);
  expect(redirect).not.toHaveBeenCalled();
});
