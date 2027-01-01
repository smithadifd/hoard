// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { EnrichedGame } from '@/types';
import { InfiniteGameGrid } from './InfiniteGameGrid';

vi.mock('@/hooks/useScrollRestoration', () => ({ useScrollRestoration: vi.fn() }));
vi.mock('./GameImage', () => ({ GameImage: () => null }));
vi.mock('./GameGridSkeleton', () => ({ GameGridSkeleton: () => <div data-testid="skeleton" /> }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// A failed page removes the skeleton. Were it above the sentinel, that would
// move the sentinel back into range and ask for the page again.
it('keeps the sentinel above the loading skeleton', async () => {
  let sentinel: HTMLElement;
  let intersect: () => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
    observe(node: HTMLElement) {
      if (node.tagName !== 'DIV') return;
      sentinel = node;
      intersect = () => this.callback([{ isIntersecting: true }]);
    }
    disconnect() {}
    unobserve() {}
  });
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  render(<InfiniteGameGrid initialGames={[{ id: 7, title: 'Ink' } as EnrichedGame]} initialTotal={2} filters={{}} />);
  await act(async () => intersect());
  expect(sentinel!.compareDocumentPosition(screen.getByTestId('skeleton'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
});

it.each([['dealScore', 'asc'], ['dealScore', 'desc'], ['title', 'asc']] as const)(
  'preserves server order and Wishlist marks on the next page for %s %s', async (sortBy, sortOrder) => {
    let intersect: () => void;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
      observe(node: HTMLElement) {
        if (node.tagName === 'DIV') intersect = () => this.callback([{ isIntersecting: true }]);
      }
      disconnect() {}
      unobserve() {}
    });
    const first = { id: 7, title: 'Ink', currentPrice: 4, dealScore: 90, isWishlisted: true, explicitInterest: 5 } as EnrichedGame;
    const second = { ...first, id: 2, title: 'Ash', dealScore: 10, explicitInterest: 3 };
    const fetchPage = vi.fn(async () => Response.json({ data: [second], meta: { total: 2 } }));
    vi.stubGlobal('fetch', fetchPage);
    render(<InfiniteGameGrid initialGames={[first]} initialTotal={2} filters={{ view: 'wishlist', sortBy, sortOrder, search: 'a' }} from="wishlist" />);
    await act(async () => intersect());
    expect(fetchPage).toHaveBeenCalledWith(`/api/games?page=2&pageSize=24&view=wishlist&search=a&sortBy=${sortBy}&sortOrder=${sortOrder}`);
    expect(screen.getAllByRole('link').map(a => a.getAttribute('href'))).toEqual(['/games/7?from=wishlist', '/games/2?from=wishlist']);
    expect(screen.queryAllByLabelText(/^Interest/).map(a => a.getAttribute('aria-label'))).toEqual(['Interest 5 of 5', 'Interest 3 of 5']);
    expect(screen.queryAllByText(/^Score /).map(a => a.textContent)).toEqual(sortBy === 'dealScore' ? ['Score 90', 'Score 10'] : []);
    expect(screen.getByText('Showing 2 of 2')).toBeTruthy();
  },
);
