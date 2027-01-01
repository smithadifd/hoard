import Link from 'next/link';
import type { EnrichedGame } from '@/types';
import { gameDetailHref } from '@/lib/utils/backNav';
import { PurchaseOffer, SaleBadge } from '../prices/PurchaseOffer';
import { purchaseDisplay } from '../prices/purchaseDisplay';
import { GameImage } from './GameImage';
import { InterestMark, SteamMark } from './PurchaseMarks';

export function WishlistCard({ game, showDealScore }: { game: EnrichedGame; showDealScore: boolean }) {
  const offer = purchaseDisplay(game);
  const limited = game.dataCompleteness !== 'full';
  return <Link href={gameDetailHref(game.id, 'wishlist')}
    className="min-w-0 rounded-xl bg-card text-foreground tabular-nums [container-type:inline-size] focus-visible:ring-2 ring-ring">
    <div className="relative aspect-[460/215] overflow-hidden rounded-t-xl">
      <GameImage src={game.headerImageUrl} title={game.title} fill className="object-cover"
        sizes="(max-width: 768px) 100vw, (max-width: 1200px) 50vw, 33vw" />
      {showDealScore && offer.paid && Number.isFinite(game.dealScore) && <span role="img"
        aria-label={`Deal score ${game.dealScore} of 100${limited ? ' · Limited data' : ''}`}
        className={`absolute right-2 top-2 rounded-md bg-card px-2 py-1 font-label text-xs ${limited ? 'border border-dashed border-muted-foreground' : ''}`}>
        Score {game.dealScore}
      </span>}
    </div>
    <SaleBadge offer={offer} />
    <div className="space-y-3 p-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <h3 className="font-headline text-base font-bold [overflow-wrap:anywhere]">{game.title}</h3>
        {game.isEarlyAccess && <span>EA</span>}
        {game.isReleased === false ? 'Coming Soon' : game.isWishlisted && game.wishlistedLocally && 'Hoard only'}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-1"><InterestMark rating={game.explicitInterest} /><SteamMark game={game} /></div>
      <PurchaseOffer offer={offer} title={game.title} />
    </div>
  </Link>;
}
