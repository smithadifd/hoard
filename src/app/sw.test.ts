import { build } from 'esbuild';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { beforeAll, describe, expect, it, vi, type Mock } from 'vitest';

const origin = 'https://hoard.test';
const require = createRequire(path.join(process.cwd(), 'package.json'));
let worker: string;

// Exercise the real route, generated manifest, production bundle and Serwist
// listeners. Replace only Next's config loader to avoid environment files and an
// application build. Keep route options in the schema's realm: Zod defaults must
// survive composition with the installed build package's schemas.
beforeAll(async () => {
  const route = await build({
    entryPoints: ['src/app/serwist/[path]/route.ts'],
    bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external',
    supported: { 'dynamic-import': false },
    define: {
      'process.env.NODE_ENV': '"production"',
      'import.meta.url': JSON.stringify(pathToFileURL(path.join(process.cwd(), 'package.json')).href),
    },
    plugins: [{
      name: 'synthetic-next-config',
      setup(builder) {
        builder.onResolve({ filter: /^@serwist\/turbopack$/ }, () => ({ path: require.resolve('@serwist/turbopack') }));
        builder.onResolve({ filter: /^next\/dist\/server\/config\.js$/ }, () => ({ path: 'config', namespace: 'fixture' }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          contents: 'export default async () => ({ distDir: ".next", basePath: "", assetPrefix: "" });',
        }));
      },
    }],
  });
  const routeModule = { exports: {} as { GET: (request: Request, context: { params: Promise<{ path: string }> }) => Promise<Response> } };
  // A new VM realm breaks the installed Zod schema composition; the worker itself
  // still runs in an isolated service-worker global below.
  new Function('module', 'exports', 'require', route.outputFiles[0].text)(routeModule, routeModule.exports, require);
  const response = await routeModule.exports.GET(new Request(`${origin}/serwist/sw.js`), { params: Promise.resolve({ path: 'sw.js' }) });
  expect(response.status).toBe(200);
  expect(response.headers.get('Service-Worker-Allowed')).toBe('/');
  worker = await response.text();
}, 15_000);

type CacheInput = Request | string;
const cacheUrl = (input: CacheInput): string => new URL(typeof input === 'string' ? input : input.url, origin).href;

class MemoryCache {
  entries = new Map<string, Response>();
  async match(input: CacheInput, options?: CacheQueryOptions): Promise<Response | undefined> {
    const target = new URL(cacheUrl(input));
    for (const [key, value] of this.entries) {
      const url = new URL(key);
      if (url.href === target.href || (options?.ignoreSearch && url.origin === target.origin && url.pathname === target.pathname)) return value.clone();
    }
  }
  async put(input: CacheInput, response: Response): Promise<void> { this.entries.set(cacheUrl(input), response.clone()); }
  async delete(input: CacheInput): Promise<boolean> { return this.entries.delete(cacheUrl(input)); }
  async keys(): Promise<Request[]> { return [...this.entries.keys()].map((url) => new Request(url)); }
}

class MemoryCaches {
  entries = new Map<string, MemoryCache>();
  async open(name: string): Promise<MemoryCache> {
    let cache = this.entries.get(name);
    if (!cache) { cache = new MemoryCache(); this.entries.set(name, cache); }
    return cache;
  }
  async keys(): Promise<string[]> { return [...this.entries.keys()]; }
  async delete(name: string): Promise<boolean> { return this.entries.delete(name); }
  async match(input: CacheInput, options?: MultiCacheQueryOptions): Promise<Response | undefined> {
    for (const [name, cache] of this.entries) {
      if (options?.cacheName && name !== options.cacheName) continue;
      const response = await cache.match(input, options);
      if (response) return response;
    }
  }
}

class LifetimeEvent extends Event {
  pending: Promise<void>[] = [];
  errors: unknown[] = [];
  waitUntil(promise: Promise<unknown>): void {
    this.pending.push(Promise.resolve(promise).then(() => undefined, (error: unknown) => { this.errors.push(error); }));
  }
  async settle(): Promise<void> {
    for (let index = 0; index < this.pending.length; index++) await this.pending[index];
    if (this.errors.length) throw this.errors[0];
  }
}

class NavigationEvent extends LifetimeEvent {
  response?: Promise<Response>;
  constructor(public request: Request, public preloadResponse: Promise<Response | undefined>) { super('fetch'); }
  respondWith(response: Promise<Response>): void {
    if (this.response) throw new Error('duplicate respondWith');
    this.response = Promise.resolve(response);
  }
}

function documentRequest(url = '/', options: { method?: string; mode?: RequestMode; destination?: RequestDestination; headers?: HeadersInit; signal?: AbortSignal } = {}): Request {
  const request = new Request(new URL(url, origin), { method: options.method, headers: options.headers, signal: options.signal });
  Object.defineProperties(request, {
    mode: { value: options.mode ?? 'navigate' },
    destination: { value: options.destination ?? 'document' },
  });
  return request;
}

type Transport = (request: Request, options?: RequestInit) => Promise<Response>;
interface WorkerHarness {
  caches: MemoryCaches;
  transport: Mock<Transport>;
  enable: Mock<() => Promise<undefined>>;
  claim: Mock<() => Promise<undefined>>;
  skipWaiting: Mock<() => Promise<undefined>>;
  lifecycle(type: 'install' | 'activate'): Promise<void>;
  navigate(request?: Request, preload?: Promise<Response | undefined>): Promise<Response | undefined>;
}

function harness(caches = new MemoryCaches(), overrides: Record<string, unknown> = {}): WorkerHarness {
  const listeners = new Map<string, ((event: LifetimeEvent) => void)[]>();
  const transport = vi.fn<Transport>(async () => new Response('synthetic asset'));
  const enable = vi.fn(async () => undefined);
  const claim = vi.fn(async () => undefined);
  const skipWaiting = vi.fn(async () => undefined);
  const location = new URL('/serwist/sw.js', origin);
  const scope = {
    location, caches, skipWaiting,
    registration: { scope: `${origin}/`, navigationPreload: { enable } },
    clients: { claim },
    addEventListener(type: string, listener: (event: LifetimeEvent) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
  };
  runInNewContext(worker, {
    self: scope, location, caches, fetch: transport, Request, Response, Headers, URL,
    Event, ExtendableEvent: LifetimeEvent, FetchEvent: NavigationEvent,
    crypto, TypeError, Error, DOMException, AbortSignal, console, setTimeout, clearTimeout,
    ...overrides,
  });
  return {
    caches, transport, enable, claim, skipWaiting,
    async lifecycle(type: 'install' | 'activate') {
      const event = new LifetimeEvent(type);
      for (const listener of listeners.get(type) ?? []) listener(event);
      await event.settle();
    },
    async navigate(request = documentRequest(), preload: Promise<Response | undefined> = Promise.resolve(undefined)) {
      const event = new NavigationEvent(request, preload);
      for (const listener of listeners.get('fetch') ?? []) listener(event);
      try { return await event.response; } finally { await event.settle(); }
    },
  };
}

async function installed() {
  const app = harness();
  await app.lifecycle('install');
  await app.lifecycle('activate');
  app.transport.mockClear();
  return app;
}

function unreachable(app: WorkerHarness, message = 'Failed to fetch') {
  app.transport.mockRejectedValue(new TypeError(message));
}

async function connection(response: Response | undefined): Promise<string> {
  expect(response, 'navigation must return a connection response').toBeDefined();
  expect(response!.status, 'unreachable navigation must not replay saved account content').toBe(503);
  expect(response!.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
  expect(response!.headers.get('Cache-Control')).toBe('no-store');
  const html = await response!.text();
  expect(html).toContain('Cannot reach Hoard');
  expect(html).toContain('Retry');
  expect(html).not.toMatch(/saved login|saved dashboard/);
  return html;
}

describe('production document navigation', () => {
  it('does not precache the dynamic root during signed-out or signed-in installs', async () => {
    for (const content of ['saved login', 'saved dashboard']) {
      const app = harness();
      app.transport.mockImplementation(async (request) => new Response(new URL(request.url).pathname === '/' ? content : 'asset'));
      await app.lifecycle('install');
      await app.lifecycle('activate');
      expect(app.transport.mock.calls.length).toBeGreaterThan(0);
      expect(app.transport.mock.calls.map(([request]) => new URL(request.url).pathname)).not.toContain('/');
      unreachable(app);
      await connection(await app.navigate());
    }
  });

  it.each(['offline', 'server down'])('returns a connection document when %s without classifying the device as offline', async (message) => {
    const app = await installed();
    unreachable(app, message);
    const request = documentRequest('/library?sort=value#backlog');
    const html = await connection(await app.navigate(request));
    expect(app.transport.mock.calls).toEqual([[request, { cache: 'no-store' }]]);
    expect(html).not.toContain('sort=value');
    expect(html).not.toContain('You are offline');
  });

  it.each(['pages', 'others'])('bypasses fresh and old login and dashboard entries in %s without deleting other caches', async (name) => {
    const app = await installed();
    const cache = await app.caches.open(name);
    for (const age of [0, 7 * 24 * 60 * 60 * 1000]) {
      for (const [url, body] of [['/login', 'saved login'], ['/library', 'saved dashboard'], ['/', 'saved dashboard']]) {
        await cache.put(url, new Response(body, { headers: { Date: new Date(Date.now() - age).toUTCString() } }));
        unreachable(app);
        await connection(await app.navigate(documentRequest(url, { headers: { 'Content-Type': 'text/html' } })));
        expect(await (await cache.match(url))!.text()).toBe(body);
      }
    }
  });

  it('upgrade activation removes the retired root revision but preserves assets and runtime caches', async () => {
    const old = await installed();
    const name = (await old.caches.keys()).find((key) => key.includes('precache'))!;
    const precache = await old.caches.open(name);
    await precache.put('/?__WB_REVISION__=retired', new Response('saved login'));
    await (await old.caches.open('pages')).put('/library', new Response('saved dashboard'));
    await (await old.caches.open('unrelated')).put('/sentinel', new Response('keep'));
    const app = harness(old.caches);
    await app.lifecycle('install');
    await app.lifecycle('activate');
    expect((await precache.keys()).map((request) => request.url)).not.toContain(`${origin}/?__WB_REVISION__=retired`);
    expect(await (await (await app.caches.open('unrelated')).match('/sentinel'))!.text()).toBe('keep');
    expect(await (await (await app.caches.open('pages')).match('/library'))!.text()).toBe('saved dashboard');
    unreachable(app);
    await connection(await app.navigate());
    const asset = await app.navigate(documentRequest('/icons/icon-192x192.png'));
    expect(await asset!.text()).toBe('synthetic asset');
    expect(app.enable).toHaveBeenCalledOnce();
    expect(app.claim).toHaveBeenCalledOnce();
    expect(app.skipWaiting).toHaveBeenCalledOnce();
  });

  it.each([200, 204, 301, 302, 307, 308, 401, 403, 404, 500, 503])('preserves the direct HTTP %s response intact', async (status) => {
    const app = await installed();
    const response = new Response(status === 204 ? null : `server ${status}`, { status, headers: { 'X-Server': 'actual', Location: '/login', 'Content-Type': status === 401 ? 'application/json' : 'text/html' } });
    app.transport.mockResolvedValue(response);
    const result = await app.navigate();
    expect(result).toBe(response);
    expect(result!.headers.get('X-Server')).toBe('actual');
    expect(await result!.text()).toBe(status === 204 ? '' : `server ${status}`);
  });

  it.each([200, 302, 401, 403, 404, 500, 503])('reuses a received preload HTTP %s response without another fetch', async (status) => {
    const app = await installed();
    const response = new Response('preload', { status, headers: { Location: '/login', 'X-Server': 'preload' } });
    expect(await app.navigate(documentRequest(), Promise.resolve(response))).toBe(response);
    expect(app.transport).not.toHaveBeenCalled();
  });

  it.each(['direct', 'preload'])('preserves opaque and followed redirect responses from %s', async (source) => {
    const app = await installed();
    for (const response of [Response.error(), new Response('redirected login')]) {
      Object.defineProperties(response, response.status === 0 ? { type: { value: 'opaque' } } : { redirected: { value: true }, url: { value: `${origin}/login` } });
      app.transport.mockResolvedValue(response);
      expect(await app.navigate(documentRequest(), Promise.resolve(source === 'preload' ? response : undefined))).toBe(response);
    }
  });

  it.each([new TypeError('preload transport'), new Error('preload unavailable')])('fetches once after a non-abort preload rejection: %s', async (error) => {
    const app = await installed();
    const request = documentRequest();
    app.transport.mockResolvedValueOnce(new Response('recovered'));
    expect(await (await app.navigate(request, Promise.reject(error)))!.text()).toBe('recovered');
    expect(app.transport.mock.calls).toEqual([[request, { cache: 'no-store' }]]);
    app.transport.mockClear();
    unreachable(app);
    await connection(await app.navigate(request, Promise.reject(error)));
    expect(app.transport.mock.calls).toEqual([[request, { cache: 'no-store' }]]);
  });

  it('recovers to the actual signed-out redirect and expired-session login response', async () => {
    const app = await installed();
    const request = documentRequest('/library?sort=value#backlog');
    unreachable(app);
    await connection(await app.navigate(request));
    const signedOut = Response.redirect(`${origin}/login?next=%2Flibrary`, 307);
    app.transport.mockResolvedValueOnce(signedOut);
    expect(await app.navigate(request)).toBe(signedOut);
    const expired = new Response('actual login after expiry', { headers: { 'Cache-Control': 'no-store' } });
    Object.defineProperties(expired, { redirected: { value: true }, url: { value: `${origin}/login` } });
    app.transport.mockResolvedValueOnce(expired);
    expect(await app.navigate(request)).toBe(expired);
  });

  it('propagates an aborted preload without direct fetch', async () => {
    const app = await installed();
    const error = new DOMException('aborted', 'AbortError');
    await expect(app.navigate(documentRequest(), Promise.reject(error))).rejects.toBe(error);
    expect(app.transport).not.toHaveBeenCalled();
  });

  it.each([new DOMException('aborted', 'AbortError'), new Error('programming error'), new RangeError('unexpected')])('propagates direct errors other than transport TypeError: %s', async (error) => {
    const app = await installed();
    app.transport.mockRejectedValue(error);
    await expect(app.navigate()).rejects.toBe(error);
  });

  it.each(['preload', 'fetch'])('does not synthesize a page for a TypeError with an aborted request during %s', async (stage) => {
    const app = await installed();
    const controller = new AbortController();
    const error = new TypeError('aborted transport');
    const request = documentRequest('/', { signal: controller.signal });
    if (stage === 'fetch') {
      app.transport.mockImplementation(async () => { controller.abort(); throw error; });
      await expect(app.navigate(request)).rejects.toBe(error);
    } else {
      controller.abort();
      await expect(app.navigate(request, Promise.reject(error))).rejects.toBe(error);
      expect(app.transport).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['/api', {}], ['/api/games', {}], ['/_next', {}], ['/_next/data/a.json', {}],
    ['/serwist', {}], ['/serwist/sw.js', {}], ['/icons', {}], ['/icons/unknown', {}],
    ['/manifest.json', {}], ['/manifest.webmanifest', {}], ['/favicon.ico', {}],
    ['/apple-touch-icon.png', {}], ['/download/file.css', {}], ['/download/file.pdf', {}],
    ['/library', { headers: { RSC: '1' } }], ['/library', { headers: { RSC: '0' } }],
    ['/library', { mode: 'cors' as const }], ['/library', { destination: 'iframe' as const }],
    ['https://other.test/library', {}], ['/library', { method: 'POST' }],
    ['/library', { method: 'PUT' }], ['/library', { method: 'DELETE' }],
  ])('leaves excluded requests to existing routing: %s %j', async (url, options) => {
    const app = await installed();
    unreachable(app);
    const response = await app.navigate(documentRequest(url, options)).catch(() => undefined);
    expect(response?.status).not.toBe(503);
  });

  it.each(['/apian', '/_nextish', '/serwisty', '/iconset', '/games/1?file=cover.png'])('matches document paths beyond reserved segment boundaries: %s', async (url) => {
    const app = await installed();
    unreachable(app);
    await connection(await app.navigate(documentRequest(url)));
  });

  it('constructs a self-contained nonce-protected accessible Retry document afresh', async () => {
    const app = await installed();
    unreachable(app);
    const first = (await app.navigate(documentRequest('/library?private=not-reflected#anchor')))!;
    const csp = first.headers.get('Content-Security-Policy')!;
    const nonce = csp.match(/script-src 'nonce-([^']+)'/)?.[1];
    expect(nonce).toBeTruthy();
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-inline');
    const html = await connection(first);
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain(`<style nonce="${nonce}">`);
    expect(csp).toContain(`style-src 'nonce-${nonce}'`);
    expect(html).toContain('width=device-width');
    expect(html).toContain(':focus-visible');
    expect(html).toContain('location.reload()');
    expect(html).toMatch(/<button[^>]*type="button"[^>]*>Retry<\/button>/);
    expect(html).not.toMatch(/\bon\w+\s*=|\b(?:src|href)\s*=|private=not-reflected/);
    const second = (await app.navigate())!;
    expect(second.headers.get('Content-Security-Policy')).not.toBe(csp);
    const button = { addEventListener: vi.fn() };
    const reload = vi.fn();
    runInNewContext(html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1], {
      document: { getElementById: () => button }, location: { reload },
    });
    expect(button.addEventListener.mock.calls[0][0]).toBe('click');
    button.addEventListener.mock.calls[0][1]();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('propagates fallback construction errors instead of treating them as transport failures', async () => {
    const error = new TypeError('nonce generation failed');
    const app = harness(new MemoryCaches(), { crypto: { randomUUID: () => { throw error; }, getRandomValues: () => { throw error; } } });
    await app.lifecycle('install');
    await app.lifecycle('activate');
    unreachable(app);
    await expect(app.navigate()).rejects.toBe(error);
  });
});
