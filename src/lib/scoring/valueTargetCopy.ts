/**
 * Display copy for the pre-purchase value target.
 *
 * This module is client-safe: it does not import the review-tier ladder or the
 * database. The hours themselves are computed by `hoursToMeetValueTarget`.
 *
 * The sentence is a condition on the buyer ("if you play"), never a prediction
 * of the game's length and never a claim about time already played. A length
 * estimate, when one exists, is named by its source in the same sentence so
 * the two figures cannot be read as the same number.
 */

export type ValueTargetState =
  | 'hours'
  | 'missing-price'
  | 'free'
  | 'invalid-target'
  | 'invalid-price';

export type PlaytimeEstimateSource = 'hltb' | 'steam_reviews';

export interface ValueTargetCopyInput {
  state: ValueTargetState | undefined;
  hours: number | null | undefined;
  hourlyRate: number | null | undefined;
  estimateSource: PlaytimeEstimateSource | null;
  estimateHours: number | null;
  estimateManual: boolean;
}

/** One decimal, matching realized break-even display. Integers stay integers. */
export function formatTargetHours(hours: number): string {
  const rounded = Math.round(hours * 10) / 10;
  if (!Number.isFinite(rounded) || rounded < 0) return '';
  if (rounded === 0) return 'under 0.1 hours';
  const shown = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  return shown === '1' ? '1 hour' : `${shown} hours`;
}

export function formatHourlyTarget(rate: number): string {
  return `$${rate.toFixed(2)}/hr`;
}

function estimateClause(
  source: PlaytimeEstimateSource | null,
  hours: number | null,
  manual: boolean,
): string | null {
  if (hours == null || !Number.isFinite(hours) || hours <= 0) return null;
  const shown = formatTargetHours(hours);
  if (!shown || shown === 'under 0.1 hours') return null;
  if (source === 'hltb') {
    const kind = manual ? 'manually entered estimate' : 'HowLongToBeat estimate';
    return `${kind} (${shown} main)`;
  }
  if (source === 'steam_reviews') {
    return `Steam reviewer median (${shown})`;
  }
  return null;
}

/**
 * The sentence both purchase views show. Null means "say nothing" — missing
 * and invalid prices already have their own price copy, and must not grow an
 * hour figure. Free and a non-positive target are separate sentences, never
 * "0 hours" and never a division result.
 */
export function formatValueTargetCondition(input: ValueTargetCopyInput): string | null {
  if (input.state === 'free') return 'Free — no hourly target applies';
  if (input.state === 'invalid-target') {
    return 'No hourly target — cannot say what play would meet it';
  }
  if (input.state !== 'hours') return null;
  if (input.hours == null || input.hourlyRate == null) return null;
  if (!Number.isFinite(input.hours) || input.hours <= 0) return null;
  if (!Number.isFinite(input.hourlyRate) || input.hourlyRate <= 0) return null;
  const play = formatTargetHours(input.hours);
  if (!play) return null;
  const condition = `Meets your ${formatHourlyTarget(input.hourlyRate)} target if you play ${play}`;
  const estimate = estimateClause(input.estimateSource, input.estimateHours, input.estimateManual);
  if (estimate) return `${condition} — not the ${estimate}.`;
  return `${condition} — a condition on your play, not a length estimate.`;
}
