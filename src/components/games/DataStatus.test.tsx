// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MissReason } from '@/lib/sync/price-check-reasons';
import { DataStatus } from './DataStatus';

const NOT_FOLLOWED = 'Not on your wishlist or watchlist, so prices are not checked daily.';
const NEVER_PRICED = 'Checked daily, but no price found yet.';
const ANY_NOTE = /checked daily/i;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-06-20T12:00:00Z'));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function show(props: {
  followed?: boolean;
  heldUnreleased?: boolean;
  demoMode?: boolean;
  priceLastUpdated?: string;
  missReason?: MissReason | null;
}) {
  render(<DataStatus followed heldUnreleased={false} demoMode={false} missReason={null} {...props} />);
}

const pricesRow = () => screen.getByText('Prices').nextElementSibling?.className ?? '';

describe('the price line in Data Status', () => {
  it('says a game that is not followed is not checked daily', () => {
    show({ followed: false, priceLastUpdated: '2026-06-19' });
    expect(screen.getByText(NOT_FOLLOWED)).toBeTruthy();
  });

  it('says how long a followed game has had no new price', () => {
    show({ priceLastUpdated: '2026-04-20' });
    expect(screen.getByText('Checked daily, but no new price for 61 days.')).toBeTruthy();
    expect(pricesRow()).toContain('text-amber-500');
  });

  it('says a followed game has no price yet', () => {
    show({});
    expect(screen.getByText(NEVER_PRICED)).toBeTruthy();
  });

  it.each([
    ['noPrice', 'IsThereAnyDeal has no current US dollar price'],
    ['noAnswer', 'IsThereAnyDeal returned nothing for it'],
    ['noId', 'not found on IsThereAnyDeal'],
    ['sharedId', 'another game has the same IsThereAnyDeal link'],
  ] as const)('ends both lines with the reason %s', (missReason, text) => {
    show({ missReason, priceLastUpdated: '2026-04-20' });
    expect(screen.getByText(`Checked daily, but no new price for 61 days: ${text}.`)).toBeTruthy();
    cleanup();

    show({ missReason });
    expect(screen.getByText(`Checked daily, but no price found yet: ${text}.`)).toBeTruthy();
  });

  it.each(['failedLookup', 'failedBatch', 'notSaved'] as const)('keeps the plain lines for %s, which passes by itself', (missReason) => {
    show({ missReason, priceLastUpdated: '2026-04-20' });
    expect(screen.getByText('Checked daily, but no new price for 61 days.')).toBeTruthy();
    cleanup();

    show({ missReason });
    expect(screen.getByText(NEVER_PRICED)).toBeTruthy();
  });

  it('says nothing about a price of 3 days ago, whatever the reason', () => {
    show({ missReason: 'noPrice', priceLastUpdated: '2026-06-17' });
    expect(screen.queryByText(ANY_NOTE)).toBeNull();
  });

  it.each([undefined, '2026-04-20'])('says nothing for a followed unreleased game (last price %s)', (priceLastUpdated) => {
    show({ heldUnreleased: true, priceLastUpdated });
    expect(screen.queryByText(ANY_NOTE)).toBeNull();
  });

  it('starts after 3 days for a followed game', () => {
    show({ priceLastUpdated: '2026-06-17' });
    expect(screen.queryByText(ANY_NOTE)).toBeNull();
    expect(pricesRow()).toContain('text-teal');
    cleanup();

    show({ priceLastUpdated: '2026-06-16' });
    expect(screen.getByText('Checked daily, but no new price for 4 days.')).toBeTruthy();
    expect(pricesRow()).toContain('text-amber-500');
  });

  it.each([
    ['is not followed', { followed: false }],
    ['is followed and unreleased', { heldUnreleased: true }],
  ])('keeps the 7 days for a game that %s', (_case, props) => {
    show({ ...props, priceLastUpdated: '2026-06-13' });
    expect(pricesRow()).toContain('text-teal');
    cleanup();

    show({ ...props, priceLastUpdated: '2026-06-12' });
    expect(pricesRow()).toContain('text-amber-500');
  });

  it.each([
    ['not followed', { followed: false }],
    ['followed with an old price', { priceLastUpdated: '2026-04-20' }],
    ['followed with no price', {}],
  ])('shows no line in demo mode: %s', (_case, props) => {
    show({ ...props, demoMode: true });
    expect(screen.queryByText(ANY_NOTE)).toBeNull();
    expect(screen.queryByText(NOT_FOLLOWED)).toBeNull();
  });

  it('keeps the 7 days in demo mode', () => {
    show({ demoMode: true, priceLastUpdated: '2026-06-16' });
    expect(pricesRow()).toContain('text-teal');
  });
});
