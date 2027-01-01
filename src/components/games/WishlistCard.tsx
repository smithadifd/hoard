import Link from 'next/link';
import type { EnrichedGame } from '@/types';
import { gameDetailHref } from '@/lib/utils/backNav';
import { PurchaseOffer, SaleBadge } from '../prices/PurchaseOffer';
import { purchaseDisplay } from '../prices/purchaseDisplay';
import { GameImage } from './GameImage';
import { InterestMark, SteamMark } from './PurchaseMarks';

/**
 * Every card draws the same eight regions in the same order, each a direct child:
 * art, sale badge, title, marks, price and store, play goal, price line, low and usual.
 * A region with nothing to say stays and keeps its height. `price-tag-card` in
 * globals.css puts each region on a row of the surrounding grid, so its span is eight too.
 */
export function WishlistCard({ game, showDealScore }: { game: EnrichedGame; showDealScore: boolean }) {
  const offer = purchaseDisplay(game);
  const limited = game.dataCompleteness !== 'full';
  return <Link href={gameDetailHref(game.id, 'wishlist')}
    className="price-tag-card min-w-0 rounded-xl bg-card text-foreground tabular-nums focus-visible:ring-2 ring-ring">
    <div className="relative aspect-[460/215] w-full self-start overflow-hidden rounded-t-xl">
      <GameImage src={game.headerImageUrl} title={game.title} fill className="object-cover"
        sizes="(max-width: 768px) 100vw, (max-width: 1200px) 50vw, 33vw" />
      {showDealScore && offer.paid && Number.isFinite(game.dealScore) && <span role="img"
        aria-label={`Deal score ${game.dealScore} of 100${limited ? ' · Limited data' : ''}`}
        className={`absolute right-2 top-2 rounded-md bg-card px-2 py-1 font-label text-xs ${limited ? 'border border-dashed border-muted-foreground' : ''}`}>
        Score {game.dealScore}
      </span>}
    </div>
    <div className="relative min-h-6"><SaleBadge offer={offer} /></div>
    <div className="flex min-h-8 flex-wrap content-start items-center gap-2 px-3 pb-2 text-xs">
      <h3 className="font-headline text-base font-bold [overflow-wrap:anywhere]">{game.title}</h3>
      {game.isEarlyAccess && <span>EA</span>}
      {game.isReleased === false ? 'Coming Soon' : game.isWishlisted && game.wishlistedLocally && 'Hoard only'}
    </div>
    <div className="flex min-h-6 flex-wrap content-start items-center justify-between gap-1 px-3 pb-2">
      <InterestMark rating={game.explicitInterest} /><SteamMark game={game} />
    </div>
    <PurchaseOffer offer={offer} />
  </Link>;
}
