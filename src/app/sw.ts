/// <reference lib="webworker" />
import { defaultCache } from '@serwist/turbopack/worker';
import { Serwist } from 'serwist';

declare const self: ServiceWorkerGlobalScope & {
  __SW_MANIFEST: Array<{ url: string; revision: string | null }>;
};

function connectionPage(): Response {
  const nonce = crypto.randomUUID();
  return new Response(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cannot reach Hoard</title>
<style nonce="${nonce}">
:root { color-scheme: dark; font-family: system-ui, sans-serif; background: #101923; color: #edf2f7; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 1.5rem; }
main { width: 100%; max-width: 32rem; }
h1 { font-size: clamp(1.75rem, 5vw, 2.5rem); line-height: 1.15; }
p { color: #c2cedb; line-height: 1.6; }
button { font: inherit; font-weight: 600; color: #101923; background: #a4dbef; border: 0; border-radius: .4rem; padding: .8rem 1.5rem; min-height: 44px; cursor: pointer; }
button:hover { background: #c6edfa; }
button:focus-visible { outline: 3px solid #fff; outline-offset: 5px; }
</style>
</head>
<body>
<main>
<h1>Cannot reach Hoard</h1>
<p>Hoard could not be reached. Check your connection and that your Hoard server is running, then try again.</p>
<button id="retry" type="button">Retry</button>
</main>
<script nonce="${nonce}">document.getElementById('retry').addEventListener('click', () => location.reload());</script>
</body>
</html>`, {
    status: 503,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    },
  });
}

const serwist = new Serwist({
  precacheEntries: self.__SW_MANIFEST,
  skipWaiting: true,
  clientsClaim: true,
  navigationPreload: true,
  runtimeCaching: [
    {
      // Only full app documents: leave RSC, reserved segments and files to the
      // existing strategies. This synchronous match must precede runtime caches.
      matcher: ({ sameOrigin, request, url }) =>
        sameOrigin &&
        request.method === 'GET' &&
        request.mode === 'navigate' &&
        request.destination === 'document' &&
        !request.headers.has('RSC') &&
        !/^\/(?:api|_next|serwist|icons)(?:\/|$)/.test(url.pathname) &&
        !/\/[^/]*\.[^/]+$/.test(url.pathname),
      handler: async ({ event, request }) => {
        let preload: Response | undefined;
        try {
          preload = await (event as FetchEvent).preloadResponse;
        } catch (error) {
          if (request.signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
          // A failed preload is not the final transport result.
        }
        if (preload) return preload;
        try {
          // Do not consult saved documents, including the browser's HTTP cache.
          return await fetch(request, { cache: 'no-store' });
        } catch (error) {
          if (!(error instanceof TypeError) || request.signal.aborted) throw error;
        }
        // Only the fetch rejection is classified; construction errors propagate.
        return connectionPage();
      },
    },
    ...defaultCache,
  ],
});

serwist.addEventListeners();
