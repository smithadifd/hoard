import {
  formatValueTargetCondition,
  type PlaytimeEstimateSource,
  type ValueTargetState,
} from '@/lib/scoring/valueTargetCopy';

/**
 * The pre-purchase value-target sentence, shared by the wishlist card and the
 * game detail page so the two views cannot phrase the same hours differently.
 */
export function ValueTargetNote({
  state,
  hours,
  hourlyRate,
  estimateSource,
  estimateHours,
  estimateManual = false,
  compact = false,
}: {
  state: ValueTargetState | undefined;
  hours?: number;
  hourlyRate?: number;
  estimateSource: PlaytimeEstimateSource | null;
  estimateHours: number | null;
  estimateManual?: boolean;
  /** Card density. The detail page uses the headed section. */
  compact?: boolean;
}) {
  const text = formatValueTargetCondition({
    state,
    hours,
    hourlyRate,
    estimateSource,
    estimateHours,
    estimateManual,
  });
  if (!text) return null;
  if (compact) {
    return <p className="text-[10px] leading-snug text-muted-foreground">{text}</p>;
  }
  return (
    <section className="rounded-xl bg-card p-5 space-y-1">
      <h3 className="text-xs font-label font-semibold uppercase tracking-widest text-muted-foreground">
        Your value target
      </h3>
      <p className="text-xs text-muted-foreground">{text}</p>
    </section>
  );
}
