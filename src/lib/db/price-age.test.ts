import { describe, it, expect } from 'vitest';
import { STALE_PRICE_HOURS, priceAgeHours, isStalePrice, stalePriceLabel } from './price-age';

const NOW = new Date('2026-12-21T12:00:00.000Z');
const hoursBefore = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

describe('STALE_PRICE_HOURS', () => {
  it('is 36 hours', () => {
    expect(STALE_PRICE_HOURS).toBe(36);
  });
});

describe('priceAgeHours', () => {
  it('measures from observed_at when it is set', () => {
    // snapshot_date says today, observed_at says 40 hours ago: observed_at wins.
    expect(priceAgeHours({ snapshotDate: '2026-12-21', observedAt: hoursBefore(40) }, NOW)).toBeCloseTo(40);
    // snapshot_date is old, observed_at is recent: observed_at wins.
    expect(priceAgeHours({ snapshotDate: '2026-12-01', observedAt: hoursBefore(10) }, NOW)).toBeCloseTo(10);
  });

  it('measures from the end of snapshot_date in UTC when observed_at is not set', () => {
    // 2026-12-19 ends at 2026-12-20T00:00Z, 36 hours before NOW.
    expect(priceAgeHours({ snapshotDate: '2026-12-19', observedAt: null }, NOW)).toBe(36);
    // 2026-12-18 ends 60 hours before NOW.
    expect(priceAgeHours({ snapshotDate: '2026-12-18' }, NOW)).toBe(60);
    // Today's row has not ended yet: age is never negative.
    expect(priceAgeHours({ snapshotDate: '2026-12-21' }, NOW)).toBe(0);
  });

  it('reads a zone-less observed_at as UTC, the way SQLite does', () => {
    expect(priceAgeHours({ snapshotDate: '2026-12-21', observedAt: '2026-12-20 20:00:00' }, NOW)).toBe(16);
  });

  it('returns null when the age cannot be computed', () => {
    expect(priceAgeHours({ snapshotDate: null }, NOW)).toBeNull();
    expect(priceAgeHours({ snapshotDate: 'not a date' }, NOW)).toBeNull();
    expect(priceAgeHours({ snapshotDate: '2026-12-21', observedAt: 'garbage' }, NOW)).toBeNull();
  });
});

describe('isStalePrice', () => {
  it('a 40-hour-old observation is stale and a 10-hour-old one is not', () => {
    expect(isStalePrice({ snapshotDate: '2026-12-21', observedAt: hoursBefore(40) }, NOW)).toBe(true);
    expect(isStalePrice({ snapshotDate: '2026-12-21', observedAt: hoursBefore(10) }, NOW)).toBe(false);
  });

  it('is stale only past 36 hours: exactly 36 is still current', () => {
    expect(isStalePrice({ snapshotDate: '2026-12-21', observedAt: hoursBefore(36) }, NOW)).toBe(false);
    expect(isStalePrice({ snapshotDate: '2026-12-21', observedAt: hoursBefore(36.01) }, NOW)).toBe(true);
  });

  it('uses snapshot_date when observed_at is not set', () => {
    expect(isStalePrice({ snapshotDate: '2026-12-19' }, NOW)).toBe(false); // 36h
    expect(isStalePrice({ snapshotDate: '2026-12-18' }, NOW)).toBe(true); // 60h
  });

  it('treats a price with no computable age as stale (fail closed)', () => {
    expect(isStalePrice({ snapshotDate: null }, NOW)).toBe(true);
    expect(isStalePrice({ snapshotDate: '2026-12-21', observedAt: 'garbage' }, NOW)).toBe(true);
  });
});

describe('stalePriceLabel', () => {
  it('names the age in days', () => {
    expect(stalePriceLabel(40)).toBe('price from 1 day ago');
    expect(stalePriceLabel(5 * 24 + 3)).toBe('price from 5 days ago');
  });

  it('names the age in hours under a day', () => {
    expect(stalePriceLabel(20)).toBe('price from 20 hours ago');
  });

  it('says the date is unknown when the age cannot be computed', () => {
    expect(stalePriceLabel(null)).toBe('price date unknown');
    expect(stalePriceLabel(undefined)).toBe('price date unknown');
  });
});
