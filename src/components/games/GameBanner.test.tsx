// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GameBanner } from './GameBanner';

// The real next/image: what matters here is the markup the browser gets. jsdom loads nothing, so a
// failed load is an error event on an image that says which address it had picked.
const STORE = 'https://cdn.akamai.steamstatic.com/steam/apps/42/header.jpg';
const WIDE = 'library_hero.jpg';
const game = { src: STORE, steamAppId: 42, title: 'Lantern Circuit' };

function parse(props: Partial<Parameters<typeof GameBanner>[0]> = {}) {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(<GameBanner {...game} {...props} />);
  return host;
}
const banner = () => screen.getByTestId('game-banner');
const wideParts = (root: Element) => [...root.querySelectorAll('*')]
  .filter(node => [...node.attributes].some(attribute => attribute.value.includes(WIDE)));
const pictured = () => banner().querySelector('picture img') as HTMLImageElement;
function fail(image: Element, address: string) {
  Object.defineProperty(image, 'currentSrc', { configurable: true, value: `/_next/image?url=${encodeURIComponent(address)}&w=1920&q=75` });
  fireEvent.error(image);
}
const failWide = () => fail(pictured(), `https://cdn.akamai.steamstatic.com/steam/apps/42/${WIDE}`);

afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('what a phone is asked to download', () => {
  it('names the wide art only in a source for wide screens, with no preload', () => {
    const html = parse();
    const parts = wideParts(html);
    expect(parts.map(node => [node.tagName, node.getAttribute('media')])).toEqual([['SOURCE', '(min-width: 640px)']]);
    expect(parts[0].parentElement?.tagName).toBe('PICTURE');
    expect(html.querySelector('link')).toBeNull();
    // Below that width the picture falls to its img, the only other image here.
    const images = [...html.querySelectorAll('img')];
    expect(images.map(image => image.parentElement)).toEqual([parts[0].parentElement]);
    expect(images[0].getAttribute('src')).toContain(encodeURIComponent(STORE));
  });

  it('still keeps the wide art from a phone when there is no store image', () => {
    const html = parse({ src: null });
    expect(wideParts(html).map(node => node.tagName)).toEqual(['SOURCE']);
    expect(html.querySelector('img')?.hasAttribute('src')).toBe(false);
    expect(html.querySelector('img')?.hasAttribute('srcset')).toBe(false);
    expect(html.querySelector('picture')?.className).toBe('hidden sm:block');
    expect(html.querySelector('.sm\\:hidden')?.textContent).toBe('Lantern Circuit');
  });
});

describe('no wide art', () => {
  /** The store image whole in the middle, over a decorative copy of it. */
  function expectFallback(root: Element) {
    expect(wideParts(root)).toEqual([]);
    const whole = root.querySelector('[data-art="store"] img');
    expect(whole?.getAttribute('src')).toContain(encodeURIComponent(STORE));
    expect(whole?.className).toBe('object-contain');
    expect(root.querySelectorAll('[aria-hidden] img[alt=""]')).toHaveLength(1);
    expect(root.querySelectorAll('img')).toHaveLength(2);
  }

  it.each([undefined, null, 0, -42, NaN])('asks for none when the Steam app id is %s', steamAppId => {
    expectFallback(parse({ steamAppId }));
  });

  it('shows the store image once the wide art fails to load', () => {
    render(<GameBanner {...game} />);
    expect(wideParts(banner())).toHaveLength(1);
    failWide();
    expectFallback(banner());
  });

  it('notices a load that failed before the page was interactive', () => {
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(0);
    vi.spyOn(HTMLImageElement.prototype, 'currentSrc', 'get').mockReturnValue(`/_next/image?url=${WIDE}`);
    render(<GameBanner {...game} />);
    expectFallback(banner());
  });

  it('leaves the placeholder alone when the store image fails too', () => {
    render(<GameBanner {...game} />);
    failWide();
    fireEvent.error(banner().querySelector('[data-art="store"] img')!);
    expect(banner().querySelector('img')).toBeNull();
    expect(banner().textContent).toBe('Lantern Circuit');
  });

  it('keeps the wide art when only the store image fails', () => {
    render(<GameBanner {...game} />);
    fail(pictured(), STORE);
    expect(wideParts(banner()).map(node => node.tagName)).toEqual(['SOURCE']);
    expect(banner().textContent).toBe('Lantern Circuit');
  });
});

it('loads afresh when the window crosses the width where the art changes', () => {
  let cross = () => {};
  const query = { addEventListener: vi.fn((_type: string, listener: () => void) => { cross = listener; }), removeEventListener: vi.fn() };
  const matchMedia = vi.fn(() => query);
  vi.stubGlobal('matchMedia', matchMedia);
  const view = render(<GameBanner {...game} />);
  const first = pictured();
  act(() => cross());
  expect(pictured()).not.toBe(first);
  // The listener watches the same width as the source, or the two would disagree in between.
  expect(matchMedia).toHaveBeenCalledWith(banner().querySelector('source')?.media);
  view.unmount();
  expect(query.removeEventListener).toHaveBeenCalledWith('change', cross);
});

// jsdom has no layout. These are the only classes that may shape the box: the art's own proportions
// at both widths. A height of any kind would crop or squeeze the art on a wide window.
it('gives the banner the shape of the art and no height of its own', () => {
  for (const props of [{}, { steamAppId: 0 }, { src: null }]) {
    const box = parse(props).querySelector('[data-testid="game-banner"]')!;
    const classes = box.className.split(' ');
    expect(classes.filter(name => /(^|:)(aspect|w)-/.test(name)).sort()).toEqual(['aspect-[460/215]', 'sm:aspect-[1920/620]', 'w-full']);
    expect(classes.filter(name => /(^|:)(h|max-h|min-h|size|max-w)-/.test(name))).toEqual([]);
    expect(box.hasAttribute('style')).toBe(false);
  }
  expect(parse().querySelector('picture img')?.className).toBe('object-contain');
});

it('requests no image at all in test mode', () => {
  vi.stubEnv('NEXT_PUBLIC_HOARD_TEST_MODE', 'true');
  for (const props of [{}, { steamAppId: 0 }, { src: null }]) {
    const html = parse(props);
    expect(html.querySelector('img, source, picture, link')).toBeNull();
    expect(html.innerHTML).not.toContain('steamstatic');
    expect(html.textContent).toContain('Lantern Circuit');
  }
});
