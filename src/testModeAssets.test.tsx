import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextRequest } from 'next/server';
import { GameImage, OfflineImage } from './components/games/GameImage';
import { ExternalAppLink } from './components/layout/ExternalAppLink';
import { PwaProvider } from './components/layout/PwaProvider';
import { TestModeBanner } from './components/layout/TestModeBanner';
import { proxy } from './proxy';
import { fixtureContext } from '../test/test-mode-context';

vi.mock('next/image', () => ({ default: (props: { src: string; alt: string }) => createElement('img', { src: props.src, alt: props.alt }) }));
const provider = vi.hoisted(() => vi.fn(({ children }: { children: ReactNode }) => children));
vi.mock('@serwist/turbopack/react', () => ({ SerwistProvider: provider }));
const fixture = fixtureContext();
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('DATABASE_URL', undefined);
  vi.stubEnv('DEMO_MODE', 'false');
  vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', 'false');
  for (const [key, value] of Object.entries(fixture.env)) vi.stubEnv(key, value);
  vi.stubEnv('NEXT_PUBLIC_HOARD_TEST_MODE', 'true');
  vi.stubEnv('NEXT_PUBLIC_HOARD_TEST_COMMIT', 'fixture-build-commit');
});
afterEach(() => vi.unstubAllEnvs());

describe('offline test-build presentation', () => {
  it('game images use the titled gradient instead of a remote image', () => {
    const html = renderToStaticMarkup(<GameImage src="https://image.fixture.invalid/game.jpg" title="Lantern Circuit" width={460} height={215} />);
    expect(html).toContain('Lantern Circuit');
    expect(html).toContain('linear-gradient');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('https://');
  });
  it('direct image users use the same offline placeholder', () => {
    const html = renderToStaticMarkup(<OfflineImage src="https://image.fixture.invalid/game.jpg" alt="Copper Circuit" width={460} height={215} />);
    expect(html).toContain('Copper Circuit');
    expect(html).toContain('linear-gradient');
    expect(html).not.toContain('<img');
  });
  it.each(['https://store.fixture.invalid/game', 'steam://run/900000001'])('external destination %s is an inert label', (href) => {
    const html = renderToStaticMarkup(<ExternalAppLink href={href}>Open fixture</ExternalAppLink>);
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('Open fixture');
    expect(html).not.toContain('<a');
    expect(html).not.toContain('href=');
  });
  it('does not mount the service-worker registration provider', () => {
    expect(renderToStaticMarkup(<PwaProvider><main>Offline fixture</main></PwaProvider>)).toContain('Offline fixture');
    expect(provider).not.toHaveBeenCalled();
  });
  it('serves a self-only image policy', () => {
    const response = proxy(new NextRequest('http://127.0.0.1:3100/login'));
    expect(response.headers.get('Content-Security-Policy')).toMatch(/(?:^|; )img-src 'self';/);
  });
  it('shows commit and run identity on the shared banner', () => {
    vi.stubEnv('HOARD_TEST_CONTEXT', undefined);
    vi.stubEnv('HOARD_TEST_MODE', 'false');
    const html = renderToStaticMarkup(<TestModeBanner />);
    expect(html).toContain('TEST MODE');
    expect(html).toContain('fixture-build-commit');
    expect(html).toContain('unit-fixture-run');
  });
  it('normal builds retain images, links and the service worker, without a test banner', () => {
    vi.stubEnv('HOARD_TEST_MODE', 'false');
    vi.stubEnv('NEXT_PUBLIC_HOARD_TEST_MODE', 'false');
    expect(renderToStaticMarkup(<GameImage src="https://image.fixture.invalid/game.jpg" title="Lantern Circuit" width={460} height={215} />)).toContain('<img');
    expect(renderToStaticMarkup(<OfflineImage src="https://image.fixture.invalid/game.jpg" alt="Lantern Circuit" width={460} height={215} />)).toContain('<img');
    expect(renderToStaticMarkup(<ExternalAppLink href="https://store.fixture.invalid/game">Open fixture</ExternalAppLink>)).toContain('href="https://store.fixture.invalid/game"');
    renderToStaticMarkup(<PwaProvider><main>Normal</main></PwaProvider>);
    expect(provider).toHaveBeenCalledOnce();
    expect(renderToStaticMarkup(<TestModeBanner />)).toBe('');
    const response = proxy(new NextRequest('http://127.0.0.1:3100/login'));
    expect(response.headers.get('Content-Security-Policy')).toContain('img-src \'self\' data: https://');
  });
});
