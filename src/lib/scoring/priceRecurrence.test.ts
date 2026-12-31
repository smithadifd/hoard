import { describe, it, expect } from 'vitest';
import {
  analyzePriceRecurrence,
  buildDaySeries,
  computePriceRecurrence,
  historyHasContinuity,
  parseMinSnapshots,
  type PriceRecurrenceInput,
  type RecurrenceRow,
} from './priceRecurrence';
import type { HistoryReach } from '../sync/history-reach';

const DAY_MS = 86_400_000;
const BASE = Date.UTC(2026, 0, 1);

/** YYYY-MM-DD for day `n` after 2026-01-01. */
function day(n: number): string {
  return new Date(BASE + n * DAY_MS).toISOString().slice(0, 10);
}

/** A backfill row: a store's price change, carried until its next row. */
function fill(n: number, store: string, price: number, regular = 20): RecurrenceRow {
  return {
    store,
    date: day(n),
    priceCurrent: price,
    priceRegular: regular,
    discountPercent: price < regular ? Math.round((1 - price / regular) * 100) : 0,
    isLive: false,
  };
}

/** A live row: one observation, valid on its own day only. */
function live(n: number, store: string, price: number, regular = 20): RecurrenceRow {
  return { ...fill(n, store, price, regular), isLive: true };
}

const REACHES: HistoryReach = {
  status: 'reaches-launch',
  launchDay: '2025-12-01',
  launchLabel: 'Dec 1, 2025',
  earliestSnapshotDate: day(0),
  shortfallDays: 0,
};

/** The last row is the current best row unless `current` is given. */
function input(rows: RecurrenceRow[], overrides: Partial<PriceRecurrenceInput> = {}): PriceRecurrenceInput {
  const current = rows[rows.length - 1] ?? null;
  return {
    rows,
    current,
    asOf: current?.date ?? day(0),
    reach: REACHES,
    snapshotCount: rows.length,
    minSnapshots: 3,
    continuityOk: true,
    ...overrides,
  };
}

function seriesAt(rows: RecurrenceRow[], end: number, n: number): number | undefined {
  return buildDaySeries(rows, day(end)).find((d) => d.date === day(n))?.cents;
}

describe('computePriceRecurrence — trust floor', () => {
  it('a one-row history is unknown under the snapshot floor', () => {
    const result = computePriceRecurrence(input([live(0, 'Steam', 10)], { snapshotCount: 1 }));
    expect(result.kind).toBe('unknown');
    expect(result.trackingSince).toBe(day(0));
    expect(result.previousLow).toBeNull();
  });

  it('a short history reach is unknown, never new', () => {
    const rows = [fill(0, 'Steam', 20), live(100, 'Steam', 5)];
    const judged = computePriceRecurrence(input(rows, { snapshotCount: 5 }));
    expect(judged.kind).toBe('new');
    const short = computePriceRecurrence(
      input(rows, { snapshotCount: 5, reach: { ...REACHES, status: 'short', shortfallDays: 400 } }),
    );
    expect(short.kind).toBe('unknown');
    expect(short.trackingSince).toBe(day(0));
  });

  it('broken continuity is unknown', () => {
    const rows = [fill(0, 'Steam', 20), live(100, 'Steam', 5)];
    const result = computePriceRecurrence(input(rows, { snapshotCount: 5, continuityOk: false }));
    expect(result.kind).toBe('unknown');
  });

  it('no current row is unknown', () => {
    const result = computePriceRecurrence(input([fill(0, 'Steam', 20)], { current: null, snapshotCount: 5 }));
    expect(result.kind).toBe('unknown');
  });
});

describe('buildDaySeries — the best price each day', () => {
  it('takes the lowest of several store rows on one day', () => {
    const rows = [fill(0, 'A', 20), fill(0, 'B', 12), fill(1, 'B', 25), live(40, 'A', 15, 30)];
    expect(seriesAt(rows, 40, 0)).toBe(1200);
    expect(seriesAt(rows, 40, 1)).toBe(2000);
    const result = computePriceRecurrence(input(rows));
    expect(result.kind).toBe('repeat');
    expect(result.previousLow).toBe(12);
    expect(result.priorEpisodes).toBe(1);
    expect(result.lastSeen).toBe(day(0));
  });

  it('a store holding its low with no new row stays the day best while another store posts higher', () => {
    const rows = [fill(0, 'A', 10), fill(20, 'B', 25), live(100, 'B', 10)];
    // A has no row on day 20, but its day-0 price still stands.
    expect(seriesAt(rows, 100, 20)).toBe(1000);
    expect(seriesAt(rows, 100, 99)).toBe(1000);
    // A held 10 every day up to today, so there is no earlier day outside the run.
    expect(computePriceRecurrence(input(rows)).kind).toBe('first-recorded');
  });

  it('a live row from another store ends the carried price that day', () => {
    const rows = [fill(0, 'A', 10), live(30, 'B', 25), live(60, 'B', 10)];
    expect(seriesAt(rows, 60, 29)).toBe(1000);
    expect(seriesAt(rows, 60, 30)).toBe(2500);
    // A live row is not carried: no data on day 31.
    expect(seriesAt(rows, 60, 31)).toBeUndefined();
    const result = computePriceRecurrence(input(rows));
    expect(result.kind).toBe('repeat');
    expect(result.priorEpisodes).toBe(1);
    expect(result.lastSeen).toBe(day(29));
  });

  it('same-day backfill prices yield to a live observation before carrying forward', () => {
    for (const sameDay of [
      [fill(20, 'A', 8), live(20, 'B', 25)],
      [live(20, 'B', 25), fill(20, 'A', 8)],
    ]) {
      const rows = [fill(0, 'A', 20), ...sameDay, live(60, 'B', 10)];
      expect(seriesAt(rows, 60, 20)).toBe(800);
      expect(seriesAt(rows, 60, 21)).toBeUndefined();
      expect(computePriceRecurrence(input(rows))).toMatchObject({ kind: 'repeat', previousLow: 8 });
    }
  });

  it('a temporary free row never enters the record', () => {
    const rows = [fill(0, 'A', 20), fill(30, 'A', 0, 20), fill(31, 'A', 20), live(100, 'A', 15)];
    expect(seriesAt(rows, 100, 30)).toBe(2000);
    const result = computePriceRecurrence(input(rows));
    expect(result.kind).toBe('new');
    expect(result.previousLow).toBe(20);
  });
});

describe('computePriceRecurrence — the current episode', () => {
  it('anchors the reviewer example to latest live $12 despite same-day $8 and an earlier $10 record', () => {
    for (const cheaper of [fill(100, 'A', 8), live(100, 'A', 8)]) {
      const current = live(100, 'B', 12);
      const rows = [fill(0, 'A', 10), fill(1, 'A', 20), cheaper, current];
      expect(seriesAt(rows, 100, 100)).toBe(800);
      const analysis = analyzePriceRecurrence(input(rows, { current }));
      expect(analysis.recurrence).toMatchObject({
        kind: 'repeat', previousLow: 10, priorEpisodes: 1, lastSeen: day(0),
      });
      expect(analysis.episodeStart).toBe(day(100));
    }
  });

  it('anchors a cheaper same-day observation on the selected price and joins the preceding run', () => {
    const current = live(100, 'A', 10);
    const rows = [fill(0, 'A', 20), fill(98, 'A', 10), current, live(100, 'A', 1)];
    expect(seriesAt(rows, 100, 100)).toBe(100);
    const analysis = analyzePriceRecurrence(input(rows, { current }));
    expect(analysis.episodeStart).toBe(day(98));
    expect(analysis.recurrence).toMatchObject({
      kind: 'new', previousLow: 20, priorEpisodes: 0, lastSeen: null,
    });
  });

  it('anchors a dearer same-day observation without moving the selected price or episode', () => {
    const current = live(100, 'A', 10);
    const rows = [
      fill(0, 'A', 10), fill(1, 'A', 20), fill(98, 'A', 10), current, live(100, 'B', 15),
    ];
    expect(seriesAt(rows, 100, 100)).toBe(1000);
    const analysis = analyzePriceRecurrence(input(rows, { current }));
    expect(analysis.episodeStart).toBe(day(98));
    expect(analysis.recurrence).toMatchObject({
      kind: 'repeat', previousLow: 10, priorEpisodes: 1, lastSeen: day(0),
    });
  });

  it('anchors the only row of its day and history as first-recorded', () => {
    const current = live(100, 'A', 8);
    const analysis = analyzePriceRecurrence(input([current], { current, minSnapshots: 1 }));
    expect(analysis.episodeStart).toBe(day(100));
    expect(analysis.recurrence).toEqual({
      kind: 'first-recorded', previousLow: null, priorEpisodes: 0, lastSeen: null, trackingSince: day(100),
    });
  });

  it('anchors $8 today without hiding $2 yesterday behind the earlier $10 record', () => {
    const rows = [fill(0, 'A', 10), live(99, 'A', 2), live(100, 'A', 8)];
    const analysis = analyzePriceRecurrence(input(rows));
    expect(analysis.episodeStart).toBe(day(100));
    expect(analysis.recurrence).toMatchObject({
      kind: 'repeat', previousLow: 2, priorEpisodes: 1, lastSeen: day(99),
    });
  });

  it('exactly 2 percent above the current price counts as at the low', () => {
    const rows = [
      fill(0, 'A', 10),
      fill(1, 'A', 20),
      fill(50, 'A', 10.2),
      fill(51, 'A', 20),
      live(100, 'A', 10),
    ];
    const result = computePriceRecurrence(input(rows));
    expect(result.kind).toBe('repeat');
    expect(result.priorEpisodes).toBe(2);
    expect(result.lastSeen).toBe(day(50));
  });

  it('one cent over 2 percent does not', () => {
    const rows = [
      fill(0, 'A', 10),
      fill(1, 'A', 20),
      fill(50, 'A', 10.21),
      fill(51, 'A', 20),
      live(100, 'A', 10),
    ];
    const result = computePriceRecurrence(input(rows));
    expect(result.kind).toBe('repeat');
    expect(result.priorEpisodes).toBe(1);
    expect(result.lastSeen).toBe(day(0));
  });

  it('13 days above the line between two runs makes one episode', () => {
    const rows = [
      fill(0, 'A', 10),
      fill(1, 'A', 20),
      fill(86, 'A', 10),
      fill(87, 'A', 20),
      live(100, 'A', 10),
    ];
    const analysis = analyzePriceRecurrence(input(rows));
    expect(analysis.episodeStart).toBe(day(86));
    expect(analysis.recurrence.priorEpisodes).toBe(1);
    expect(analysis.recurrence.lastSeen).toBe(day(0));
  });

  it('14 days above the line makes two episodes', () => {
    const rows = [
      fill(0, 'A', 10),
      fill(1, 'A', 20),
      fill(85, 'A', 10),
      fill(86, 'A', 20),
      live(100, 'A', 10),
    ];
    const analysis = analyzePriceRecurrence(input(rows));
    expect(analysis.episodeStart).toBe(day(100));
    expect(analysis.recurrence.priorEpisodes).toBe(2);
    expect(analysis.recurrence.lastSeen).toBe(day(85));
  });

  it('a rise within the sale episode is not a new low', () => {
    const rows = [
      fill(0, 'A', 9), fill(1, 'A', 20),
      fill(90, 'A', 8), fill(94, 'A', 8.03), live(96, 'A', 8.03),
    ];
    const analysis = analyzePriceRecurrence(input(rows));
    expect(analysis.episodeStart).toBe(day(90));
    expect(analysis.recurrence).toMatchObject({ kind: 'none', previousLow: null });
  });

  it('a drop held for several days within the sale episode is still a new low', () => {
    const rows = [
      fill(0, 'A', 9), fill(1, 'A', 20),
      fill(90, 'A', 8.03), fill(94, 'A', 8), live(96, 'A', 8),
    ];
    const analysis = analyzePriceRecurrence(input(rows));
    expect(analysis.episodeStart).toBe(day(90));
    expect(analysis.recurrence).toMatchObject({ kind: 'new', previousLow: 9 });
  });

  it('a lower day breaks the current episode and remains in the record', () => {
    const flash = analyzePriceRecurrence(input([
      fill(0, 'A', 10), fill(98, 'A', 8), live(99, 'A', 2), live(100, 'A', 8),
    ]));
    expect(flash.episodeStart).toBe(day(100));
    expect(flash.recurrence).toMatchObject({ kind: 'repeat', previousLow: 2, priorEpisodes: 1, lastSeen: day(99) });

    const atLowerEdge = analyzePriceRecurrence(input([
      fill(0, 'A', 20), fill(98, 'A', 9.8), live(100, 'A', 10),
    ]));
    expect(atLowerEdge.episodeStart).toBe(day(98));
    expect(atLowerEdge.recurrence).toMatchObject({ kind: 'none', previousLow: null });

    const belowLowerEdge = analyzePriceRecurrence(input([
      fill(0, 'A', 20), fill(98, 'A', 9.79), live(100, 'A', 10),
    ]));
    expect(belowLowerEdge.episodeStart).toBe(day(100));
    expect(belowLowerEdge.recurrence).toMatchObject({ kind: 'repeat', previousLow: 9.79 });
  });
});

describe('computePriceRecurrence — the record', () => {
  it('one cent under the previous low is new', () => {
    const rows = [fill(0, 'A', 10), fill(1, 'A', 20), live(100, 'A', 9.99)];
    const result = computePriceRecurrence(input(rows));
    expect(result.kind).toBe('new');
    expect(result.previousLow).toBe(10);
    expect(result.priorEpisodes).toBe(0);
    expect(result.lastSeen).toBeNull();
  });

  it('equal to the previous low is a repeat', () => {
    const rows = [fill(0, 'A', 10), fill(1, 'A', 20), live(100, 'A', 10)];
    const result = computePriceRecurrence(input(rows));
    expect(result.kind).toBe('repeat');
    expect(result.previousLow).toBe(10);
    expect(result.priorEpisodes).toBe(1);
    expect(result.lastSeen).toBe(day(0));
  });

  it('compares in exact cents, not floating point', () => {
    // 0.1 + 0.2 style drift must not turn an equal price into a new low.
    const rows = [fill(0, 'A', 0.1 + 0.2), fill(1, 'A', 20), live(100, 'A', 0.3)];
    expect(computePriceRecurrence(input(rows)).kind).toBe('repeat');
  });

  it('no earlier day gives first-recorded, never new', () => {
    const rows = [live(0, 'A', 10), live(1, 'A', 10), live(2, 'A', 10)];
    const result = computePriceRecurrence(input(rows));
    expect(result.kind).toBe('first-recorded');
    expect(result.previousLow).toBeNull();
    expect(result.trackingSince).toBe(day(0));
  });
});

describe('computePriceRecurrence — not on sale', () => {
  it('an unchanged regular price gives none', () => {
    const rows = [fill(0, 'A', 10), live(1, 'A', 20), live(2, 'A', 20)];
    expect(computePriceRecurrence(input(rows)).kind).toBe('none');
  });

  it('a regular-price cut gives regular-reduced', () => {
    const rows = [fill(0, 'A', 10, 30), live(1, 'A', 30, 30), live(2, 'A', 20, 20)];
    expect(computePriceRecurrence(input(rows)).kind).toBe('regular-reduced');
  });

  it('a free current price gives none', () => {
    const rows = [fill(0, 'A', 10), fill(1, 'A', 20), live(100, 'A', 0, 20)];
    expect(computePriceRecurrence(input(rows)).kind).toBe('none');
  });
});

describe('historyHasContinuity', () => {
  it('a full backfill always has continuity', () => {
    expect(historyHasContinuity({ rowDates: [day(0)], backfilled: true, asOf: day(200) })).toBe(true);
  });

  it('without a backfill, a gap of 14 days with no row keeps continuity', () => {
    expect(historyHasContinuity({ rowDates: [day(0), day(15)], backfilled: false, asOf: day(15) })).toBe(true);
  });

  it('without a backfill, a gap of more than 14 days with no row breaks it', () => {
    expect(historyHasContinuity({ rowDates: [day(0), day(16)], backfilled: false, asOf: day(16) })).toBe(false);
  });

  it('a stale last row counts as a gap up to the as-of day', () => {
    expect(historyHasContinuity({ rowDates: [day(0)], backfilled: false, asOf: day(14) })).toBe(true);
    expect(historyHasContinuity({ rowDates: [day(0)], backfilled: false, asOf: day(15) })).toBe(false);
  });

  it('no rows has no continuity', () => {
    expect(historyHasContinuity({ rowDates: [], backfilled: false, asOf: day(0) })).toBe(false);
  });
});

describe('parseMinSnapshots', () => {
  it('reads the setting the alerts read, defaulting to 3', () => {
    expect(parseMinSnapshots(null)).toBe(3);
    expect(parseMinSnapshots('5')).toBe(5);
    expect(parseMinSnapshots('0')).toBe(3);
    expect(parseMinSnapshots('junk')).toBe(3);
  });
});
