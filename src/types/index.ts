/**
 * Shared type definitions for the Hoard application.
 */

// Re-export database schema types for convenience
export type { InferSelectModel, InferInsertModel } from 'drizzle-orm';
import type { ValueReceivedTier, ValueReceivedLens, BetPayoff } from '@/lib/scoring/valueReceived';
import type { ValueTargetState } from '@/lib/scoring/valueTargetCopy';
import type { CompletionStatus, BacklogState } from '@/lib/backlog/lifecycle';
import type { PriceRecurrence } from '@/lib/scoring/priceRecurrence';
import type { PlaytimePreference } from '@/lib/playtimeSource';

export type { CompletionStatus, BacklogState } from '@/lib/backlog/lifecycle';

/**
 * A game with all enriched data, ready for display.
 */
export interface EnrichedGame {
  id: number;
  steamAppId: number;
  title: string;
  description?: string;
  headerImageUrl?: string;
  releaseDate?: string;
  developer?: string;
  publisher?: string;

  // Reviews
  reviewScore?: number;
  reviewCount?: number;
  reviewDescription?: string;

  // Play time
  hltbMain?: number;
  hltbMainExtra?: number;
  hltbCompletionist?: number;
  hltbManual?: boolean;
  hltbMissCount?: number;
  /** Median total playtime (hours) from sampled Steam reviewers (SteamDB-style). */
  steamPlaytimeMedian?: number;
  /** Number of reviews the Steam playtime median is drawn from. */
  steamPlaytimeSampleSize?: number;
  /** Consecutive failed/too-small Steam review samples (detail-view auto-fetch guard). */
  steamPlaytimeMissCount?: number;
  /**
   * Stored purchase-basis preference (normalized). A lookup with no membership
   * row reads as 'auto'. Resolve the actual source with resolvePurchaseBasis.
   */
  playtimeSource?: PlaytimePreference;
  /** ISO time of the user's explicit basis selection; undefined = never chosen. */
  playtimeSourceChosenAt?: string;

  // User relationship
  isOwned: boolean;
  isWishlisted: boolean;
  isWatchlisted: boolean;
  isIgnored: boolean;
  /** True = on the Hoard wishlist but NOT the user's Steam wishlist (survives Steam sync). */
  wishlistedLocally: boolean;
  autoAlertDisabled: boolean;
  playtimeMinutes: number;
  personalInterest: number;
  /** Only a deliberate rating, unlike the scorer's neutral default. */
  explicitInterest?: number;
  lastPlayed?: string;

  // Backlog lifecycle (issue #12)
  /** Where the user is with an owned game. Defaults to 'unplayed'. */
  completionStatus?: CompletionStatus;
  /** Explicit Up-Next intent that overrides the derived bucket; undefined = derive. */
  backlogState?: BacklogState;
  /** User-assigned play priority (higher = sooner); undefined = unset. */
  priority?: number;
  /** ISO date the game first entered a played state. */
  startedAt?: string;
  /** ISO date the game was marked abandoned. */
  abandonedAt?: string;

  // Tags
  tags: string[];
  genres: string[];
  isCoop: boolean;
  isMultiplayer: boolean;

  // Current pricing
  currentPrice?: number;
  regularPrice?: number;
  discountPercent?: number;
  historicalLow?: number;
  isAtHistoricalLow?: boolean;
  bestStore?: string;
  storeUrl?: string;
  /** Hours since the latest price was last seen; undefined when it cannot be computed. */
  priceAgeHours?: number;
  /** Latest price is older than STALE_PRICE_HOURS, or its age is unknown (price-age.ts). */
  priceIsStale?: boolean;

  // Computed
  dollarsPerHour?: number;
  dealScore?: number;
  dealRating?: 'excellent' | 'great' | 'good' | 'okay' | 'poor';
  dealSummary?: string;
  /**
   * Pre-purchase condition at the current offer: hours of play that meet the
   * buyer's $/hr target. Not a duration estimate and not realized value
   * (`hoursToBreakEven`, which divides price paid on a game you own).
   */
  valueTargetState?: ValueTargetState;
  valueTargetHours?: number;
  valueTargetHourlyRate?: number;

  // Value received (owned games) — backward-looking "did I get my money's worth?"
  pricePaid?: number;
  /** Phase 3 — system estimate of price paid, captured at purchase, pending user confirmation. */
  pricePaidSuggested?: number;
  /** True when an un-dismissed price-paid suggestion exists and no real price is recorded yet. */
  hasPricePaidSuggestion?: boolean;
  /** YYYY-MM-DD the user bought the game (confirmed). Undefined = unknown. Detail view only. */
  purchasedAt?: string;
  /** YYYY-MM-DD the library sync detected the purchase; prefills the date field only. Detail view only. */
  purchasedAtSuggested?: string;
  valueReceivedTier?: ValueReceivedTier;
  valueReceivedLens?: ValueReceivedLens;
  completionRatio?: number;
  realizedDollarsPerHour?: number;
  hoursToBreakEven?: number;
  receivedExpectedValue?: boolean;
  valueReceivedSummary?: string;
  /** Post-play enjoyment rating (1-5); undefined = unrated → efficiency/time lens leads. */
  enjoymentRating?: number;
  /** Rating-led verdict headline ("Glad I played it"); set only when rated. */
  valueReceivedHeadline?: string;
  /** Efficiency qualifier ("paid a premium"); set only when it would otherwise be misread. */
  valueReceivedQualifier?: string;
  /** "Did the bet pay off?" — interest→enjoyment delta; set only when both were explicit. */
  betPayoff?: BetPayoff;

  // Release status
  isReleased?: boolean;
  isEarlyAccess?: boolean;

  // Data completeness
  dataCompleteness: 'full' | 'partial' | 'minimal';

  // Data freshness timestamps
  reviewLastUpdated?: string;
  hltbLastUpdated?: string;
  priceLastUpdated?: string;
  metadataLastUpdated?: string;

  // Date a new ATL was hit (populated for view='new-atls'/'recent-deals')
  atlHitDate?: string;
  /** UI hint for which deal-section badge to render. */
  dealBadge?: 'new-atl' | 'discount' | 'below-avg';
  /** % below 90-day average price (populated for view='heating-up'). */
  belowAvgPercent?: number;
  /**
   * Whether the current price is a new low, a repeat of an earlier sale, or not
   * judgeable (src/lib/scoring/priceRecurrence.ts). Set for the returned page's
   * games and on the detail response; undefined when the game has no price row.
   */
  priceRecurrence?: PriceRecurrence;

  // Source tracking — 'sync' (came from Steam library/wishlist sync) or 'lookup'
  // (created on-demand via the search Cmd+K Steam result click)
  source: 'sync' | 'lookup';

  // Price-history backfill state (detail view only) — drives the once-per-game
  // auto-backfill on the game detail page. NULL backfilledAt + missCount < 3 = eligible.
  priceHistoryBackfilledAt?: string;
  priceHistoryMissCount?: number;
}

/**
 * Filters for browsing games.
 */
export interface GameFilters {
  search?: string;
  view?: 'library' | 'wishlist' | 'watchlist' | 'recent-deals' | 'new-atls' | 'deepest-discounts' | 'heating-up';
  /** For view='recent-deals'|'new-atls': window in days to consider. */
  daysBack?: number;
  /** Game IDs to exclude from the result. Used to dedupe across deal-page sections. */
  excludeGameIds?: number[];
  owned?: boolean;
  played?: boolean; // Has any playtime
  playtimeStatus?: 'unplayed' | 'underplayed' | 'backlog' | 'play-again'; // unplayed=0min, underplayed=1-60min, backlog=unplayed OR barely started (<X% of HLTB), play-again=played significantly + dormant
  /** Lifecycle filter (issue #12). A single status, or an array to match any of several. */
  completionStatus?: CompletionStatus | CompletionStatus[];
  /** When true, exclude finished/closed-out games (beaten/completed/abandoned) — the backlog default. */
  excludeFinished?: boolean;
  /**
   * When true, leave out games the user marked Done (user_games.is_ignored) under any
   * playtime filter. The backlog page always sets it; library and wishlist never do.
   */
  hideDone?: boolean;
  maxHours?: number; // Max HLTB main hours
  minHours?: number;
  genres?: string[];
  tags?: string[];
  coop?: boolean;
  multiplayer?: boolean;
  minReview?: number; // Minimum review percentage
  maxReviewCount?: number; // Maximum review count (for Hidden Gems: exclude popular titles)
  maxPrice?: number;
  onSale?: boolean;
  minInterest?: number; // Minimum personal interest rating (1-5)
  strictFilters?: boolean; // When true, NULL values fail filters instead of passing
  excludeTags?: string[]; // Exclude games with these tags
  requireCompleteData?: boolean;
  hideUnreleased?: boolean;
  earlyAccess?: boolean;
  /** Owned-library value filter: true = only games the user has rated, false = only unrated. */
  rated?: boolean;
  /** Owned-library value filter: only games in this Value Received tier (matches the donut buckets). */
  valueReceivedTier?: ValueReceivedTier;
  sortBy?: 'title' | 'playtime' | 'review' | 'price' | 'dealScore' | 'hltbMain' | 'releaseDate' | 'lastPlayed' | 'atlHitDate' | 'discount' | 'belowAvgPercent' | 'valueWaiting' | 'pricePaid' | 'completionRatio' | 'realizedDollarsPerHour' | 'valueReceived';
  sortOrder?: 'asc' | 'desc';
}

/**
 * API response wrapper.
 */
export interface ApiResponse<T> {
  data: T;
  error?: string;
  meta?: {
    total?: number;
    page?: number;
    pageSize?: number;
  };
}
