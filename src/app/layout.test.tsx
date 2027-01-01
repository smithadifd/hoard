import { Children, isValidElement, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const { getSession } = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock('@/lib/auth-helpers', () => ({ getSession }));
vi.mock('@/lib/fonts', () => ({ fontClasses: 'test-fonts' }));
vi.mock('@/components/layout/LayoutShell', () => ({ LayoutShell: () => null }));
vi.mock('@/components/layout/PwaProvider', () => ({ PwaProvider: () => null }));
vi.mock('@/components/layout/DemoBanner', () => ({ DemoBanner: () => null }));
vi.mock('@/components/layout/TestModeBanner', () => ({ TestModeBanner: () => null }));

import RootLayout, { metadata } from './layout';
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

it('lists exactly the twelve portrait launch images', () => {
  const apple = metadata.appleWebApp as { startupImage?: { url: string; media: string }[] };
  expect(apple.startupImage?.map((image) => image.url)).toEqual([
    '/splash/launch-750x1334.png',
    '/splash/launch-1242x2208.png',
    '/splash/launch-1125x2436.png',
    '/splash/launch-828x1792.png',
    '/splash/launch-1242x2688.png',
    '/splash/launch-1170x2532.png',
    '/splash/launch-1284x2778.png',
    '/splash/launch-1179x2556.png',
    '/splash/launch-1290x2796.png',
    '/splash/launch-1206x2622.png',
    '/splash/launch-1320x2868.png',
    '/splash/launch-1260x2736.png',
  ]);
});

it('ships a PNG matching every launch media query in pixels', () => {
  const apple = metadata.appleWebApp as { startupImage?: { url: string; media: string }[] };
  expect(apple.startupImage).toBeDefined();
  for (const image of apple.startupImage!) {
    const match = /^\(device-width: (\d+)px\) and \(device-height: (\d+)px\) and \(-webkit-device-pixel-ratio: (\d+)\) and \(orientation: portrait\)$/.exec(image.media);
    expect(match, image.media).not.toBeNull();
    const [, width, height, ratio] = match!;
    const png = readFileSync(join(process.cwd(), 'public', image.url));
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(png.toString('ascii', 12, 16)).toBe('IHDR');
    expect(png.readUInt32BE(16), image.url).toBe(Number(width) * Number(ratio));
    expect(png.readUInt32BE(20), image.url).toBe(Number(height) * Number(ratio));
  }
});

it('emits the Apple-specific capable tag for launch images', () => {
  expect(metadata.other?.['apple-mobile-web-app-capable']).toBe('yes');
});
