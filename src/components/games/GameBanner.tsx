'use client';

import { getImageProps } from 'next/image';
import { useEffect, useState } from 'react';
import { GameImage } from './GameImage';

/** Tailwind's `sm`. Below it the banner has the store image's shape, from it the library art's. */
const WIDE_SCREEN = '(min-width: 640px)';
/** Steam's wide library art: 1920×620, no logo. Some apps (mostly DLC) have none. */
const WIDE_FILE = 'library_hero.jpg';

interface GameBannerProps {
  src: string | null | undefined;
  steamAppId: number | null | undefined;
  title: string;
}

/**
 * The art that opens the purchase page, alone on its row and never cropped: the box takes the
 * shape of the art at every width, so it must not get a height of its own.
 *
 * Phones show the store image. Wider screens show the wide library art or, when there is none,
 * the store image in the middle, melting into a blurred copy of itself.
 */
export function GameBanner({ src, steamAppId, title }: GameBannerProps) {
  const [wideFailed, setWideFailed] = useState(false);
  const [storeFailed, setStoreFailed] = useState(false);
  const wide = steamAppId != null && steamAppId > 0 && !wideFailed
    ? `https://cdn.akamai.steamstatic.com/steam/apps/${steamAppId}/${WIDE_FILE}` : null;
  const store = storeFailed ? null : src || null;

  return <div data-testid="game-banner"
    className="relative aspect-[460/215] w-full overflow-hidden rounded-xl bg-surface-lowest sm:aspect-[1920/620]">
    {wide ? <WideArt wide={wide} store={store} title={title}
      onFail={which => (which === 'wide' ? setWideFailed : setStoreFailed)(true)} />
      : store ? <>
        <div aria-hidden className="absolute -inset-10 hidden blur-2xl sm:block">
          <GameImage src={store} title={title} alt="" fill className="object-cover" sizes="460px" />
        </div>
        <div data-art="store" className="absolute inset-0 sm:left-1/2 sm:right-auto sm:aspect-[460/215] sm:-translate-x-1/2 sm:[mask-image:linear-gradient(to_right,transparent,black_12%,black_88%,transparent)]">
          <GameImage src={store} title={title} fill className="object-contain" sizes="(min-width: 640px) 70vw, 100vw"
            priority onFail={() => setStoreFailed(true)} />
        </div>
      </> : <GameImage src={null} title={title} />}
  </div>;
}

interface WideArtProps {
  wide: string;
  store: string | null;
  title: string;
  onFail: (which: 'wide' | 'store') => void;
}

/**
 * One picture, so the browser downloads one file: a phone never asks for the wide art. Two images
 * with one hidden by CSS would load both, and so would a preload.
 */
function WideArt({ wide, store, title, onFail }: WideArtProps) {
  // A browser that swaps sources on a resize need not report a failed load, and keeps the old
  // image meanwhile. A new element per crossing loads, and fails, like the first one.
  const [crossings, setCrossings] = useState(0);
  useEffect(() => {
    const query = window.matchMedia?.(WIDE_SCREEN);
    const cross = () => setCrossings(n => n + 1);
    query?.addEventListener('change', cross);
    return () => query?.removeEventListener('change', cross);
  }, []);

  if (process.env.NEXT_PUBLIC_HOARD_TEST_MODE === 'true') {
    return <div data-art="wide" className="h-full"><GameImage src={null} title={title} /></div>;
  }

  const shared = { alt: title, fill: true, sizes: '100vw', className: 'object-contain', loading: 'eager', fetchPriority: 'high' } as const;
  const { srcSet, sizes } = getImageProps({ ...shared, src: wide }).props;
  const { alt, ...image } = getImageProps({ ...shared, src: store ?? wide }).props;
  const fail = (node: HTMLImageElement) => onFail(node.currentSrc.includes(WIDE_FILE) ? 'wide' : 'store');
  return <>
    {!store && <div className="h-full sm:hidden"><GameImage src={null} title={title} /></div>}
    <picture key={crossings} className={store ? undefined : 'hidden sm:block'}>
      <source media={WIDE_SCREEN} srcSet={srcSet} sizes={sizes} />
      <img {...image} alt={alt} {...(!store && { src: undefined, srcSet: undefined })}
        onError={event => fail(event.currentTarget)}
        // The server sends this markup, so the load can fail before React listens.
        ref={node => { if (node?.complete && node.currentSrc && !node.naturalWidth) fail(node); }} />
    </picture>
  </>;
}
