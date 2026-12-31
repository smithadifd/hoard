// @vitest-environment jsdom
import { createContext, useContext, type ComponentProps } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Sidebar } from './Sidebar';

const navigation = vi.hoisted(() => ({ pathname: '/', pending: null as string | null }));
vi.mock('next/navigation', () => ({ usePathname: () => navigation.pathname }));
vi.mock('next/link', () => {
  const PendingContext = createContext(false);
  return {
    default: ({ href, children, onClick, ...props }: ComponentProps<'a'>) => (
      <PendingContext.Provider value={href === navigation.pending}>
        <a {...props} href={href} onClick={(event) => { event.preventDefault(); onClick?.(event); }}>{children}</a>
      </PendingContext.Provider>
    ),
    useLinkStatus: () => ({ pending: useContext(PendingContext) }),
  };
});

beforeEach(() => {
  navigation.pathname = '/';
  navigation.pending = null;
  localStorage.clear();
  vi.stubGlobal('matchMedia', vi.fn(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function mobileNav() { return screen.getAllByRole('navigation')[1]; }
function openMore() { fireEvent.click(screen.getByRole('button', { name: 'More navigation options' })); }
function expectActiveStyle(element: HTMLElement) {
  expect(element.className.split(/\s+/).some((name) => name.startsWith('active:'))).toBe(true);
}

it('shows a pending dot only inside the pending bottom tab and none when idle', () => {
  const view = render(<Sidebar />);
  expect(screen.queryByTestId('nav-pending')).toBeNull();
  navigation.pending = '/library';
  view.rerender(<Sidebar />);
  const nav = within(mobileNav());
  const dot = nav.getByTestId('nav-pending');
  expect(dot.closest('a')).toBe(nav.getByRole('link', { name: 'Library' }));
  expect(dot.getAttribute('aria-hidden')).toBe('true');
  expect(dot.className).toContain('absolute');
  expect(dot.className).toContain('motion-safe:animate-pulse');
  expect(nav.getAllByTestId('nav-pending')).toHaveLength(1);
  navigation.pending = null;
  view.rerender(<Sidebar />);
  expect(screen.queryByTestId('nav-pending')).toBeNull();
});

it('shows a pending dot inside the matching desktop list link', () => {
  navigation.pending = '/deals';
  render(<Sidebar />);
  const nav = within(screen.getAllByRole('navigation')[0]);
  expect(nav.getByTestId('nav-pending').closest('a')).toBe(nav.getByRole('link', { name: 'Recent Deals' }));
  expect(nav.getAllByTestId('nav-pending')).toHaveLength(1);
});

it('keeps another-page tap open and shows its pending dot inside the More sheet link', () => {
  const view = render(<Sidebar />);
  openMore();
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('link', { name: 'Settings' }));
  expect(screen.getByRole('dialog')).toBeTruthy();
  navigation.pending = '/settings';
  view.rerender(<Sidebar />);
  const sheet = within(screen.getByRole('dialog'));
  expect(sheet.getByTestId('nav-pending').closest('a')).toBe(sheet.getByRole('link', { name: 'Settings' }));
  expect(sheet.getAllByTestId('nav-pending')).toHaveLength(1);
});

it('closes on pathname change and stays closed when returning to an earlier address', () => {
  const view = render(<Sidebar />);
  openMore();
  navigation.pathname = '/settings';
  view.rerender(<Sidebar />);
  expect(screen.queryByRole('dialog')).toBeNull();
  navigation.pathname = '/';
  view.rerender(<Sidebar />);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('closes immediately when tapping the current address', () => {
  navigation.pathname = '/settings';
  render(<Sidebar />);
  openMore();
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('link', { name: 'Settings' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps close button, backdrop and Escape dismissal working', () => {
  render(<Sidebar />);
  openMore();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  openMore();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  openMore();
  fireEvent.click(screen.getByRole('dialog').previousElementSibling!);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('gives bottom tabs, More, desktop links and sheet links press feedback', () => {
  render(<Sidebar />);
  within(mobileNav()).getAllByRole('link').forEach(expectActiveStyle);
  expectActiveStyle(screen.getByRole('button', { name: 'More navigation options' }));
  within(screen.getAllByRole('navigation')[0]).getAllByRole('link').forEach(expectActiveStyle);
  openMore();
  within(screen.getByRole('dialog')).getAllByRole('link').forEach(expectActiveStyle);
});
