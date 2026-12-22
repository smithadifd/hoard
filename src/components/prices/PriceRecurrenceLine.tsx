import type { PriceRecurrence } from '@/lib/scoring/priceRecurrence';
import { formatRecurrenceLine } from '@/lib/scoring/recurrenceText';

interface PriceRecurrenceLineProps {
  recurrence?: PriceRecurrence | null;
  /** The surface's existing at-its-low flag (the snapshot's historical-low flag). */
  atLow: boolean;
  className?: string;
}

/**
 * The one line under a price that says whether it is a new low, a repeat, or
 * not judgeable (wording in src/lib/scoring/recurrenceText.ts). Renders nothing
 * for `none` or an absent classification.
 */
export function PriceRecurrenceLine({ recurrence, atLow, className = '' }: PriceRecurrenceLineProps) {
  const line = formatRecurrenceLine(recurrence, atLow);
  if (!line) return null;
  const labelTone = recurrence?.kind === 'new' ? 'text-deal-great' : 'text-teal';
  return (
    <p className={`font-label text-muted-foreground ${className}`} data-recurrence-kind={recurrence?.kind}>
      <span className={`font-semibold ${labelTone}`}>{line.label}</span>
      {line.detail && <span> · {line.detail}</span>}
    </p>
  );
}
