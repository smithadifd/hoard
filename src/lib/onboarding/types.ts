/**
 * Onboarding state machine types.
 *
 * State is stored as a JSON-encoded string in the `settings` table at the
 * key `onboarding_state:${userId}`. Read/write helpers live in `state.ts`.
 *
 * No schema change is required in Phase 1 — the settings table already
 * accepts arbitrary key/value rows.
 */

export type DrainMode = 'full' | 'lite' | 'cron-only';

export type DrainPauseReason = 'rate-limit' | 'manual';

/**
 * Pause reasons a progress snapshot can report. `interrupted` is derived, never
 * stored: the saved state says a drain started and never finished or paused,
 * and no drain is running in this process, so a restart cut it short.
 */
export type DrainProgressPauseReason = DrainPauseReason | 'interrupted';

export interface OnboardingState {
  /** When the user completed the wizard end-to-end. */
  wizardCompletedAt: string | null;
  /** When the Steam keys passed the live `GetOwnedGames` check. */
  steamConnectedAt: string | null;
  /** When the drain orchestrator started. Null = never started. */
  drainStartedAt: string | null;
  /** When the drain orchestrator finished naturally. */
  drainCompletedAt: string | null;
  /** Drain mode the user picked at step 5. */
  drainMode: DrainMode | null;
  /** Reason the drain is currently paused (set on rate-limit or manual cancel). */
  drainPauseReason: DrainPauseReason | null;
  /** ISO timestamp until which the drain is paused (24h on rate-limit). */
  drainPausedUntil: string | null;
  /** User dismissed the dashboard checklist (Phase 2 surface). */
  checklistDismissed: boolean;
  /** Last time the triage nudge was dismissed (Phase 3 surface). */
  triagePromptDismissedAt: string | null;
}

export type OnboardingStatePatch = Partial<OnboardingState>;

export type DrainStage = 'steam-playtime' | 'price-history' | 'metadata' | 'reviews';

export interface DrainStageProgress {
  stage: DrainStage;
  processed: number;
  total: number;
  /** Games the stage enriched (for Steam reviewer hours: medians stored). */
  succeeded: number;
  apiCalls: number;
}

export interface DrainProgress {
  /** Current stage in flight. Null when idle or finished. */
  stage: DrainStage | null;
  /** Per-stage stats keyed by stage name. */
  stages: Record<DrainStage, DrainStageProgress>;
  /**
   * Stages this run will take, in order. Empty when no drain is running in
   * this process. A stage that needs a missing key (prices without an
   * IsThereAnyDeal key) is left out.
   */
  plannedStages: DrainStage[];
  /** Whether the drain is currently running. */
  running: boolean;
  /** Whether the drain is paused (rate-limit, manual, or cut short by a restart). */
  paused: boolean;
  /** If paused, why. */
  pauseReason: DrainProgressPauseReason | null;
  /** If paused, until when. */
  pausedUntil: string | null;
  /** Selected drain mode. */
  mode: DrainMode | null;
  /** Cumulative count of games touched across all stages. */
  overallProcessed: number;
  /** Total games we expect to touch this run. */
  overallTotal: number;
  /** When the drain started (ISO). */
  startedAt: string | null;
  /** When the drain finished (ISO). */
  completedAt: string | null;
}

export type ChecklistKey =
  | 'create-account'
  | 'connect-steam'
  | 'sync-library'
  | 'run-drain'
  | 'triage-library';

export interface ChecklistItem {
  key: ChecklistKey;
  label: string;
  description: string;
  done: boolean;
  href?: string;
}

export interface ChecklistResult {
  items: ChecklistItem[];
  /** True when every required item is done. */
  allDone: boolean;
  /** True when the user has dismissed the checklist persistently. */
  dismissed: boolean;
}

export interface TriageNudgeStatus {
  /** True when the dashboard should render the triage nudge card. */
  shouldShow: boolean;
  /** Owned games that haven't been explicitly rated yet. */
  untriagedCount: number;
  /** Games the user has explicitly rated. */
  ratedCount: number;
}
