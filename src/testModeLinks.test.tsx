// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { ITADOverviewCard } from './components/games/ITADOverviewCard';
import { DealDigestModal } from './components/notifications/DealDigestModal';

beforeEach(() => vi.stubEnv('NEXT_PUBLIC_HOARD_TEST_MODE', 'true'));
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('offline test-build price links', () => {
  it('the price card shows its destinations without linking out', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: {
      current: { price: { amount: 5 }, shop: { name: 'Fixture Store' }, url: 'https://store.fixture.invalid/deal' },
      urls: { game: 'https://prices.fixture.invalid/game' },
    } })));
    const { container } = render(<ITADOverviewCard gameId={1} />);
    await screen.findByText('View all prices on IsThereAnyDeal');
    expect(screen.getByText('Fixture Store')).toBeTruthy();
    expect(container.querySelector('a[href^="http"]')).toBeNull();
  });

  it('the deal digest offers no store link', () => {
    render(<DealDigestModal onClose={() => {}} digest={{ title: 'Low prices', games: [{
      gameId: 1, title: 'Lantern Circuit', currentPrice: 5, discountPercent: 50, store: 'Fixture Store',
      storeUrl: 'https://store.fixture.invalid/deal',
    }] }} />);
    expect(screen.getByText('Lantern Circuit')).toBeTruthy();
    expect(document.querySelector('a[href^="http"]')).toBeNull();
  });
});
