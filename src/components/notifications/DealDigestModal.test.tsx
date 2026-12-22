// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { DealDigestModal } from './DealDigestModal';
import { parseDigestGames } from './parseDigestGames';

afterEach(() => cleanup());

const base = { currentPrice: 3.99, discountPercent: 69, store: 'Steam', storeUrl: 'https://store/x' };

describe('parseDigestGames', () => {
  it('keeps a valid group and detail and drops an unknown group', () => {
    const games = parseDigestGames({
      games: [
        { ...base, gameId: 1, title: 'A', group: 'new', detail: 'New low · was $4.54' },
        { ...base, gameId: 2, title: 'B', group: 'bogus', detail: 7 },
        { ...base, gameId: 3, title: 'C' },
      ],
    });
    expect(games[0]).toMatchObject({ group: 'new', detail: 'New low · was $4.54' });
    expect(games[1]).not.toHaveProperty('group');
    expect(games[1]).not.toHaveProperty('detail');
    expect(games[2]).not.toHaveProperty('group');
  });
});

describe('DealDigestModal', () => {
  it('shows the notification title and the groups in order: new lows, repeats, too-short history', () => {
    render(
      <DealDigestModal
        digest={{
          title: "Today's low prices (3 games)",
          games: [
            { ...base, gameId: 3, title: 'Short', group: 'too-short', detail: 'tracking since Feb 2026' },
            { ...base, gameId: 2, title: 'Again', group: 'repeat', detail: '2nd time near this price, last in Nov 2025' },
            { ...base, gameId: 1, title: 'Fresh', group: 'new', detail: 'New low · was $4.54' },
          ],
        }}
        onClose={() => {}}
      />,
    );
    const body = document.body.textContent ?? '';
    expect(body).toContain("Today's low prices (3 games)");
    expect(body).not.toMatch(/all-time low/i);
    const order = ['New lows', 'Fresh', 'Back at their low', 'Again', 'History too short to judge', 'Short'].map((s) =>
      body.indexOf(s),
    );
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(body).toContain('2nd time near this price, last in Nov 2025');
  });

  it('stays closed with no digest', () => {
    render(<DealDigestModal digest={null} onClose={() => {}} />);
    expect(document.body.textContent).toBe('');
  });
});
