import type { EnrichedGame } from '@/types';
import { resolvePurchaseBasis, type PurchaseBasis } from '@/lib/scoring/engine';
import { toCents } from '@/lib/scoring/priceRecurrence';
import { formatRecurrenceLine, recurrenceLineText } from '@/lib/scoring/recurrenceText';

function cents(amount?: number | null): number | null {
  if (amount == null || amount < 0) return null;
  const value = toCents(amount);
  return Number.isSafeInteger(value) ? value : null;
}

export function usd(amount: number, exact = false): string {
  const text = amount.toFixed(2);
  return `$${exact ? text : text.replace(/\.00$/, '')}`;
}

export function duration(hours: number): string {
  if (hours < .1) return '<0.1h';
  const rounded = Number(hours.toFixed(1));
  return `${rounded === hours ? '' : '≈'}${rounded}h`;
}

const dateFormat = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
function snapshotDate(day?: string): string | null {
  if (!day || !/^\d{4}-\d\d-\d\d$/.test(day)) return null;
  const date = new Date(`${day}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(day) ? dateFormat.format(date) : null;
}

function positive(value?: number | null): value is number {
  return value != null && Number.isFinite(value) && value > 0;
}

export function basisFor(game: EnrichedGame, playtimePreference = game.playtimeSource): PurchaseBasis {
  return resolvePurchaseBasis({
    playtimePreference: playtimePreference ?? null,
    hltbMain: game.hltbMain ?? null,
    hltbManual: game.hltbManual ?? null,
    steamPlaytimeMedian: game.steamPlaytimeMedian ?? null,
    steamPlaytimeSampleSize: game.steamPlaytimeSampleSize ?? null,
    isReleased: game.isReleased ?? null,
  });
}

interface Goal {
  hours: number;
  rate: string;
}

export interface Offer {
  amount: number | null;
  paid: boolean;
  store?: string;
  url?: string;
  date: string | null;
  dateLabel: string | null;
  stale: boolean;
  /** Reference prices in cents, before any positioning or subtraction. */
  low: number | null;
  usual: number | null;
  previous: number | null;
  thin: boolean;
  conflict: boolean;
  position: number | null;
  diamond: boolean;
  notch: number | null;
  kind?: NonNullable<EnrichedGame['priceRecurrence']>['kind'];
  event: string | null;
  compactEvent: string | null;
  goal: Goal | null;
  ratio: number | null;
  estimateLabel: string;
  invalidTarget: boolean;
}

export function purchaseDisplay(game: EnrichedGame, basis = basisFor(game)): Offer {
  const current = cents(game.currentPrice);
  const paid = current != null && current > 0;
  const low = cents(game.historicalLow);
  const usual = cents(game.regularPrice);
  const stale = current != null && game.priceIsStale === true;
  const date = stale ? snapshotDate(game.priceLastUpdated) : null;
  const dateLabel = stale ? date ? `Price from ${date}` : 'Price date unknown' : null;
  const raw = paid ? game.priceRecurrence : null;
  const rec = raw?.previousLow != null && cents(raw.previousLow) == null ? { ...raw, previousLow: null } : raw;
  const line = formatRecurrenceLine(rec, game.isAtHistoricalLow === true);
  const kind = line ? rec?.kind : undefined;
  const thin = paid && (!rec || rec.kind === 'first-recorded' || rec.kind === 'unknown');
  const gap = paid && low != null && current > low ? current - low : null;
  const conflict = gap != null && (kind === 'new' || kind === 'repeat' || kind === 'unknown');
  const event = recurrenceLineText(line) ?? (gap != null && !thin ? `${usd(gap / 100)} above low` : null);
  const compactEvent = kind === 'unknown' ? event : line?.label ?? event;
  const position = paid && !conflict && low != null && usual != null && low <= current && current <= usual && usual > low
    ? (current - low) / (usual - low) : null;
  const diamond = position != null && !thin && !stale && current === low;
  const previous = kind === 'new' ? cents(rec?.previousLow) : null;
  const notch = position != null && previous != null && low != null && usual != null && previous > low && previous <= usual
    ? (previous - low) / (usual - low) : null;
  const amount = current == null ? null : current / 100;
  const goal = paid && game.valueTargetState === 'hours' && positive(game.valueTargetHours) && positive(game.valueTargetHourlyRate)
    ? { hours: game.valueTargetHours, rate: `${Number.isInteger(game.valueTargetHourlyRate * 100) ? usd(game.valueTargetHourlyRate) : `$${game.valueTargetHourlyRate}`}/h` } : null;
  const estimate = positive(basis.hours) ? basis.hours : null;
  const ratio = goal && estimate ? goal.hours / estimate : null;
  const source = basis.source === 'steam_reviews' ? 'Steam reviewers’ median' : 'main story';
  const estimateLabel = !estimate ? 'No hours estimate.' : ratio != null && ratio > 1
    ? `That’s longer than the ${duration(estimate)} estimate (${source}).`
    : `Estimate ${duration(estimate)} (${source}).`;
  return {
    amount, paid, store: game.bestStore, url: game.storeUrl, date, dateLabel, stale,
    low, usual, thin, conflict, position, diamond, previous, notch, kind, event, compactEvent,
    goal, ratio, estimateLabel, invalidTarget: paid && game.valueTargetState === 'invalid-target',
  };
}

/** Generous width of 12px text in pixels. Unknown letters count as full width. */
function textWidth(text: string): number {
  return [...text].reduce((sum, c) => sum + (/[ .,:;!|'’ijltI]/.test(c) ? 3.6 : /[fr/()-]/.test(c) ? 4.8
    : /[mwMW&%]/.test(c) ? 11.5 : /[a-z\d$<≈]/.test(c) ? 7.7 : /[A-Z]/.test(c) ? 9 : 12), 0);
}

/** Tag at or near an end of the line; anywhere else it leaves no wide side. */
export function nearEnd({ position }: Offer): boolean {
  return position == null || position <= .16 || position >= .84;
}

/**
 * Whether store and goal fit on one line each beside the 96px tag in a 228px
 * card, which has 204px inside its padding. A title longer than one line of
 * 16px text keeps the stacked layout.
 */
export function cueFitsNarrowCard(offer: Offer, title = ''): boolean {
  const { position, goal, ratio, stale, store = '' } = offer;
  if (!nearEnd(offer) || textWidth(title) * 16 / 12 > 204) return false;
  const p = position ?? 0;
  const free = (204 - 96) * Math.max(p, 1 - p) - (position == null && stale ? 20 : 0);
  const clock = ratio != null && ratio > 1 ? 28 : 20;
  const goalWidth = goal && !stale ? clock + textWidth(`${duration(goal.hours)} for ${goal.rate}`) : 0;
  return Math.max(goalWidth, textWidth(store)) <= free;
}

interface Estimate {
  hours: number;
  cost: number | null;
}

export interface Hours {
  hltb: Estimate | null;
  steam_reviews: Estimate | null;
  goal: Goal | null;
  invalidTarget: boolean;
  price: string | null;
}

export function purchaseHours(game: EnrichedGame, basis: PurchaseBasis, offer: Offer): Hours {
  function preview(source: 'hltb' | 'steam_reviews') {
    const resolved = basis.source === source || basis.preference === source ? basis : basisFor(game, source);
    if (resolved.source !== source || !positive(resolved.hours)) return null;
    const cost = offer.paid ? game.currentPrice! / resolved.hours : null;
    return { hours: resolved.hours, cost: cost != null && Number.isFinite(cost) ? cost : null };
  }
  return {
    hltb: preview('hltb'), steam_reviews: preview('steam_reviews'), goal: offer.goal,
    invalidTarget: offer.invalidTarget,
    price: offer.paid ? `At ${usd(offer.amount!)}${offer.stale ? ` · ${offer.date ?? 'Date unknown'}` : ''}` : null,
  };
}
