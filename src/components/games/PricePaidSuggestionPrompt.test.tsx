// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PricePaidSuggestionPrompt } from './PricePaidSuggestionPrompt';

const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockResolvedValue(Response.json({ data: { message: 'Updated' } }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function dateInput(): HTMLInputElement {
  return screen.getByLabelText('Date bought') as HTMLInputElement;
}

async function confirm() {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm $9.99' })); });
}

function sentDate(): string | null {
  const body = JSON.parse(fetchMock.mock.calls[0][1].body as string) as { purchasedAt: string | null };
  return body.purchasedAt;
}

describe('price suggestion prompt keeps a date saved before the price arrived', () => {
  it('prefills the confirmed date over the suggestion and sends that date', async () => {
    render(<PricePaidSuggestionPrompt gameId={1} suggested={9.99} purchasedAt="2015-03-02" suggestedDate="2026-12-01" />);
    expect(dateInput().value).toBe('2015-03-02');
    await confirm();
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/games/1', expect.objectContaining({ method: 'PATCH' }));
    expect(sentDate()).toBe('2015-03-02');
  });

  it('prefills a confirmed date when no suggestion was stored, and does not send null', async () => {
    render(<PricePaidSuggestionPrompt gameId={1} suggested={9.99} purchasedAt="2015-03-02" />);
    expect(dateInput().value).toBe('2015-03-02');
    await confirm();
    expect(sentDate()).toBe('2015-03-02');
  });

  it('sends null only when the user clears the prefilled date', async () => {
    render(<PricePaidSuggestionPrompt gameId={1} suggested={9.99} purchasedAt="2015-03-02" />);
    fireEvent.change(dateInput(), { target: { value: '' } });
    await confirm();
    expect(sentDate()).toBeNull();
  });

  it('still prefills the detected date when nothing is confirmed', async () => {
    render(<PricePaidSuggestionPrompt gameId={1} suggested={9.99} suggestedDate="2026-12-01" />);
    expect(dateInput().value).toBe('2026-12-01');
    await confirm();
    expect(sentDate()).toBe('2026-12-01');
  });
});
