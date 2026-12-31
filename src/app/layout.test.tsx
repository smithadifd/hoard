import { Children, isValidElement, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const { getSession } = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock('@/lib/auth-helpers', () => ({ getSession }));
vi.mock('@/lib/fonts', () => ({ fontClasses: 'test-fonts' }));
vi.mock('@/components/layout/LayoutShell', () => ({ LayoutShell: () => null }));
vi.mock('@/components/layout/PwaProvider', () => ({ PwaProvider: () => null }));
vi.mock('@/components/layout/DemoBanner', () => ({ DemoBanner: () => null }));
vi.mock('@/components/layout/TestModeBanner', () => ({ TestModeBanner: () => null }));

import RootLayout from './layout';
import { LayoutShell } from '@/components/layout/LayoutShell';
import { PwaProvider } from '@/components/layout/PwaProvider';

function elements(node: ReactNode): React.ReactElement<{ children?: ReactNode }>[] {
  return Children.toArray(node).flatMap((child) => {
    if (!isValidElement<{ children?: ReactNode }>(child)) return [];
    return [child, ...elements(child.props.children)];
  });
}

beforeEach(() => { vi.clearAllMocks(); });

it('never reads the session in the persistent root layout', async () => {
  await RootLayout({ children: <p>Page</p> });
  expect(getSession).not.toHaveBeenCalled();
});

it('keeps the page directly in PwaProvider without an authenticated shell', async () => {
  const page = <p>Page</p>;
  const tree = elements(await RootLayout({ children: page }));
  expect(tree.some((element) => element.type === LayoutShell)).toBe(false);
  expect(tree.find((element) => element.type === PwaProvider)?.props.children).toBe(page);
});
