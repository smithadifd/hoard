import type { LowDigestGroup } from '@/lib/scoring/recurrenceText';

/** One game inside a deal digest notification (the daily digest or a new-low burst). */
export interface DealDigestGame {
  gameId: number;
  title: string;
  currentPrice: number;
  discountPercent: number;
  store: string;
  storeUrl?: string | null;
  /** Daily digest group: new lows, repeats, then history too short to judge. Absent on older digests. */
  group?: LowDigestGroup;
  /** The line after the price ("New low · was $X.XX", ...). Absent on older digests. */
  detail?: string;
}

/** A digest opened from the bell: the notification's own title and its games. */
export interface DealDigest {
  title: string;
  games: DealDigestGame[];
}

const GROUPS: ReadonlySet<string> = new Set<LowDigestGroup>(['new', 'repeat', 'too-short']);

function isGroup(value: unknown): value is LowDigestGroup {
  return typeof value === 'string' && GROUPS.has(value);
}

/**
 * Pull the games array out of a digest notification's metadata, validating each
 * entry. Returns an empty array for anything that isn't a recognizable digest, so
 * callers can use a non-empty result both to detect a digest and to render it.
 */
export function parseDigestGames(metadata: Record<string, unknown> | null): DealDigestGame[] {
  if (!metadata || !Array.isArray(metadata.games)) return [];
  const games: DealDigestGame[] = [];
  for (const raw of metadata.games) {
    if (!raw || typeof raw !== 'object') continue;
    const g = raw as Record<string, unknown>;
    if (typeof g.gameId !== 'number' || typeof g.title !== 'string') continue;
    games.push({
      gameId: g.gameId,
      title: g.title,
      currentPrice: typeof g.currentPrice === 'number' ? g.currentPrice : 0,
      discountPercent: typeof g.discountPercent === 'number' ? g.discountPercent : 0,
      store: typeof g.store === 'string' ? g.store : '',
      storeUrl: typeof g.storeUrl === 'string' ? g.storeUrl : null,
      ...(isGroup(g.group) ? { group: g.group } : {}),
      ...(typeof g.detail === 'string' ? { detail: g.detail } : {}),
    });
  }
  return games;
}
