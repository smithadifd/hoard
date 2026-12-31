// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';

afterEach(cleanup);
// Import each boundary inside its test so a missing file fails only that boundary's test.

it('shows a loading status when changing sections', async () => {
  const path = './loading';
  const { default: Loading } = await import(/* @vite-ignore */ path);
  render(<Loading />);
  expect(screen.getByRole('status').textContent).toContain('Loading the page…');
});

it('shows a loading status when changing settings tabs', async () => {
  const path = './settings/loading';
  const { default: Loading } = await import(/* @vite-ignore */ path);
  render(<Loading />);
  expect(screen.getByRole('status').textContent).toContain('Loading the page…');
});

it('shows a loading status when changing library pages', async () => {
  const path = './library/loading';
  const { default: Loading } = await import(/* @vite-ignore */ path);
  render(<Loading />);
  expect(screen.getByRole('status').textContent).toContain('Loading the page…');
});
