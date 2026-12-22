import { describe, it, expect } from 'vitest';
import {
  selectShelf,
  toSnapshotPairs,
  type ShelfCandidate,
  type ShelfEvent,
  type ShelfSnapshotPair,
  type ShelfSnapshotRow,
} from './shelf';

const TODAY = '2026-06-15';

/** YYYY-MM-DD `n` days before TODAY. */
function day(n: number): string {
  const d = new Date(`${TODAY}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

/** ISO timestamp at noon UTC `n` days before TODAY. */
function at(n: number): string {
  return `${day(n)}T12:00:00.000Z`;
}

function game(gameId: number, overrides: Partial<ShelfCandidate> = {}): ShelfCandidate {
  return {
    gameId,
    steamAppId: 1000 + gameId,
    title: `Game ${gameId}`,
    headerImageUrl: null,
    isOwned: true,
    isIgnored: false,
    completionStatus: 'unplayed',
    backlogState: null,
    playtimeMinutes: 0,
    personalInterest: 3,
    interestRatedAt: null,
    enjoymentRating: null,
    reviewScore: null,
    isCoop: false,
    hltbMain: null,
    steamPlaytimeMedian: null,
    isReleased: true,
    playtimeSource: 'hltb',
    ...overrides,
  };
}

/** An explicitly rated game in the Wanted tier. */
function wanted(gameId: number, interest: 4 | 5, overrides: Partial<ShelfCandidate> = {}): ShelfCandidate {
  return game(gameId, { personalInterest: interest, interestRatedAt: '2026-01-01', ...overrides });
}

function shown(gameId: number, daysAgo: number, extra: Partial<ShelfEvent> = {}): ShelfEvent {
  return { gameId, bucket: 'shelf-wanted', shownAt: at(daysAgo), acceptedAt: null, dismissedAt: null, ...extra };
}

function rotated(gameId: number, daysAgo: number): ShelfEvent {
  return shown(gameId, daysAgo, { dismissedAt: at(daysAgo) });
}

function shelf(
  candidates: ShelfCandidate[],
  opts: {
    events?: ShelfEvent[];
    pairs?: ShelfSnapshotPair[];
    affinity?: Array<[number, number]>;
    coop?: boolean;
    today?: string;
  } = {},
) {
  return selectShelf({
    candidates,
    genreAffinity: new Map(opts.affinity ?? []),
    snapshotPairs: opts.pairs ?? [],
    events: opts.events ?? [],
    today: opts.today ?? TODAY,
    coop: opts.coop ?? false,
  });
}

function wantedIds(result: ReturnType<typeof selectShelf>): number[] {
  return result.cards.filter((c) => c.slot === 'wanted').map((c) => c.gameId);
}

function gain(gameId: number, laterDaysAgo: number, from = 100, to = 160): ShelfSnapshotPair {
  return { gameId, earlierDate: day(laterDaysAgo + 3), earlierMinutes: from, laterDate: day(laterDaysAgo), laterMinutes: to };
}

describe('selectShelf — Wanted order', () => {
  it('orders interest 5 before 4, then shorter hours, unknown hours last, then review score', () => {
    const result = shelf([
      wanted(1, 4, { hltbMain: 2, reviewScore: 90 }),
      wanted(2, 5, { hltbMain: 30 }),
      wanted(3, 4, { hltbMain: null, reviewScore: 99 }),
      wanted(4, 4, { hltbMain: 2, reviewScore: 95 }),
    ]);
    expect(wantedIds(result)).toEqual([2, 4, 1]);
    expect(result.wantedCount).toBe(4);
  });

  it('ranks a known-hours game above an unknown-hours one whatever their reviews', () => {
    const result = shelf([
      wanted(1, 4, { hltbMain: null, reviewScore: 99 }),
      wanted(2, 4, { hltbMain: 50, reviewScore: 10 }),
      wanted(3, 5, { hltbMain: 80 }),
    ]);
    expect(wantedIds(result)).toEqual([3, 2, 1]);
  });

  it('requires interest_rated_at for the Wanted tier and only reports interest when it was rated', () => {
    const result = shelf([wanted(1, 5, { hltbMain: 5 }), game(2, { personalInterest: 5, interestRatedAt: null })]);
    expect(result.wantedCount).toBe(1);
    expect(result.cards[0].personalInterest).toBe(5);
    expect(result.cards.find((c) => c.gameId === 2)).toBeUndefined();
  });

  it('counts Wanted games and those of 10 story hours or fewer; reviewer time never counts as short', () => {
    const result = shelf([
      wanted(1, 5, { hltbMain: 10 }),
      wanted(2, 4, { hltbMain: 10.5 }),
      wanted(3, 4, { hltbMain: null }),
      wanted(4, 4, { steamPlaytimeMedian: 3 }),
      wanted(5, 4, { steamPlaytimeMedian: 5, playtimeSource: 'auto' }),
    ]);
    expect(result.wantedCount).toBe(5);
    expect(result.wantedShortCount).toBe(1);
    const fromReviews = shelf([wanted(4, 4, { steamPlaytimeMedian: 3 })]).cards[0];
    expect(fromReviews.estimatedHours).toBe(3);
    expect(fromReviews.hoursSource).toBe('steam_reviews');
  });
});

describe('selectShelf — eligibility', () => {
  it('treats 14 Steam minutes as unstarted and 15 as started', () => {
    const result = shelf([wanted(1, 5, { playtimeMinutes: 14 }), wanted(2, 5, { playtimeMinutes: 15 })]);
    expect(wantedIds(result)).toEqual([1]);
    expect(result.cards[0].steamMinutes).toBe(14);
  });

  it('excludes a game with a rated enjoyment', () => {
    const result = shelf([wanted(1, 5, { enjoymentRating: 4 }), wanted(2, 4)], {
      pairs: [gain(1, 1)],
    });
    expect(result.cards.map((c) => c.gameId)).toEqual([2]);
  });

  it('excludes hidden and done games from every slot', () => {
    const excluded = [
      wanted(1, 5, { backlogState: 'dropped' }),
      wanted(2, 5, { backlogState: 'snoozed' }),
      wanted(3, 5, { isIgnored: true }),
      wanted(4, 5, { completionStatus: 'beaten' }),
      wanted(5, 5, { completionStatus: 'completed' }),
      wanted(6, 5, { completionStatus: 'abandoned' }),
      wanted(7, 5, { isOwned: false }),
    ];
    const result = shelf([...excluded, wanted(8, 4, { backlogState: 'shortlisted', completionStatus: 'playing' })], {
      pairs: excluded.map((g) => gain(g.gameId, 1)),
    });
    expect(result.cards.map((c) => c.gameId)).toEqual([8]);
    expect(result.wantedCount).toBe(1);
  });

  it('never shows an explicit interest 1 or 2 game, even with the top genre affinity and review', () => {
    const result = shelf(
      [
        game(1, { personalInterest: 2, interestRatedAt: '2026-01-01', reviewScore: 98 }),
        game(2, { personalInterest: 1, interestRatedAt: '2026-01-01', reviewScore: 98 }),
        game(3, { reviewScore: 50 }),
      ],
      { affinity: [[1, 1], [2, 1], [3, 0.2]] },
    );
    expect(result.cards.map((c) => c.gameId)).toEqual([3]);
    expect(result.cards[0].reason).toBe('genre-you-play');
  });
});

describe('selectShelf — fallback tiers', () => {
  it('fills with highly-reviewed then genre-you-play when fewer than three are Wanted, each with its reason', () => {
    const result = shelf(
      [
        wanted(1, 4, { hltbMain: 8 }),
        game(2, { reviewScore: 85 }),
        game(3, { reviewScore: 84 }),
        game(4, { reviewScore: 40 }),
        game(5, { reviewScore: 92, personalInterest: 4 }),
      ],
      { affinity: [[3, 0.4], [4, 0.9]] },
    );
    expect(result.cards.map((c) => [c.gameId, c.reason])).toEqual([
      [1, 'wanted'],
      [2, 'highly-reviewed'],
      [4, 'genre-you-play'],
    ]);
    expect(result.cards.every((c) => c.slot === 'wanted')).toBe(true);
    expect(result.cards[1].personalInterest).toBeNull();
  });

  it('adds no fallback when three are Wanted, readmitting rotated Wanted games instead', () => {
    const result = shelf([wanted(1, 5), wanted(2, 4), wanted(3, 4), game(4, { reviewScore: 99 })], {
      affinity: [[4, 1]],
      events: [rotated(1, 0), rotated(2, 0)],
    });
    expect(wantedIds(result).sort()).toEqual([1, 2, 3]);
    expect(result.cards.every((c) => c.reason === 'wanted')).toBe(true);
  });

  it('leaves a slot empty rather than promote a game no tier admits', () => {
    const result = shelf([wanted(1, 5), game(2, { reviewScore: 60 })]);
    expect(result.cards.map((c) => c.gameId)).toEqual([1]);
  });
});

describe('selectShelf — stability and rotation', () => {
  const nine = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((id) => wanted(id, 4, { hltbMain: id }));

  it('keeps today’s open cards even when a higher-ranked game appears', () => {
    const events = [shown(4, 0), shown(5, 0), shown(6, 0)];
    expect(wantedIds(shelf(nine, { events }))).toEqual([4, 5, 6]);
  });

  it('keeps a shown fallback when a third Wanted game arrives, filling only freed slots', () => {
    const original = [wanted(1, 4), wanted(2, 4), game(3, { reviewScore: 90 })];
    expect(wantedIds(shelf(original))).toEqual([1, 2, 3]);
    const candidates = [...original, wanted(4, 5)];
    const events = [shown(1, 0), shown(2, 0), shown(3, 0)];
    expect(wantedIds(shelf(candidates, { events }))).toEqual([1, 2, 3]);
    expect(wantedIds(shelf(candidates, { events: events.slice(1) }))).toEqual([4, 2, 3]);
    expect(wantedIds(shelf(candidates))).toEqual([4, 1, 2]);
    expect(wantedIds(shelf(candidates.map((c) => c.gameId === 3 ? { ...c, backlogState: 'dropped' } : c), { events }))).toEqual([4, 1, 2]);
  });

  it('gives the same cards for the same inputs and day', () => {
    const first = shelf(nine, { events: [shown(1, 3)] });
    const second = shelf(nine, { events: [shown(1, 3)] });
    expect(second).toEqual(first);
    expect(wantedIds(first)).toEqual([2, 3, 4]);
  });

  it('skips a game shown on an earlier day', () => {
    expect(wantedIds(shelf(nine, { events: [shown(1, 1)] }))).toEqual([2, 3, 4]);
    expect(wantedIds(shelf(nine, { events: [shown(1, 6)] }))).toEqual([2, 3, 4]);
    expect(wantedIds(shelf(nine, { events: [shown(1, 7)] }))).toEqual([1, 2, 3]);
  });

  it('rotate yields three others, and the rotated three stay out for 7 days', () => {
    const rotations = [rotated(1, 0), rotated(2, 0), rotated(3, 0)];
    expect(wantedIds(shelf(nine, { events: rotations }))).toEqual([4, 5, 6]);
    const sixDaysLater = [rotated(1, 6), rotated(2, 6), rotated(3, 6)];
    expect(wantedIds(shelf(nine, { events: sixDaysLater }))).toEqual([4, 5, 6]);
    const sevenDaysLater = [rotated(1, 7), rotated(2, 7), rotated(3, 7)];
    expect(wantedIds(shelf(nine, { events: sevenDaysLater }))).toEqual([1, 2, 3]);
  });

  it('readmits rotated games in rank order when too few remain', () => {
    const four = nine.slice(0, 4);
    const result = shelf(four, { events: [rotated(1, 0), rotated(2, 0), rotated(3, 0)] });
    expect(wantedIds(result)).toEqual([1, 2, 4]);
  });

  it('ignores events from other buckets', () => {
    const upNext: ShelfEvent = { ...shown(1, 1), bucket: 'start-fresh' };
    expect(wantedIds(shelf(nine, { events: [upNext] }))).toEqual([1, 2, 3]);
  });
});

describe('selectShelf — pick up again', () => {
  it('never counts a first snapshot as a gain', () => {
    const rows: ShelfSnapshotRow[] = [{ gameId: 1, snapshotDate: day(1), playtimeMinutes: 300 }];
    expect(toSnapshotPairs(rows)).toEqual([]);
    const result = shelf([game(1, { playtimeMinutes: 300 })], { pairs: toSnapshotPairs(rows) });
    expect(result.cards).toEqual([]);
  });

  it('pairs consecutive snapshots in date order', () => {
    const rows: ShelfSnapshotRow[] = [
      { gameId: 1, snapshotDate: day(2), playtimeMinutes: 200 },
      { gameId: 1, snapshotDate: day(10), playtimeMinutes: 100 },
      { gameId: 1, snapshotDate: day(1), playtimeMinutes: 260 },
    ];
    expect(toSnapshotPairs(rows).map((p) => [p.earlierDate, p.laterDate])).toEqual([
      [day(10), day(2)],
      [day(2), day(1)],
    ]);
  });

  it('uses a gain dated 60 days ago but not one 61 days ago', () => {
    const g = game(1, { playtimeMinutes: 600 });
    expect(shelf([g], { pairs: [gain(1, 61)] }).cards).toEqual([]);
    const card = shelf([g], { pairs: [gain(1, 60)] }).cards[0];
    expect(card.slot).toBe('pick-up-again');
    expect(card.reason).toBe('pick-up-again');
    expect(card.lastGainDate).toBe(day(60));
    expect(card.gainedMinutes).toBe(60);
  });

  it('picks the game whose latest gain is newest and ignores flat pairs', () => {
    const result = shelf([game(1, { playtimeMinutes: 900 }), game(2, { playtimeMinutes: 900 }), game(3, { playtimeMinutes: 900 })], {
      pairs: [gain(1, 20), gain(2, 5), gain(3, 1, 400, 400)],
    });
    expect(result.cards.map((c) => [c.gameId, c.slot])).toEqual([[2, 'pick-up-again']]);
  });

  it('is never one of the wanted cards, and keeps today’s shown pick-up card', () => {
    const result = shelf([wanted(1, 5, { playtimeMinutes: 10 }), game(2, { playtimeMinutes: 500 })], {
      pairs: [gain(1, 1, 0, 10), gain(2, 9)],
    });
    expect(result.cards.map((c) => [c.gameId, c.slot])).toEqual([
      [1, 'wanted'],
      [2, 'pick-up-again'],
    ]);
    const kept = shelf([game(2, { playtimeMinutes: 500 }), game(3, { playtimeMinutes: 500 })], {
      pairs: [gain(2, 9), gain(3, 1)],
      events: [{ ...shown(2, 0), bucket: 'shelf-resume' }],
    });
    expect(kept.cards.map((c) => c.gameId)).toEqual([2]);
  });

  it.each([0, 6, 7])('honours a pick-up rotation %i days ago with or without an alternative', (daysAgo) => {
    const candidates = [game(1, { playtimeMinutes: 500 }), game(2, { playtimeMinutes: 500 })];
    const opts = {
      pairs: [gain(1, 1), gain(2, 2)],
      events: [{ ...rotated(1, daysAgo), bucket: 'shelf-resume' }],
    };
    expect(shelf(candidates, opts).cards.map((c) => c.gameId)).toEqual(daysAgo < 7 ? [2] : [1]);
    expect(shelf(candidates.slice(0, 1), opts).cards.map((c) => c.gameId)).toEqual(daysAgo < 7 ? [] : [1]);
  });
});

describe('selectShelf — co-op toggle', () => {
  it('filters all four slots to co-op games', () => {
    const candidates = [
      wanted(1, 5, { isCoop: false }),
      wanted(2, 5, { isCoop: true }),
      game(3, { reviewScore: 95, isCoop: false }),
      game(4, { reviewScore: 90, isCoop: true }),
      game(5, { isCoop: true }),
      game(6, { playtimeMinutes: 500, isCoop: false }),
      game(7, { playtimeMinutes: 500, isCoop: true }),
    ];
    const opts = { affinity: [[5, 0.5]] as Array<[number, number]>, pairs: [gain(6, 1), gain(7, 4)] };
    const coop = shelf(candidates, { ...opts, coop: true });
    expect(coop.cards.map((c) => [c.gameId, c.reason])).toEqual([
      [2, 'wanted'],
      [4, 'highly-reviewed'],
      [5, 'genre-you-play'],
      [7, 'pick-up-again'],
    ]);
    expect(coop.cards.every((c) => c.isCoop)).toBe(true);
    const all = shelf(candidates, { ...opts, coop: false });
    expect(all.cards.map((c) => c.gameId)).toEqual([1, 2, 3, 6]);
  });
});

describe('selectShelf — card fields', () => {
  it('carries no finish, worth-another-look or enjoyed field', () => {
    const result = shelf([wanted(1, 5), game(2, { playtimeMinutes: 500 })], { pairs: [gain(2, 1)] });
    for (const card of result.cards) {
      for (const key of Object.keys(card)) expect(key).not.toMatch(/finish|worth|enjoy/i);
      for (const value of Object.values(card)) {
        if (typeof value === 'string') expect(value).not.toMatch(/finish|worth another look|enjoy/i);
      }
    }
  });
});
