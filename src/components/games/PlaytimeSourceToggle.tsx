'use client';

import { useState } from 'react';
import { Clock, Users, Sparkles, Loader2 } from 'lucide-react';
import type { PlaytimePreference } from '@/lib/playtimeSource';
import type { PurchaseBasis } from '@/lib/scoring/engine';
import type { Hours } from '../prices/purchaseDisplay';
import { PurchaseHours } from './PurchaseHours';

interface PlaytimeSourceToggleProps {
  gameId: number;
  /** Stored (normalized) per-game preference. */
  preference: PlaytimePreference;
  /** ISO time of the last explicit selection; undefined = never chosen. */
  chosenAt?: string;
  /**
   * The resolved purchase basis (resolvePurchaseBasis) — what ACTUALLY drives
   * $/hour right now. It may differ from the preference (Automatic using story
   * hours, Story falling back to the reviewers' median), and the hint says so.
   */
  basis: PurchaseBasis;
  /** Story hours, if known. When absent, Story is disabled only if it is already the stored choice. */
  hltbMain?: number;
  /** Reviewers' median hours, if sampled. The Reviews option is disabled when absent. */
  steamPlaytimeMedian?: number;
  hours?: Hours;
}

function hint(preference: PlaytimePreference, basis: PurchaseBasis): string {
  if (preference === 'auto') {
    if (basis.source === 'steam_reviews') {
      return "Automatic: using Steam reviewers' median playtime. Story hours are used when no usable median exists.";
    }
    if (basis.source === 'hltb') return 'No usable reviewer median yet; using story hours.';
    return 'No usable reviewer median and no story hours yet; no estimate, so value is scored neutral.';
  }
  if (basis.fellBack && basis.source === 'steam_reviews') {
    return "No story hours — $/hour is using Steam reviewers' median playtime. It switches to story hours if they are entered.";
  }
  if (basis.fellBack && basis.source === 'hltb') {
    return "No reviewer median yet — $/hour is using story hours.";
  }
  if (basis.source === null) return 'No estimate for this source yet; value is scored neutral.';
  return 'Which playtime drives the $/hour value score for this game.';
}

/**
 * Segmented control for the purchase basis: Automatic (reviewers' median when
 * usable, else story hours), Story (HLTB main story, cached or entered) or
 * Reviews (Steam reviewers' median playtime). Every click is an explicit,
 * stamped selection. Mirrors the HltbEditor's PATCH-then-reload pattern so the
 * recomputed deal score is reflected everywhere on the next render.
 */
export function PlaytimeSourceToggle({
  gameId,
  preference,
  chosenAt,
  basis,
  hltbMain,
  steamPlaytimeMedian,
  hours,
}: PlaytimeSourceToggleProps) {
  const [saving, setSaving] = useState<PlaytimePreference | null>(null);
  const hltbAvailable = hltbMain != null;
  const steamAvailable = steamPlaytimeMedian != null;
  // Without story hours, Story falls back to the reviewers' median. It stays
  // available from the other choices so a switched game can always go back.
  const storyBlocked = !hltbAvailable && preference === 'hltb';

  const select = async (next: PlaytimePreference) => {
    // Re-selecting the stored value still records it as a deliberate choice
    // when it was never chosen (an automatic default or a legacy row).
    if ((next === preference && chosenAt) || saving) return;
    if (next === 'steam_reviews' && !steamAvailable) return;
    if (next === 'hltb' && storyBlocked) return;
    setSaving(next);
    try {
      await fetch(`/api/games/${gameId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ playtimeSource: next }),
      });
      window.location.reload();
    } catch {
      setSaving(null);
    }
  };

  if (hours) return <PurchaseHours hours={hours} preference={preference} basis={basis}
    saving={saving !== null} storyBlocked={storyBlocked} steamAvailable={steamAvailable} select={select} />;

  const baseBtn =
    'flex-1 flex items-center justify-center gap-1.5 py-2 px-2 text-xs font-medium transition-colors min-h-[40px] disabled:opacity-40 disabled:cursor-not-allowed';
  const tone = (value: PlaytimePreference) =>
    preference === value ? 'bg-primary text-primary-foreground' : 'bg-background text-muted-foreground hover:text-foreground';

  return (
    <div className="rounded-xl bg-card p-4 space-y-2">
      <span className="text-sm font-medium">$/hour basis</span>
      <div className="flex rounded-lg border border-input overflow-hidden">
        <button
          onClick={() => select('auto')}
          disabled={saving !== null}
          aria-pressed={preference === 'auto'}
          className={`${baseBtn} ${tone('auto')}`}
          title="Reviewers' median playtime when there is a usable sample, else story hours"
        >
          {saving === 'auto' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
          Automatic
        </button>
        <button
          onClick={() => select('hltb')}
          disabled={saving !== null || storyBlocked}
          aria-pressed={preference === 'hltb'}
          className={`${baseBtn} border-l border-input ${tone('hltb')}`}
          title={hltbAvailable ? 'Use main-story hours (HowLongToBeat, cached or entered)' : 'No story hours for this game'}
        >
          {saving === 'hltb' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Clock className="h-3.5 w-3.5" />}
          Story{hltbAvailable ? ` (${hltbMain}h)` : ''}
        </button>
        <button
          onClick={() => select('steam_reviews')}
          disabled={saving !== null || !steamAvailable}
          aria-pressed={preference === 'steam_reviews'}
          className={`${baseBtn} border-l border-input ${tone('steam_reviews')}`}
          title={steamAvailable ? 'Use the median of Steam reviewers’ playtime' : 'No Steam review sample yet'}
        >
          {saving === 'steam_reviews' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Users className="h-3.5 w-3.5" />}
          Reviews{steamAvailable ? ` (${steamPlaytimeMedian}h)` : ''}
        </button>
      </div>
      <p className="text-xs text-muted-foreground">{hint(preference, basis)}</p>
    </div>
  );
}
