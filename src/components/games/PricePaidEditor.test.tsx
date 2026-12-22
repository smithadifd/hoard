// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PricePaidEditor } from './PricePaidEditor';

const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockResolvedValue(Response.json({ data: { message: 'Updated' } }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function openEditor() {
  fireEvent.click(screen.getByRole('button', { name: 'Edit what you paid' }));
}

function priceInput(): HTMLInputElement {
  return screen.getByLabelText('Price paid in dollars') as HTMLInputElement;
}

function dateInput(): HTMLInputElement {
  return screen.getByLabelText('Date bought') as HTMLInputElement;
}

async function save() {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
}

function sentBody(): { pricePaid: number | null; purchasedAt: string | null } {
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/games/7', expect.objectContaining({ method: 'PATCH' }));
  return JSON.parse(fetchMock.mock.calls[0][1].body as string) as { pricePaid: number | null; purchasedAt: string | null };
}

describe('price-paid editor keeps a recorded price on a date-only save', () => {
  it('keeps a recorded $0 price when only the date changes', async () => {
    render(<PricePaidEditor gameId={7} pricePaid={0} purchasedAt="2020-01-15" />);
    openEditor();
    expect(priceInput().value).toBe('0');
    fireEvent.change(dateInput(), { target: { value: '2021-06-30' } });
    await save();
    expect(sentBody()).toEqual({ pricePaid: 0, purchasedAt: '2021-06-30' });
  });

  it('keeps a recorded positive price when only the date changes', async () => {
    render(<PricePaidEditor gameId={7} pricePaid={14.99} purchasedAt="2020-01-15" />);
    openEditor();
    expect(priceInput().value).toBe('14.99');
    fireEvent.change(dateInput(), { target: { value: '2021-06-30' } });
    await save();
    expect(sentBody()).toEqual({ pricePaid: 14.99, purchasedAt: '2021-06-30' });
  });

  it.each([0, 14.99])('sends null when the user clears a recorded %s price', async (recorded) => {
    render(<PricePaidEditor gameId={7} pricePaid={recorded} purchasedAt="2020-01-15" />);
    openEditor();
    fireEvent.change(priceInput(), { target: { value: '' } });
    await save();
    expect(sentBody()).toEqual({ pricePaid: null, purchasedAt: '2020-01-15' });
  });
});
