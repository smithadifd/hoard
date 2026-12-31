// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import ValueReceivedChart from './ValueReceivedChart';

vi.mock('recharts', () => ({
  ResponsiveContainer: () => null,
  PieChart: () => null,
  Pie: () => null,
  Cell: () => null,
  Tooltip: () => null,
}));

afterEach(cleanup);

const data = [
  { bucket: 'exceeded', count: 7 },
  { bucket: 'realized', count: 23 },
  { bucket: 'approaching', count: 108 },
  { bucket: 'unrealized', count: 246 },
  { bucket: 'none', count: 51 },
] as const;

function renderChart() {
  render(<ValueReceivedChart data={[...data]} />);
  return screen.getByRole('list');
}

it('shows every bucket label with its count', () => {
  const list = renderChart();
  for (const [label, count] of [
    ['Value Exceeded', 7], ['Value Realized', 23], ['Approaching', 108],
    ['Unrealized', 246], ['No estimate', 51],
  ] as const) {
    const row = within(list).getByText(label).closest('li');
    expect(row).not.toBeNull();
    expect(within(row!).getByText(String(count))).toBeTruthy();
  }
});

// jsdom has no layout; only the responsive classes are checked here.
it.each(['flex-col', 'sm:flex-row'])('uses %s for the donut and list wrapper', (className) => {
  expect(renderChart().parentElement?.classList.contains(className)).toBe(true);
});

it.each(['w-full', 'min-w-0'])('keeps the list readable with %s', (className) => {
  expect(renderChart().classList.contains(className)).toBe(true);
});
