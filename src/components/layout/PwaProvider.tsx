'use client';

import { SerwistProvider } from '@serwist/turbopack/react';

export function PwaProvider({ children }: { children: React.ReactNode }) {
  return (
    // Off: with it on, every history change makes the worker fetch the address again as a full
    // HTML page, so the server renders each page twice per click. The cost is that a page reached
    // only by a click has no saved HTML copy for an offline reload.
    <SerwistProvider swUrl="/serwist/sw.js" cacheOnNavigation={false}>
      {children}
    </SerwistProvider>
  );
}
