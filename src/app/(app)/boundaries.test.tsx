// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type NotFoundScreen from './not-found';
import type ErrorScreen from './error';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
// Load inside each test so removing a boundary fails its recovery behavior.

it('offers a dashboard link from the app not-found screen', async () => {
  const { default: NotFound } = await vi.importActual<{ default: typeof NotFoundScreen }>('./not-found');
  render(<NotFound />);
  expect(screen.getByRole('heading', { name: 'Page not found' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Back to dashboard' }).getAttribute('href')).toBe('/');
});

it('retries a failed page from the app error screen', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const { default: AppError } = await vi.importActual<{ default: typeof ErrorScreen }>('./error');
  const reset = vi.fn();
  render(<AppError error={new Error('Test render failed')} reset={reset} />);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(reset).toHaveBeenCalledOnce();
});
