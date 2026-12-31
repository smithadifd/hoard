// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useScrollRestoration } from './useScrollRestoration';
import { SCROLL_CONTAINER_ID, __resetScrollRestorationTracking } from './scrollRestorationTracking';

vi.mock('next/navigation', () => ({ usePathname: () => '/library' }));

function List() {
  useScrollRestoration();
  return <ul data-testid="list"><li>A game</li></ul>;
}

function Page({ loading }: { loading: boolean }) {
  return <main id={SCROLL_CONTAINER_ID}>{loading ? <p>Loading</p> : <List />}</main>;
}

beforeEach(() => {
  sessionStorage.clear();
  __resetScrollRestorationTracking();
});
afterEach(cleanup);

it('saves the old list position before a loading placeholder clamps it', () => {
  const view = render(<Page loading={false} />);
  const container = document.getElementById(SCROLL_CONTAINER_ID)!;
  Object.defineProperty(container, 'scrollTop', {
    configurable: true,
    get: () => container.querySelector('ul') ? 500 : 0,
  });

  view.rerender(<Page loading />);

  expect(sessionStorage.getItem('scroll:/library')).toBe('500');
});
