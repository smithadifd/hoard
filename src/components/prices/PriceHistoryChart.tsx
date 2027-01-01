'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  Tooltip,
  ReferenceLine,
  CartesianGrid,
} from 'recharts';
import { Download, TrendingDown } from 'lucide-react';
import { useApiMutation } from '@/hooks/useApiMutation';
import { PriceHistoryEmpty } from './PriceHistoryEmpty';
import { usePriceHistory } from './PriceHistoryProvider';

interface PriceSnapshot {
  snapshotDate: string;
  priceCurrent: number;
  priceRegular: number;
  historicalLowPrice: number | null;
  store: string;
  discountPercent: number;
  /** From an earlier IsThereAnyDeal entry of the game: drawn muted, and never counted. */
  isEarlierLink: boolean;
}

interface PriceHistoryChartProps {
  gameId: number;
  /** Undefined retains the history scan. Null explicitly withholds the reference. */
  purchaseLow?: number | null;
}

/** The last finished price read, and which game and reload it answered. */
interface PriceRead {
  gameId: number;
  reloadKey: number;
  /** After a failed read, still the rows of the last good read of this game. */
  rows: PriceSnapshot[];
  failed: boolean;
}

const NO_ROWS: PriceSnapshot[] = [];

const RANGES = [
  { label: '30d', days: 30 },
  { label: '90d', days: 90 },
  { label: '1y', days: 365 },
  { label: '2y', days: 365 * 2 },
  { label: '5y', days: 365 * 5 },
  { label: 'All', days: Infinity },
] as const;

const BACKFILL_DEPTHS = [
  { label: '1 year', value: '1y' },
  { label: '3 years', value: '3y' },
  { label: 'All available', value: 'all' },
] as const;

type BackfillDepth = (typeof BACKFILL_DEPTHS)[number]['value'];

const PRIMARY_AMBER = 'var(--chart-price)';
const TEAL = 'var(--price-low)';
const MUTED_FG = 'var(--chart-muted)';
const BORDER_COLOR = 'var(--chart-grid)';
/** A closed circle, also on a dashed line. */
const LONE_DOT = { strokeDasharray: 'none' };

// Each point is drawn by one pair of lines only: the current one or the muted one.
const currentPrice = (p: PriceSnapshot) => (p.isEarlierLink ? null : p.priceCurrent);
const currentRegular = (p: PriceSnapshot) => (p.isEarlierLink ? null : p.priceRegular);
const earlierPrice = (p: PriceSnapshot) => (p.isEarlierLink ? p.priceCurrent : null);
const earlierRegular = (p: PriceSnapshot) => (p.isEarlierLink ? p.priceRegular : null);

function formatDate(dateStr: string): string {
  const d = new Date(dateStr + 'T00:00:00');
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function formatFullDate(dateStr: string): string {
  const d = new Date(dateStr + 'T00:00:00');
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatMonthYear(dateStr: string): string {
  const d = new Date(dateStr + 'T00:00:00');
  return d.toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
}

function formatYear(dateStr: string): string {
  return dateStr.slice(0, 4);
}

function daysBetween(a: Date, b: Date): number {
  return Math.floor(Math.abs(b.getTime() - a.getTime()) / (1000 * 60 * 60 * 24));
}

/** Monday-start ISO week key (YYYY-MM-DD of the Monday). */
function weekKey(dateStr: string): string {
  const d = new Date(dateStr + 'T00:00:00Z');
  const dow = d.getUTCDay(); // 0 = Sun, 1 = Mon, ...
  const mondayOffset = dow === 0 ? -6 : 1 - dow;
  d.setUTCDate(d.getUTCDate() + mondayOffset);
  return d.toISOString().slice(0, 10);
}

/** YYYY-MM-01 month key. */
function monthKey(dateStr: string): string {
  return dateStr.slice(0, 7) + '-01';
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Bucket snapshots by week or month for long ranges, picking the minimum sale
 * price and median regular price per bucket. Preserves the chronological order
 * Recharts expects. Prices of an earlier entry get a bucket of their own, so the
 * week or month in which the entry changed has two.
 */
function bucketSnapshots(
  snapshots: PriceSnapshot[],
  granularity: 'day' | 'week' | 'month',
): PriceSnapshot[] {
  if (granularity === 'day') return snapshots;

  const keyFn = granularity === 'week' ? weekKey : monthKey;
  const buckets = new Map<string, PriceSnapshot[]>();
  for (const s of snapshots) {
    const key = `${keyFn(s.snapshotDate)} ${s.isEarlierLink ? 0 : 1}`;
    const list = buckets.get(key);
    if (list) list.push(s);
    else buckets.set(key, [s]);
  }

  const result: PriceSnapshot[] = [];
  for (const [, list] of Array.from(buckets.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    const minSale = Math.min(...list.map((s) => s.priceCurrent));
    const minSnapshot = list.find((s) => s.priceCurrent === minSale)!;
    result.push({
      snapshotDate: keyFn(minSnapshot.snapshotDate),
      priceCurrent: minSale,
      priceRegular: median(list.map((s) => s.priceRegular)),
      historicalLowPrice: minSnapshot.historicalLowPrice,
      store: minSnapshot.store,
      discountPercent: minSnapshot.discountPercent,
      isEarlierLink: minSnapshot.isEarlierLink,
    });
  }
  return result;
}

function sinceFor(depth: BackfillDepth): string {
  if (depth === 'all') return 'all';
  const now = new Date();
  if (depth === '1y') now.setFullYear(now.getFullYear() - 1);
  else if (depth === '3y') now.setFullYear(now.getFullYear() - 3);
  return now.toISOString();
}

interface TooltipPayloadItem {
  value: number;
  name: string;
  color: string;
  payload: PriceSnapshot;
}

function CustomTooltip({ active, payload, label }: {
  active?: boolean;
  payload?: TooltipPayloadItem[];
  label?: string;
}) {
  if (!active || !payload?.length) return null;

  const snapshot = payload[0].payload;
  const hasDiscount = snapshot.discountPercent > 0;

  return (
    <div className="rounded-md border border-chart-hairline bg-chart-card px-3 py-2 text-xs shadow-md">
      <p className="font-medium text-foreground mb-1">
        {label ? formatDate(label) : ''}
      </p>
      <div className="space-y-0.5">
        <p className={snapshot.isEarlierLink ? 'text-chart-muted' : 'text-chart-price'}>
          Price: ${snapshot.priceCurrent.toFixed(2)}
          {hasDiscount && (
            <span className="text-muted-foreground ml-1">
              (-{snapshot.discountPercent}%)
            </span>
          )}
        </p>
        <p className="text-muted-foreground">
          Regular: ${snapshot.priceRegular.toFixed(2)}
        </p>
        <p className="text-muted-foreground">Store: {snapshot.store}</p>
        {snapshot.isEarlierLink && (
          <p className="text-muted-foreground">From an earlier IsThereAnyDeal entry</p>
        )}
      </div>
    </div>
  );
}

function ChartSkeleton() {
  return <div className="w-full h-64 animate-pulse bg-muted rounded" />;
}

/** `events` is always `inserted + skipped + unusable`. */
interface BackfillCounts {
  events: number;
  inserted: number;
  /** Not added: there was already a price from that store and day, maybe a different one. */
  skipped: number;
  /** No price, shop or date, or not in USD. */
  unusable: number;
}

interface BackfillResponse {
  data: BackfillCounts & { gameId: number };
}

/** What a finished press returned, and the period it asked for. */
interface BackfillOutcome extends BackfillCounts {
  depth: BackfillDepth;
}

/**
 * Says only what the counts prove. `stillOneDay` is a claim about the stored
 * days, so it may be true only once the chart has read them again.
 */
function backfillMessage(outcome: BackfillOutcome, stillOneDay: boolean): string {
  const { events, inserted, skipped, unusable, depth } = outcome;

  if (inserted > 0) {
    return stillOneDay
      ? `Added ${inserted} price${inserted === 1 ? '' : 's, all'} from the same day. The chart needs prices from two days.`
      : `Added ${inserted} price point${inserted === 1 ? '' : 's'} (${events} events scanned).`;
  }
  if (events === 0) {
    return `IsThereAnyDeal returned no price history for ${depth === 'all' ? 'this game' : 'the chosen period'}.`;
  }
  if (skipped > 0) {
    return skipped === 1
      ? 'Nothing new: for the 1 usable price change from IsThereAnyDeal, Hoard already has a price from the same store and day.'
      : `Nothing new: for the ${skipped} usable price changes from IsThereAnyDeal, Hoard already has a price from the same store and day.`;
  }
  return unusable === 1
    ? 'IsThereAnyDeal returned 1 price change, but Hoard cannot use it.'
    : `IsThereAnyDeal returned ${unusable} price changes, but none that Hoard can use.`;
}

function BackfillControl({
  gameId,
  onComplete,
  hasExistingData = false,
  stillOneDay = false,
  quiet = false,
}: {
  gameId: number;
  onComplete: () => void;
  hasExistingData?: boolean;
  /** True only when the latest chart read succeeded and found one day of prices. */
  stillOneDay?: boolean;
  /** Upkeep beside a chart that already has data, not the thing to do. */
  quiet?: boolean;
}) {
  const [depth, setDepth] = useState<BackfillDepth>('all');
  const [outcome, setOutcome] = useState<BackfillOutcome | null>(null);

  const { mutate, isPending, error } = useApiMutation<
    { since: string },
    BackfillResponse
  >(`/api/games/${gameId}/prices/history`, {
    onSuccess: (resp) => {
      // Both updates land in one render, so the read from before the press is
      // never taken for the reload after it.
      setOutcome({ ...resp.data, depth });
      onComplete();
    },
  });

  const idleLabel = hasExistingData ? 'Refresh from ITAD' : 'Backfill from ITAD';

  return (
    <div className="flex flex-wrap items-center gap-2">
      <select
        value={depth}
        onChange={(e) => setDepth(e.target.value as BackfillDepth)}
        disabled={isPending}
        className="rounded-md border border-chart-hairline bg-card px-2 py-1 text-xs"
        aria-label="Backfill depth"
      >
        {BACKFILL_DEPTHS.map((d) => (
          <option key={d.value} value={d.value}>{d.label}</option>
        ))}
      </select>
      <button
        type="button"
        onClick={() => {
          setOutcome(null);
          mutate({ since: sinceFor(depth) });
        }}
        disabled={isPending}
        className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-opacity hover:opacity-90 disabled:opacity-60 ${quiet ? 'bg-accent text-foreground' : 'bg-primary text-primary-foreground'}`}
      >
        <Download className="h-3.5 w-3.5" />
        {isPending ? 'Backfilling…' : idleLabel}
      </button>
      {error && <span className="text-xs text-destructive">{error}</span>}
      {outcome && !error && (
        <span className="text-xs text-muted-foreground">{backfillMessage(outcome, stillOneDay)}</span>
      )}
    </div>
  );
}

export function PriceHistoryChart({ gameId, purchaseLow }: PriceHistoryChartProps) {
  const { reloadKey, reloadChart } = usePriceHistory();
  const [lastRead, setLastRead] = useState<PriceRead | null>(null);
  const read = lastRead?.gameId === gameId ? lastRead : null;
  const data = read?.rows ?? NO_ROWS;
  // `userSelectedRange === null` means "follow auto-default" (widest range that fits the data).
  const [userSelectedRange, setUserSelectedRange] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/games/${gameId}/prices?limit=5000`)
      .then(async res => {
        if (!res.ok) throw new Error(`Price read failed: ${res.status}`);
        const json = (await res.json()) as { data: PriceSnapshot[] };
        const rows = [...json.data].reverse();
        if (!cancelled) setLastRead({ gameId, reloadKey, rows, failed: false });
      })
      .catch(() => {
        if (cancelled) return;
        setLastRead(last => ({
          gameId,
          reloadKey,
          rows: last?.gameId === gameId ? last.rows : [],
          failed: true,
        }));
      });
    return () => { cancelled = true; };
  }, [gameId, reloadKey]);

  // Compute auto-default range from data span. The user's explicit pick wins when present.
  const autoDefaultRange = useMemo(() => {
    if (data.length < 2) return 90;
    const span = daysBetween(new Date(data[0].snapshotDate + 'T00:00:00'), new Date());
    let target = 30;
    for (const r of RANGES) {
      if (r.days === Infinity) {
        if (span > 365 * 5) target = Infinity;
        continue;
      }
      if (r.days <= span) target = r.days;
    }
    return target;
  }, [data]);

  const selectedRange = userSelectedRange ?? autoDefaultRange;

  // Bucket long ranges: weekly for >1y, monthly for >3y. Done unconditionally so
  // the hook order is stable across loading/empty/data states.
  const { chartData, granularity, hasData } = useMemo(() => {
    const now = new Date();
    const filtered = selectedRange === Infinity
      ? data
      : data.filter(d => daysBetween(new Date(d.snapshotDate + 'T00:00:00'), now) <= selectedRange);
    const raw = filtered.length >= 2 ? filtered : data;
    if (raw.length < 2) {
      return { chartData: raw, granularity: 'day' as const, hasData: false };
    }
    const span = daysBetween(
      new Date(raw[0].snapshotDate + 'T00:00:00'),
      new Date(raw[raw.length - 1].snapshotDate + 'T00:00:00'),
    );
    const g: 'day' | 'week' | 'month' = span > 365 * 3 ? 'month' : span > 365 ? 'week' : 'day';
    return { chartData: bucketSnapshots(raw, g), granularity: g, hasData: true };
  }, [data, selectedRange]);

  const handleRangeClick = useCallback((days: number) => {
    setUserSelectedRange(days);
  }, []);

  if (!read) return <ChartSkeleton />;

  if (data.length === 0) {
    if (read.failed) return <p className="text-sm text-muted-foreground">Failed to load price history</p>;
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-8 text-center text-muted-foreground">
        <TrendingDown className="h-8 w-8 opacity-50" />
        <PriceHistoryEmpty host="chart" reloading={read.reloadKey !== reloadKey} />
      </div>
    );
  }

  const notLatest = read.failed && (
    <p className="text-xs text-muted-foreground mt-2">Could not load the latest prices.</p>
  );

  if (!hasData && data.length < 2) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-8 text-center text-muted-foreground">
        <TrendingDown className="h-8 w-8 opacity-50" />
        <div>
          <p className="text-sm">Hoard has prices from only one day for this game.</p>
          <p className="text-xs mt-1">
            Pull in ITAD&apos;s historical prices to see trends right away:
          </p>
        </div>
        <BackfillControl
          gameId={gameId}
          onComplete={reloadChart}
          stillOneDay={read.reloadKey === reloadKey && !read.failed}
        />
        {notLatest}
      </div>
    );
  }

  const tickFormatter =
    granularity === 'month' ? formatYear : granularity === 'week' ? formatMonthYear : formatDate;

  // Prices of an earlier entry come only before this day.
  const earliestDate = data.find((d) => !d.isEarlierLink)?.snapshotDate;
  const earliestLabel = earliestDate
    ? new Date(earliestDate + 'T00:00:00').toLocaleDateString('en-US', {
        month: 'short',
        year: 'numeric',
      })
    : null;

  // A line needs two points: a lone one shows only as a dot.
  const earlierPoints = chartData.filter((d) => d.isEarlierLink).length;
  const earlierDot = earlierPoints === 1 && LONE_DOT;
  const currentDot = chartData.length - earlierPoints === 1 && LONE_DOT;

  // Find the most recent non-null historicalLowPrice (older backfilled rows leave it null)
  const historicalLow = purchaseLow !== undefined ? purchaseLow : (() => {
    for (let i = data.length - 1; i >= 0; i--) {
      if (!data[i].isEarlierLink && data[i].historicalLowPrice != null) return data[i].historicalLowPrice;
    }
    return null;
  })();

  const onPurchase = purchaseLow !== undefined;
  const backfill = <BackfillControl gameId={gameId} onComplete={reloadChart} hasExistingData quiet={onPurchase} />;

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex flex-wrap gap-1">
          {RANGES.map(range => (
            <button
              key={range.label}
              onClick={() => handleRangeClick(range.days)}
              className={`px-2.5 py-1 text-xs rounded-md transition-colors ${
                selectedRange === range.days
                  ? 'bg-primary text-primary-foreground'
                  : 'bg-secondary text-secondary-foreground hover:bg-accent'
              }`}
            >
              {range.label}
            </button>
          ))}
        </div>
        {!onPurchase && backfill}
      </div>

      {!onPurchase && earliestLabel && (
        <p className="text-xs text-muted-foreground mb-2">
          Historical data from {earliestLabel}
        </p>
      )}

      <div className="flex flex-wrap gap-x-4 gap-y-1 mb-2 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <span className="inline-block w-4 h-0.5 rounded bg-chart-price" />
          Sale Price
        </span>
        <span className="flex items-center gap-1.5">
          <span className="inline-block w-4 h-0.5 rounded border-t border-dashed border-chart-muted" />
          Regular Price
        </span>
        {historicalLow != null && (
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-4 h-0.5 rounded border-t border-dashed border-price-low" />
            {purchaseLow === undefined
              ? `All-Time Low ($${historicalLow.toFixed(2)})`
              : `Best recorded price · $${historicalLow.toFixed(2)}`}
          </span>
        )}
      </div>

      <div className="w-full h-64">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={chartData} margin={{ top: 5, right: 10, left: 0, bottom: 5 }}>
            <CartesianGrid strokeDasharray="3 3" stroke={BORDER_COLOR} />
            <XAxis
              dataKey="snapshotDate"
              tickFormatter={tickFormatter}
              tick={{ fill: MUTED_FG, fontSize: 12 }}
              stroke={BORDER_COLOR}
              minTickGap={32}
            />
            <YAxis
              tickFormatter={v => `$${v}`}
              tick={{ fill: MUTED_FG, fontSize: 12 }}
              stroke={BORDER_COLOR}
              domain={['auto', 'auto']}
              width={50}
            />
            <Tooltip content={<CustomTooltip />} />

            <Area
              isAnimationActive={false}
              type="stepAfter"
              dataKey={earlierRegular}
              stroke={MUTED_FG}
              strokeOpacity={0.3}
              strokeDasharray="4 4"
              fill="none"
              dot={earlierDot}
              name="Earlier entry, regular"
            />

            <Area
              isAnimationActive={false}
              type="stepAfter"
              dataKey={earlierPrice}
              stroke={MUTED_FG}
              strokeOpacity={0.5}
              fill={MUTED_FG}
              fillOpacity={0.05}
              strokeWidth={2}
              dot={earlierDot}
              name="Earlier entry, price"
            />

            <Area
              isAnimationActive={false}
              type="stepAfter"
              dataKey={currentRegular}
              stroke={MUTED_FG}
              strokeDasharray="4 4"
              fill="none"
              dot={currentDot}
              name="Regular"
            />

            <Area
              isAnimationActive={false}
              type="stepAfter"
              dataKey={currentPrice}
              stroke={PRIMARY_AMBER}
              fill={PRIMARY_AMBER}
              fillOpacity={0.15}
              strokeWidth={2}
              dot={currentDot}
              name="Price"
            />

            {historicalLow != null && (
              <ReferenceLine
                y={historicalLow}
                ifOverflow={purchaseLow === undefined ? 'discard' : 'extendDomain'}
                stroke={TEAL}
                strokeDasharray="6 3"
              />
            )}
          </AreaChart>
        </ResponsiveContainer>
      </div>
      {data[0].isEarlierLink && earliestDate && (
        <p className="text-xs text-muted-foreground mt-2">
          Prices before {formatFullDate(earliestDate)} come from an earlier IsThereAnyDeal entry and may be for
          another edition. Hoard does not use them for lows, scores or alerts.
        </p>
      )}
      {onPurchase && <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        {earliestLabel && <p className="text-xs text-muted-foreground">Historical data from {earliestLabel}</p>}
        {backfill}
      </div>}
      {notLatest}
    </div>
  );
}
