// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PwaProvider } from './PwaProvider';

const { received } = vi.hoisted(() => ({ received: [] as Record<string, unknown>[] }));

vi.mock('@serwist/turbopack/react', () => ({
  SerwistProvider: ({ children, ...options }: { children: React.ReactNode }) => {
    received.push(options);
    return <>{children}</>;
  },
}));

afterEach(() => { cleanup(); received.length = 0; });

it('registers the worker with cacheOnNavigation and reloadOnOnline both off', () => {
  render(<PwaProvider><p>page content</p></PwaProvider>);
  expect(screen.getByText('page content')).toBeTruthy();
  // The library turns cacheOnNavigation on when it is left out, so it has to be exactly false.
  // The library turns reloadOnOnline on when it is left out, then reloads the page on every reconnect.
  expect(received).toStrictEqual([{ swUrl: '/serwist/sw.js', cacheOnNavigation: false, reloadOnOnline: false }]);
});
