import { z } from 'zod';

export const PLAYTIME_OBSERVATION_PREFIX = 'steam_playtime_observation:';
export const PLAYTIME_SCHEDULE_KEY = 'steam_playtime_schedule';
export const PLAYTIME_SCHEDULE_GRACE_MS = 6 * 60 * 60 * 1000;

const observationSchema = z.object({
  attemptedAt: z.string(),
  sampledAt: z.string().nullable(),
  outcome: z.enum(['sample', 'small', 'failure']),
  failurePending: z.boolean(),
  // When Steam last returned a readable review response (a sample or a valid
  // small one). Absent on observations written before it was tracked.
  readAt: z.string().nullable().optional(),
});
const scheduleSchema = z.object({
  expectedAt: z.string(),
  missedAt: z.string().nullable(),
});
export type PlaytimeObservation = z.infer<typeof observationSchema>;
export type PlaytimeSchedule = z.infer<typeof scheduleSchema>;

function parseJson(value: string | null): unknown {
  if (!value) return null;
  try { return JSON.parse(value); } catch { return null; }
}

export function readPlaytimeObservation(value: string | null): PlaytimeObservation | null {
  const result = observationSchema.safeParse(parseJson(value));
  return result.success ? result.data : null;
}

/**
 * Whether Steam has returned a readable review response for this game since
 * attempts were first recorded. Misses on a game with no such read were counted
 * by code that also treated an unreadable response as "too few reviews", so
 * they may be outage misses rather than real ones.
 */
export function hasRecordedSteamRead(observation: PlaytimeObservation | null): boolean {
  if (!observation) return false;
  return Boolean(observation.readAt) || observation.outcome !== 'failure';
}

export function readPlaytimeSchedule(value: string | null): PlaytimeSchedule | null {
  const result = scheduleSchema.safeParse(parseJson(value));
  return result.success ? result.data : null;
}

export interface PlaytimeCollectionCoverage {
  collection: 'Wishlist' | 'Library' | 'Backlog' | 'Watchlist';
  eligible: number;
  covered: number;
  pending: number;
  smallSamples: number;
  fetchFailures: number;
  due: number;
  zeroYield: number;
  lastSampleAt: string | null;
}

export interface SteamPlaytimeHealth {
  state: 'active' | 'stale' | 'recovering' | 'no_eligible_work' | 'insufficient_reviews' | 'failure' | 'unknown';
  collections: PlaytimeCollectionCoverage[];
  lastSampleAt: string | null;
  warning: { affected: number; message: string; nextStep: string } | null;
}
