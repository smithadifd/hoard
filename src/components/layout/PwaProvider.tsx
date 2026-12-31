'use client';

import { SerwistProvider } from '@serwist/turbopack/react';

export function PwaProvider({ children }: { children: React.ReactNode }) {
  if (process.env.NEXT_PUBLIC_HOARD_TEST_MODE === 'true') return <>{children}</>;
  return (
    // Off: with it on, every history change makes the worker fetch the address again as a full
    // HTML page, so the server renders each page twice per click. The cost is that a page reached
    // only by a click has no saved HTML copy for an offline reload.
    // With reloadOnOnline on, the page reloads when the phone reconnects and whatever was being typed is lost.
    <SerwistProvider swUrl="/serwist/sw.js" cacheOnNavigation={false} reloadOnOnline={false}>
      {children}
    </SerwistProvider>
  );
}
