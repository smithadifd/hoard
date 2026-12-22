// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PendingPriceConfirmList } from './PendingPriceConfirmList';
import type { PendingPriceSuggestion } from '@/lib/db/queries';

vi.mock('next/link', () => ({
  default: ({ children, href }: { children?: ReactNode; href: string }) =>
    createElement('a', { href }, children),
}));

const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockResolvedValue(Response.json({ data: { applied: [1], skipped: [] } }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function item(overrides: Partial<PendingPriceSuggestion> = {}): PendingPriceSuggestion {
  return {
    gameId: 1,
    title: 'Hades',
    headerImageUrl: null,
    pricePaidSuggested: 9.99,
    purchasedAt: null,
    purchasedAtSuggested: null,
    ...overrides,
  };
}

function dateInput(): HTMLInputElement {
  return screen.getByLabelText('Date bought for Hades') as HTMLInputElement;
}

async function confirm() {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm' })); });
}

function sentDate(): string | null {
  const body = JSON.parse(fetchMock.mock.calls[0][1].body as string) as {
    entries: { purchasedAt: string | null }[];
  };
  return body.entries[0].purchasedAt;
}

describe('pending price confirm keeps a date saved before the price arrived', () => {
  it('prefills the confirmed date over the suggestion and sends that date', async () => {
    render(<PendingPriceConfirmList initialPending={[item({
      purchasedAt: '2015-03-02',
      purchasedAtSuggested: '2026-12-01',
    })]} />);
    expect(dateInput().value).toBe('2015-03-02');
    await confirm();
    expect(sentDate()).toBe('2015-03-02');
  });

  it('prefills a confirmed date when no suggestion was stored, and does not send null', async () => {
    render(<PendingPriceConfirmList initialPending={[item({ purchasedAt: '2015-03-02' })]} />);
    expect(dateInput().value).toBe('2015-03-02');
    await confirm();
    expect(sentDate()).toBe('2015-03-02');
  });

  it('sends null only when the user clears the prefilled date', async () => {
    render(<PendingPriceConfirmList initialPending={[item({ purchasedAt: '2015-03-02' })]} />);
    fireEvent.change(dateInput(), { target: { value: '' } });
    await confirm();
    expect(sentDate()).toBeNull();
  });

  it('still prefills the detected date when nothing is confirmed', async () => {
    render(<PendingPriceConfirmList initialPending={[item({ purchasedAtSuggested: '2026-12-01' })]} />);
    expect(dateInput().value).toBe('2026-12-01');
    await confirm();
    expect(sentDate()).toBe('2026-12-01');
  });
});
