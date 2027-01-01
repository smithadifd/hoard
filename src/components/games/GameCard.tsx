import Link from 'next/link';
import { Clock, Star, DollarSign, TrendingDown, Users } from 'lucide-react';
import type { EnrichedGame } from '@/types';
import { purchaseBasisLabel, resolvePurchaseBasis } from '@/lib/scoring/engine';
import { DealIndicator } from '@/components/prices/DealIndicator';
import { ValueReceivedIndicator } from '@/components/prices/ValueReceivedIndicator';
import { ValueTargetNote } from '@/components/prices/ValueTargetNote';
import { StalePriceLabel } from '@/components/prices/StalePriceLabel';
import { PriceRecurrenceLine } from '@/components/prices/PriceRecurrenceLine';
import { gameDetailHref, type GameDetailOrigin } from '@/lib/utils/backNav';
import { GameImage } from './GameImage';
import { WishlistCard } from './WishlistCard';

/**
 * GameCard - Displays a game in the grid view with key info at a glance.
 *
 * Shows: header image, title, review score, HLTB duration,
 * current price, deal indicator, and playtime (if owned).
 */
interface GameCardProps {
  game: EnrichedGame;
  /** Origin list — sets the detail page's "Back to <origin>" link. */
  from?: GameDetailOrigin;
  showDealScore?: boolean;
}

export function GameCard({ game, from, showDealScore = false }: GameCardProps) {
  if (from === 'wishlist' && !game.isOwned) return <WishlistCard game={game} showDealScore={showDealScore} />;

  // The purchase basis actually driving $/hour — the same resolution the deal
  // score used — lets the duration chip name that source, and lets the
  // value-target note stay distinct from it.
  const basis = resolvePurchaseBasis({
    playtimePreference: game.playtimeSource ?? null,
    hltbMain: game.hltbMain ?? null,
    hltbManual: game.hltbManual ?? null,
    steamPlaytimeMedian: game.steamPlaytimeMedian ?? null,
    steamPlaytimeSampleSize: game.steamPlaytimeSampleSize ?? null,
    isReleased: game.isReleased ?? null,
  });
  const { source: effectivePlaytimeSource, hours: effectivePlaytimeHours } = basis;
  const basisLabel = purchaseBasisLabel(basis, game.playtimeSourceChosenAt);
  return (
    <Link
      href={gameDetailHref(game.id, from)}
      className="group rounded-xl bg-card overflow-hidden transition-all duration-300 hover:-translate-y-1 hover:shadow-xl hover:shadow-black/30"
    >
      {/* Header Image */}
      <div className="relative aspect-[460/215] bg-surface-lowest overflow-hidden rounded-t-xl">
        <GameImage
          src={game.headerImageUrl}
          title={game.title}
          fill
          className="object-cover transition-transform duration-500 group-hover:scale-105 will-change-transform"
          sizes="(max-width: 768px) 100vw, (max-width: 1200px) 50vw, 33vw"
        />

        {/* Bottom gradient overlay */}
        <div className="absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-card to-transparent" />

        {/* Value / Deal Badge — owned games surface Value Received; others the buy score */}
        {game.isOwned && game.valueReceivedTier ? (
          <div className="absolute top-2 right-2">
            <ValueReceivedIndicator
              tier={game.valueReceivedTier}
              lens={game.valueReceivedLens ?? 'time'}
              completionRatio={game.completionRatio}
              realizedDollarsPerHour={game.realizedDollarsPerHour}
              hoursPlayed={Math.round((game.playtimeMinutes / 60) * 10) / 10}
              summary={game.valueReceivedSummary}
              enjoymentRating={game.enjoymentRating}
              headline={game.valueReceivedHeadline}
              qualifier={game.valueReceivedQualifier}
            />
          </div>
        ) : game.dealRating ? (
          <div className="absolute top-2 right-2">
            <DealIndicator rating={game.dealRating} score={game.dealScore} lowConfidence={game.dataCompleteness !== 'full'} />
          </div>
        ) : null}

        {/* Hoard-only wishlist badge — tracked locally, not on the Steam wishlist */}
        {game.isWishlisted && game.wishlistedLocally && !game.isOwned && game.isReleased !== false && (
          <span
            className="absolute top-2 left-2 px-1.5 py-0.5 rounded text-[10px] font-label font-semibold bg-amber-500/80 text-white backdrop-blur-sm"
            title="On your Hoard wishlist but not your Steam wishlist"
          >
            Hoard only
          </span>
        )}

        {/* Coming Soon Badge (non-owned unreleased games) */}
        {game.isReleased === false && !game.isOwned && (
          <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded text-[10px] font-label font-semibold bg-teal/80 text-white backdrop-blur-sm">
            Coming Soon
          </span>
        )}

        {/* Playtime Status Badge */}
        {game.isOwned && game.playtimeMinutes === 0 && (
          <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded text-[10px] font-label font-semibold bg-primary/80 text-primary-foreground backdrop-blur-sm">
            Unplayed
          </span>
        )}
        {game.isOwned && game.playtimeMinutes > 0 && game.playtimeMinutes < 60 && (
          <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded text-[10px] font-label font-semibold bg-deal-okay/80 text-primary-foreground backdrop-blur-sm">
            &lt;1h played
          </span>
        )}
      </div>

      {/* Info */}
      <div className="p-3 space-y-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <h3 className="font-headline font-semibold text-sm truncate group-hover:text-primary transition-colors min-w-0">
            {game.title}
          </h3>
          {game.isEarlyAccess && (
            <span className="shrink-0 px-1.5 py-0.5 rounded text-[10px] font-label font-semibold uppercase tracking-wide bg-amber-500/15 text-amber-400">
              EA
            </span>
          )}
        </div>

        {/* Meta Row */}
        <div className="flex items-center gap-3 text-xs text-muted-foreground flex-wrap">
          {/* Reviews */}
          {game.reviewScore !== undefined ? (
            <span className="flex items-center gap-1 font-label">
              <Star className="h-3 w-3 text-teal" />
              {game.reviewScore}%
            </span>
          ) : (
            <span className="text-[10px] text-muted-foreground/60">No reviews</span>
          )}

          {/* Duration — the purchase basis behind $/hour: story hours (cached or
              entered) or the reviewers' median playtime, named by its source. */}
          {effectivePlaytimeSource === 'hltb' && effectivePlaytimeHours !== null && effectivePlaytimeHours > 0 ? (
            <span className="flex items-center gap-1 font-label" title={basisLabel}>
              <Clock className="h-3 w-3" />
              {effectivePlaytimeHours}h {basis.storyOrigin === 'manual' ? 'manual' : 'HLTB'}
            </span>
          ) : effectivePlaytimeSource === 'steam_reviews' && effectivePlaytimeHours !== null ? (
            <span className="flex items-center gap-1 font-label" title={basisLabel}>
              <Users className="h-3 w-3" />
              ~{effectivePlaytimeHours}h reviewers&apos; median
            </span>
          ) : game.reviewScore !== undefined ? (
            <span className="text-[10px] text-muted-foreground/60">No duration</span>
          ) : null}

          {/* Playtime (if owned) */}
          {game.isOwned && game.playtimeMinutes > 0 && (
            <span className="text-primary font-label">
              {Math.round(game.playtimeMinutes / 60)}h played
            </span>
          )}
        </div>

        {/* Price Row */}
        {game.currentPrice !== undefined ? (
          <div className="flex items-center justify-between gap-y-1 flex-wrap">
            <div className="flex items-center gap-2 min-w-0 flex-wrap gap-y-1">
              {game.discountPercent && game.discountPercent > 0 ? (
                <>
                  <span className="bg-primary text-primary-foreground text-xs font-label font-bold px-1.5 py-0.5 rounded">
                    -{game.discountPercent}%
                  </span>
                  <span className="text-xs text-muted-foreground line-through font-label">
                    ${game.regularPrice?.toFixed(2)}
                  </span>
                  <span className="text-sm font-label font-bold text-teal">
                    ${game.currentPrice.toFixed(2)}
                  </span>
                </>
              ) : (
                <span className="text-sm font-label font-medium">
                  ${game.currentPrice.toFixed(2)}
                </span>
              )}
              <StalePriceLabel stale={game.priceIsStale} ageHours={game.priceAgeHours} />
            </div>

            {/* $/hour */}
            {game.dollarsPerHour !== undefined && (
              <span className="flex items-center gap-0.5 text-xs text-muted-foreground font-label">
                <DollarSign className="h-3 w-3" />
                {game.dollarsPerHour.toFixed(2)}/hr
              </span>
            )}
          </div>
        ) : (
          <div className="text-[10px] text-muted-foreground/60">No price data</div>
        )}

        {/* New low, repeat or not judgeable — the one shared classification */}
        {game.currentPrice !== undefined && (
          <PriceRecurrenceLine
            recurrence={game.priceRecurrence}
            atLow={game.isAtHistoricalLow === true}
            className="text-[10px]"
          />
        )}

        {!game.isOwned && (
          <ValueTargetNote
            compact
            state={game.valueTargetState}
            hours={game.valueTargetHours}
            hourlyRate={game.valueTargetHourlyRate}
            estimateSource={effectivePlaytimeSource}
            estimateHours={effectivePlaytimeHours}
            estimateManual={basis.storyOrigin === 'manual'}
          />
        )}

        {/* Price-paid suggestion hint — links (via the card) to the detail-page confirm prompt */}
        {game.hasPricePaidSuggestion && game.pricePaidSuggested !== undefined && (
          <div className="flex items-center gap-1 text-[10px] font-label uppercase tracking-wide text-amber-400/90">
            <DollarSign className="h-3 w-3" />
            Paid ~${game.pricePaidSuggested.toFixed(2)}?
          </div>
        )}

        {/* Deal-section badge — set by /deals page sections */}
        {game.dealBadge === 'below-avg' && game.belowAvgPercent !== undefined && game.belowAvgPercent > 0 && (
          <div className="flex items-center gap-1 text-[10px] font-label uppercase tracking-wide text-teal/80">
            <TrendingDown className="h-3 w-3" />
            {Math.round(game.belowAvgPercent)}% below 90d avg
          </div>
        )}
      </div>
    </Link>
  );
}
