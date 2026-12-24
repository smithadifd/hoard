'use client';

import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import Link from 'next/link';
import { AlertCircle, CheckCircle, Loader2, Search } from 'lucide-react';
import { StalePriceLabel } from '@/components/prices/StalePriceLabel';
import { purchaseBasisLabel } from '@/lib/scoring/engine';
import type { BasisFigures, BasisPreview, BasisPreviewRow } from '@/lib/scoring/basisPreview';
import { BASIS_SWITCH_MAX_ENTRIES } from '@/lib/validations';

const ENDPOINT = '/api/games/purchase-basis';
const PAGE_SIZE = 50;

type RowFilter = 'changes' | 'same' | 'all';

const FILTERS: Array<{ value: RowFilter; label: string }> = [
  { value: 'changes', label: 'Changes now' },
  { value: 'same', label: 'No change yet' },
  { value: 'all', label: 'All' },
];

interface SwitchEntry {
  gameId: number;
  token: string;
}

interface NamedGame {
  gameId: number;
  title: string;
}

/** Where focus goes after a press on a button that can disappear. */
interface FocusRequest {
  /** Position in the list of the row to focus, or null for the list area itself. */
  index: number | null;
  preventScroll: boolean;
}

/** What the last confirm came to. */
type Notice =
  | { kind: 'success'; games: NamedGame[]; appliedCount: number; alreadyCount: number }
  | { kind: 'stale'; message: string; changed: NamedGame[]; submitted: number[] }
  | { kind: 'refused'; message: string; afterUnknown: boolean }
  | { kind: 'unknown'; entries: SwitchEntry[]; games: NamedGame[] };

const buttonBase =
  'inline-flex items-center justify-center gap-2 px-4 py-2 min-h-[44px] rounded-md text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 disabled:cursor-not-allowed';
const primaryButton = `${buttonBase} bg-primary text-primary-foreground hover:bg-primary/90`;
const secondaryButton = `${buttonBase} bg-secondary text-secondary-foreground hover:bg-secondary/80`;
// The action bar covers the bottom of the scroll area; keep a focused control above it.
// 224px covers the tab bar, the phone's bottom safe area (about 34px) and an action bar
// whose text wraps above its buttons, with one spare line. Its own buttons do not need it.
const clearOfBar = 'scroll-mb-56';

function games(count: number): string {
  return `${count} game${count === 1 ? '' : 's'}`;
}

function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
}

function formatHours(hours: number): string {
  return `${Math.round(hours * 10) / 10}h`;
}

function hoursText(figures: BasisFigures): string {
  if (figures.hours === null) return 'No estimate';
  if (figures.hours <= 0) return '0h stored, not usable';
  return formatHours(figures.hours);
}

/** Why there is no score or $/hr, or null when the price is usable. */
function priceGap(row: BasisPreviewRow): string | null {
  if (row.priceCurrent === null) return 'No price yet';
  if (row.priceCurrent <= 0) return 'Free now';
  return null;
}

function rateText(row: BasisPreviewRow, figures: BasisFigures): string {
  const gap = priceGap(row);
  if (gap) return gap;
  return figures.dollarsPerHour === null ? 'No estimate' : `$${figures.dollarsPerHour.toFixed(2)}`;
}

function scoreChangeText(row: BasisPreviewRow): string {
  const before = row.current.score;
  const after = row.automatic.score;
  if (before === null || after === null) return `No score: ${(priceGap(row) ?? 'No price yet').toLowerCase()}`;
  if (before === after) return `Score ${before}, no change`;
  return `Score ${before} → ${after}, ${after > before ? 'up' : 'down'} ${Math.abs(after - before)}`;
}

function rankText(row: BasisPreviewRow, rankedCount: number): string {
  if (row.rankBefore === null || row.rankAfter === null) return 'Not ranked';
  const total = `of ${rankedCount} on your wishlist`;
  return row.rankBefore === row.rankAfter
    ? `${ordinal(row.rankBefore)} ${total}, no change`
    : `${ordinal(row.rankBefore)} → ${ordinal(row.rankAfter)} ${total}`;
}

/** Hours the current basis supplies that Automatic would not. */
function losesEstimate(row: BasisPreviewRow): boolean {
  return row.current.hours !== null && row.current.hours > 0 && row.automatic.hours === null;
}

function stateSentence(row: BasisPreviewRow): string | null {
  const { current, automatic } = row;
  switch (row.medianStatus) {
    case 'unreleased':
      return "Automatic ignores reviewers' playtime until release.";
    case 'too_few': {
      const base = 'The stored median comes from too few reviews for Automatic to use.';
      return losesEstimate(row)
        ? `${base} Switching removes this estimate until there are enough reviews.`
        : base;
    }
    case 'none':
      return automatic.hours !== null
        ? `No reviewers' median yet. Automatic keeps using your ${formatHours(automatic.hours)} story time, then moves to the median when Hoard has one.`
        : 'No estimate either way yet. Automatic will use the median when Hoard has one.';
    case 'usable':
      if (current.source === 'steam_reviews') {
        return "Already uses the reviewers' median. Automatic keeps it even if story hours are added later.";
      }
      if (current.storyOrigin === 'manual' && current.hours !== null && current.hours > 0) {
        return `Your ${formatHours(current.hours)} stays saved. Automatic uses it only when there is no usable median.`;
      }
      return null;
  }
}

function Figures({ heading, row, figures, preference }: {
  heading: string;
  row: BasisPreviewRow;
  figures: BasisFigures;
  preference: 'hltb' | 'auto';
}) {
  const label = purchaseBasisLabel({ ...figures, preference, fellBack: false });
  return (
    <section aria-label={`${heading}: ${row.title}`} className="rounded-lg bg-background p-3 min-w-0">
      <h3 className="text-xs font-semibold text-muted-foreground">{heading}</h3>
      <p className="mt-1 text-sm break-words">{label}</p>
      <dl className="mt-2 space-y-1 text-sm">
        <div className="flex justify-between gap-3">
          <dt className="text-muted-foreground">Hours</dt>
          <dd className="text-right">{hoursText(figures)}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-muted-foreground">Estimated price per hour</dt>
          <dd className="text-right">{rateText(row, figures)}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-muted-foreground">Score</dt>
          <dd className="text-right">{figures.score ?? priceGap(row) ?? 'No price yet'}</dd>
        </div>
      </dl>
    </section>
  );
}

function PreviewCard({ row, rankedCount, checked, disabled, changed, onToggle }: {
  row: BasisPreviewRow;
  rankedCount: number;
  checked: boolean;
  disabled: boolean;
  changed: boolean;
  onToggle: () => void;
}) {
  const sentence = stateSentence(row);
  const tags = [
    row.isWishlisted ? 'Wishlist' : null,
    row.isOwned ? 'Owned' : null,
    row.isWatchlisted ? 'Watchlist' : null,
  ].filter((tag) => tag !== null);
  return (
    <li data-testid="basis-row" className="rounded-xl bg-card p-4 space-y-3">
      <div className="flex items-start gap-2">
        <label className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center">
          <input
            type="checkbox"
            checked={checked}
            onChange={onToggle}
            disabled={disabled}
            aria-label={`Switch ${row.title} to Automatic`}
            className={`h-5 w-5 accent-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${clearOfBar}`}
          />
        </label>
        <div className="min-w-0 flex-1">
          <Link
            href={`/games/${row.gameId}`}
            className={`inline-flex min-h-[44px] items-center text-sm font-medium [overflow-wrap:anywhere] hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-ring ${clearOfBar}`}
          >
            {row.title}
          </Link>
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            {tags.map((tag) => (
              <span key={tag} className="rounded bg-secondary px-1.5 py-0.5">{tag}</span>
            ))}
            <span>{priceGap(row) ?? `$${(row.priceCurrent ?? 0).toFixed(2)}`}</span>
            <StalePriceLabel stale={row.priceIsStale} ageHours={row.priceAgeHours} />
          </p>
          {changed && <p className="mt-1 text-xs font-semibold text-gold">Changed, review again</p>}
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Figures heading="Now" row={row} figures={row.current} preference="hltb" />
        <Figures heading="With Automatic" row={row} figures={row.automatic} preference="auto" />
      </div>
      <div className="space-y-1 text-sm">
        <p className="font-medium">{scoreChangeText(row)}</p>
        <p className="text-muted-foreground">{rankText(row, rankedCount)}</p>
        {sentence && <p className="text-muted-foreground">{sentence}</p>}
      </div>
    </li>
  );
}

function GameLinks({ items }: { items: NamedGame[] }) {
  return (
    // 352px, taller than clearOfBar plus a title of six lines (344px). The margin applies
    // inside this scroll box too: in a shorter one the browser lines up the bottom of the
    // margin and pushes the top of the focused title out. A top margin does not change that.
    <ul className="mt-2 max-h-[22rem] overflow-y-auto">
      {items.map((game) => (
        <li key={game.gameId}>
          <Link
            href={`/games/${game.gameId}`}
            className={`inline-flex min-h-[44px] items-center text-sm underline [overflow-wrap:anywhere] focus:outline-none focus-visible:ring-2 focus-visible:ring-ring ${clearOfBar}`}
          >
            {game.title}
          </Link>
        </li>
      ))}
    </ul>
  );
}

function successText(notice: Extract<Notice, { kind: 'success' }>): string {
  const { appliedCount, alreadyCount } = notice;
  if (appliedCount === 0) return `${games(alreadyCount)} had already been switched to Automatic.`;
  const already = alreadyCount > 0 ? ` ${games(alreadyCount)} had already been switched.` : '';
  return `Switched ${games(appliedCount)} to Automatic.${already}`;
}

/** Read the preview again. Null on any failure. */
async function fetchPreview(): Promise<BasisPreview | null> {
  try {
    const response = await fetch(ENDPOINT, { cache: 'no-store' });
    if (!response.ok) return null;
    const body = (await response.json()) as { data?: BasisPreview };
    return body.data ?? null;
  } catch {
    return null;
  }
}

/**
 * Preview what the Automatic purchase basis would change for older games, and
 * switch only the ones the user selects and confirms.
 *
 * Nothing starts selected, and only "Switch N games" sends a write. A confirm is
 * one request, never split, because the server applies it all or not at all. A
 * rejected confirm reloads the preview and clears what changed; it is never sent
 * again without a new review. When the reply is lost, "Try again" sends the same
 * request, which the server treats as a repeat.
 */
export function BasisSwitchPreview({ initialPreview }: { initialPreview: BasisPreview | null }) {
  const demoMode = process.env.NEXT_PUBLIC_DEMO_MODE === 'true';
  const [preview, setPreview] = useState(initialPreview);
  const [loadFailed, setLoadFailed] = useState(initialPreview === null);
  const [refreshing, setRefreshing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [changedIds, setChangedIds] = useState<ReadonlySet<number>>(new Set());
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<RowFilter>('changes');
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [reviewing, setReviewing] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [focusRequest, setFocusRequest] = useState<FocusRequest | null>(null);

  const reviewButtonRef = useRef<HTMLButtonElement>(null);
  const panelHeadingRef = useRef<HTMLHeadingElement>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const loadErrorRef = useRef<HTMLDivElement>(null);
  const hadPreviewRef = useRef(initialPreview !== null);
  const listAreaRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const emptyButtonRef = useRef<HTMLButtonElement>(null);

  // Every press makes a new request, so this runs once per press and never for another
  // render. It stays above the other focus effects: the last one to run keeps the focus.
  useEffect(() => {
    if (!focusRequest) return;
    const { index, preventScroll } = focusRequest;
    if (index === null) {
      listAreaRef.current?.focus({ preventScroll });
      return;
    }
    // The checkbox comes first in its row. A disabled one cannot take focus; the title link can.
    const inRow = listRef.current?.children[index]?.querySelector<HTMLElement>('input:not(:disabled), a[href]');
    (inRow ?? emptyButtonRef.current)?.focus({ preventScroll });
  }, [focusRequest]);
  useEffect(() => {
    if (reviewing) panelHeadingRef.current?.focus();
  }, [reviewing]);
  // The empty screen is a separate tree, so a refresh that empties the list
  // mounts the notice again and would drop its focus.
  const isEmpty = !preview?.rows.length;
  useEffect(() => {
    if (notice) noticeRef.current?.focus();
  }, [notice, isEmpty]);
  useEffect(() => {
    // Not on the first render: a page that opens with an error keeps focus at the top.
    if (loadFailed && hadPreviewRef.current) loadErrorRef.current?.focus();
  }, [loadFailed]);

  const rows = useMemo(() => preview?.rows ?? [], [preview]);
  const searched = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return needle ? rows.filter((row) => row.title.toLowerCase().includes(needle)) : rows;
  }, [rows, search]);
  const byFilter: Record<RowFilter, BasisPreviewRow[]> = {
    changes: searched.filter((row) => row.changesNow),
    same: searched.filter((row) => !row.changesNow),
    all: searched,
  };
  const matching = byFilter[filter];
  const matchingIds = new Set(matching.map((row) => row.gameId));
  const selectedRows = rows.filter((row) => selected.has(row.gameId));
  const hiddenCount = selectedRows.filter((row) => !matchingIds.has(row.gameId)).length;
  const atLimit = selected.size >= BASIS_SWITCH_MAX_ENTRIES;
  const resultUnknown = notice?.kind === 'unknown';
  const locked = submitting || refreshing || loadFailed || resultUnknown;
  const panelOpen = reviewing && selected.size > 0;

  const showFiltered = (next: { search?: string; filter?: RowFilter }) => {
    if (next.search !== undefined) setSearch(next.search);
    if (next.filter !== undefined) setFilter(next.filter);
    setVisibleCount(PAGE_SIZE);
  };

  /** Keep the user's place when the pressed button may disappear. */
  const focusRowAfter = (event: MouseEvent, index: number) => {
    // detail counts pointer clicks and is 0 for a key press. A pointer user's page must not jump.
    setFocusRequest({ index, preventScroll: event.detail > 0 });
  };

  const toggle = (gameId: number) => {
    const next = new Set(selected);
    if (!next.delete(gameId)) next.add(gameId);
    setSelected(next);
    if (next.size === 0) setReviewing(false);
    if (changedIds.has(gameId)) setChangedIds(new Set([...changedIds].filter((id) => id !== gameId)));
  };

  const selectMatching = () => {
    const next = new Set(selected);
    for (const row of matching) {
      if (next.size >= BASIS_SWITCH_MAX_ENTRIES) break;
      next.add(row.gameId);
    }
    setSelected(next);
    setChangedIds(new Set([...changedIds].filter((id) => !next.has(id))));
  };

  const clearSelection = (event: MouseEvent) => {
    setSelected(new Set());
    setReviewing(false);
    if (event.detail > 0) {
      // The first row can be far off screen for a pointer user, and Space would then select
      // a game unseen. From the list area Space only scrolls, and Tab goes to its first control.
      setFocusRequest({ index: null, preventScroll: true });
    } else {
      focusRowAfter(event, 0);
    }
  };

  const showMore = (event: MouseEvent) => {
    setVisibleCount(visibleCount + PAGE_SIZE);
    focusRowAfter(event, visibleCount);
  };

  const showInstead = (event: MouseEvent, next: { search?: string; filter: RowFilter }) => {
    showFiltered(next);
    focusRowAfter(event, 0);
  };

  /** Load the preview again, keeping only selections whose row is unchanged. */
  const refresh = async () => {
    setRefreshing(true);
    const fresh = await fetchPreview();
    if (fresh === null) {
      setLoadFailed(true);
    } else {
      const oldTokens = new Map(rows.map((row) => [row.gameId, row.token]));
      const freshTokens = new Map(fresh.rows.map((row) => [row.gameId, row.token]));
      const kept = [...selected].filter((id) => freshTokens.has(id) && freshTokens.get(id) === oldTokens.get(id));
      const changed = [...selected].filter((id) => freshTokens.has(id) && freshTokens.get(id) !== oldTokens.get(id));
      setPreview(fresh);
      setSelected(new Set(kept));
      setChangedIds(new Set(changed));
      setLoadFailed(false);
      hadPreviewRef.current = true;
    }
    setRefreshing(false);
  };

  const submit = async (entries: SwitchEntry[], named: NamedGame[], afterUnknown: boolean) => {
    setSubmitting(true);
    let response: Response | null = null;
    let body: { data?: { applied?: number[]; alreadyApplied?: number[]; rejected?: number[] }; error?: string } | null = null;
    try {
      response = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entries }),
      });
      body = await response.json();
    } catch {
      // No reply, or one that cannot be read: handled below by what is known.
    }
    setSubmitting(false);

    if (response?.ok && body?.data) {
      const applied = body.data.applied ?? [];
      const already = body.data.alreadyApplied ?? [];
      setReviewing(false);
      setNotice({ kind: 'success', games: named, appliedCount: applied.length, alreadyCount: already.length });
      await refresh();
    } else if (response?.status === 409) {
      const rejected = new Set(body?.data?.rejected ?? []);
      setReviewing(false);
      setNotice({
        kind: 'stale',
        message: body?.error ?? 'Some of these games changed since you opened this page. This request switched nothing.',
        changed: named.filter((game) => rejected.has(game.gameId)),
        submitted: entries.map((entry) => entry.gameId),
      });
      await refresh();
    } else if (response && response.status >= 400 && response.status < 500) {
      setNotice({ kind: 'refused', message: body?.error ?? 'The request was refused.', afterUnknown });
    } else {
      setReviewing(false);
      setNotice({ kind: 'unknown', entries, games: named });
    }
  };

  const confirm = () =>
    submit(
      selectedRows.map(({ gameId, token }) => ({ gameId, token })),
      selectedRows.map(({ gameId, title }) => ({ gameId, title })),
      false,
    );

  const cancelReview = () => {
    setReviewing(false);
    reviewButtonRef.current?.focus();
  };

  const loadError = loadFailed && (
    <div
      ref={loadErrorRef}
      role="alert"
      tabIndex={-1}
      className={`rounded-xl bg-card p-4 space-y-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring ${clearOfBar}`}
    >
      <p className="flex items-start gap-2 text-sm text-destructive">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
        {/* After a confirm, "nothing was changed" could be untrue. */}
        <span>{notice ? 'Could not load the preview.' : 'Could not load the preview. Nothing was changed.'}</span>
      </p>
      <button type="button" onClick={refresh} disabled={refreshing} className={`${secondaryButton} ${clearOfBar}`}>
        {refreshing && <Loader2 className="h-4 w-4 animate-spin" />}
        Try again
      </button>
    </div>
  );

  const unlisted =
    notice?.kind === 'stale' && notice.submitted.some((id) => !rows.some((row) => row.gameId === id));

  // A box that is taller than the page area once its margins are added gets centered, and
  // clearOfBar alone would then push its beginning out of the top on a small phone. The top
  // margin shifts it back down: further for the switched games, whose box can be taller than
  // the room above the bar.
  const noticeMargins = `${clearOfBar} ${notice?.kind === 'success' ? 'scroll-mt-40' : 'scroll-mt-8'}`;
  const noticeBox = notice && (
    <div
      ref={noticeRef}
      role={notice.kind === 'success' ? undefined : 'alert'}
      tabIndex={-1}
      className={`rounded-xl bg-card p-4 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-ring ${noticeMargins}`}
    >
      {notice.kind === 'success' && (
        <>
          <p className="flex items-start gap-2">
            <CheckCircle className="mt-0.5 h-4 w-4 shrink-0 text-deal-great" />
            <span>{successText(notice)} You can change any game back on its page.</span>
          </p>
          <GameLinks items={notice.games} />
        </>
      )}
      {notice.kind === 'stale' && (
        <>
          <p>{notice.message}</p>
          {notice.changed.length > 0 && (
            <ul className="mt-2 max-h-56 list-disc overflow-y-auto pl-5">
              {notice.changed.map((game) => <li key={game.gameId} className="break-words">{game.title}</li>)}
            </ul>
          )}
          {unlisted && (
            <p className="mt-2">Some games are no longer listed. They may already have been switched.</p>
          )}
        </>
      )}
      {notice.kind === 'refused' && (
        <>
          <p>{notice.message}</p>
          <p>{notice.afterUnknown ? 'This attempt switched nothing.' : 'Nothing was switched.'}</p>
        </>
      )}
      {notice.kind === 'unknown' && (
        <div className="space-y-3">
          <p>Could not confirm whether the switch was saved.</p>
          <button
            type="button"
            onClick={() => submit(notice.entries, notice.games, true)}
            disabled={submitting}
            className={`${secondaryButton} ${clearOfBar}`}
          >
            {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
            Try again
          </button>
        </div>
      )}
    </div>
  );

  if (rows.length === 0) {
    return (
      <div className="space-y-4">
        <div aria-live="polite">{noticeBox}</div>
        {loadError || (
          <div className="rounded-xl bg-card p-6 space-y-3 text-sm">
            <p>No older games to update. Every game is on Automatic or a basis you picked.</p>
            <Link href="/settings/scoring" className={secondaryButton}>Back to Scoring</Link>
          </div>
        )}
      </div>
    );
  }

  const changeCount = selectedRows.filter((row) => row.changesNow).length;
  const loseCount = selectedRows.filter(losesEstimate).length;

  return (
    <div className="space-y-4" aria-busy={submitting || refreshing}>
      <div className="rounded-xl bg-card p-4 space-y-2 text-sm text-muted-foreground">
        <p>
          These games use story hours because that was Hoard&apos;s old default, or because you picked it. Hoard did
          not record which at the time, so both look the same here. Leave out any game where story hours were your
          choice. Games where you have picked a basis since then are not listed.
        </p>
        <p>
          Scores use your saved scoring settings. For games you own, the predicted price per hour in Deal Outcomes
          follows this basis too; Value Received does not change.
        </p>
      </div>

      <div aria-live="polite">{noticeBox}</div>
      {loadError}

      <div className="space-y-3">
        <label className="relative block">
          <span className="sr-only">Search titles</span>
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="search"
            value={search}
            onChange={(e) => showFiltered({ search: e.target.value })}
            placeholder="Search titles"
            className={`w-full min-h-[44px] rounded-md border border-input bg-background pl-9 pr-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring ${clearOfBar}`}
          />
        </label>
        <div role="group" aria-label="Show" className="flex flex-wrap gap-2">
          {FILTERS.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              aria-pressed={filter === value}
              onClick={() => showFiltered({ filter: value })}
              className={`${filter === value ? primaryButton : secondaryButton} ${clearOfBar}`}
            >
              {label} ({byFilter[value].length})
            </button>
          ))}
        </div>
        {matching.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button type="button" onClick={selectMatching} disabled={locked || atLimit} className={`${secondaryButton} ${clearOfBar}`}>
              Select all {matching.length} matching
            </button>
            <p className="text-xs text-muted-foreground">Positions assume only that game changes.</p>
          </div>
        )}
      </div>

      {/* The action bar is fixed above the tab bar on small screens; the bottom
          padding keeps the last row clear of it. */}
      <div
        ref={listAreaRef}
        tabIndex={-1}
        data-testid="basis-list"
        className="space-y-4 pb-36 focus:outline-none lg:pb-0"
      >
        {matching.length > 0 ? (
          <ul ref={listRef} className="space-y-3">
            {matching.slice(0, visibleCount).map((row) => (
              <PreviewCard
                key={row.gameId}
                row={row}
                rankedCount={preview?.rankedCount ?? 0}
                checked={selected.has(row.gameId)}
                disabled={locked || (atLimit && !selected.has(row.gameId))}
                changed={changedIds.has(row.gameId)}
                onToggle={() => toggle(row.gameId)}
              />
            ))}
          </ul>
        ) : filter === 'changes' && search.trim() === '' ? (
          <div className="rounded-xl bg-card p-6 space-y-3 text-sm">
            <p>Nothing would change today. These games can still be switched for when a median arrives.</p>
            <button
              ref={emptyButtonRef}
              type="button"
              onClick={(event) => showInstead(event, { filter: 'same' })}
              className={`${secondaryButton} ${clearOfBar}`}
            >
              Show &quot;No change yet&quot;
            </button>
          </div>
        ) : (
          <div className="rounded-xl bg-card p-6 space-y-3 text-sm">
            <p>No games match</p>
            <button
              ref={emptyButtonRef}
              type="button"
              onClick={(event) => showInstead(event, { search: '', filter: 'all' })}
              className={`${secondaryButton} ${clearOfBar}`}
            >
              Show all
            </button>
          </div>
        )}
        {matching.length > visibleCount && (
          <button
            type="button"
            onClick={showMore}
            className={`${secondaryButton} ${clearOfBar} w-full`}
          >
            Show {PAGE_SIZE} more
          </button>
        )}

        {panelOpen && (
          <section aria-labelledby="basis-review-heading" className="rounded-xl bg-card p-4 space-y-3 text-sm">
            <h3
              id="basis-review-heading"
              ref={panelHeadingRef}
              tabIndex={-1}
              className="scroll-mb-96 text-base font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Review {games(selected.size)}
            </h3>
            <ul className="list-disc space-y-1 pl-5">
              <li>Change now: {changeCount}</li>
              <li>Change nothing yet: {selected.size - changeCount}</li>
              <li>Lose their estimate: {loseCount}</li>
            </ul>
            <p>A game with no median yet can change later, when one is collected.</p>
            <p>Games whose score reaches 55 can appear in your daily low-price digest while they are at their low.</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={confirm} disabled={locked || demoMode} className={`${primaryButton} ${clearOfBar}`}>
                {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
                {submitting ? 'Switching…' : `Switch ${games(selected.size)}`}
              </button>
              <button type="button" onClick={cancelReview} disabled={submitting} className={`${secondaryButton} ${clearOfBar}`}>
                Cancel
              </button>
            </div>
          </section>
        )}
      </div>

      <div
        role="region"
        aria-label="Selection"
        data-testid="basis-action-bar"
        className="fixed inset-x-0 bottom-[calc(4rem+env(safe-area-inset-bottom))] z-40 border-t border-white/[0.06] bg-surface-low px-4 py-2 lg:sticky lg:inset-x-auto lg:bottom-0 lg:rounded-xl"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <div className="min-w-0 text-sm">
            <p aria-live="polite">
              {selected.size} selected{hiddenCount > 0 ? `, ${hiddenCount} hidden` : ''}
              {atLimit ? `. Up to ${BASIS_SWITCH_MAX_ENTRIES} games at a time` : ''}
            </p>
            {demoMode && <p className="text-xs text-muted-foreground">Switching is disabled in demo mode.</p>}
          </div>
          <div className="flex gap-2">
            {selected.size > 0 && (
              <button type="button" onClick={clearSelection} disabled={locked} className={secondaryButton}>
                Clear
              </button>
            )}
            <button
              type="button"
              ref={reviewButtonRef}
              onClick={() => setReviewing(true)}
              disabled={locked || demoMode || selected.size === 0}
              aria-expanded={panelOpen}
              className={primaryButton}
            >
              Review {games(selected.size)}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
