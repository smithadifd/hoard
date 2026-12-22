import { describe, it, expect } from 'vitest';
import { comparePlaytimes, median, computePlaytimeStats } from './playtime';

describe('median', () => {
  it('returns null for an empty list', () => {
    expect(median([])).toBeNull();
  });

  it('returns the middle value for an odd-length list', () => {
    expect(median([3, 1, 2])).toBe(2);
  });

  it('averages the two middle values for an even-length list', () => {
    expect(median([1, 2, 3, 4])).toBe(2.5);
  });

  it('does not mutate the input', () => {
    const input = [3, 1, 2];
    median(input);
    expect(input).toEqual([3, 1, 2]);
  });

  it('is robust to a single huge outlier (the AFK-account case)', () => {
    // Mean would be ~2010; median stays grounded.
    expect(median([10, 12, 15, 18, 20000])).toBe(15);
  });
});

describe('computePlaytimeStats', () => {
  it('returns null when there is no usable data', () => {
    expect(computePlaytimeStats([])).toBeNull();
    expect(computePlaytimeStats([0, 0, 0])).toBeNull();
  });

  it('drops non-positive entries before computing', () => {
    // positives: [60, 120, 180] minutes -> median 120 min -> 2.0 h, n=3
    const stats = computePlaytimeStats([0, 60, 120, 180, 0]);
    expect(stats).toEqual({ medianHours: 2, sampleSize: 3 });
  });

  it('converts minutes to hours rounded to one decimal', () => {
    // median 90 min -> 1.5 h
    expect(computePlaytimeStats([90])).toEqual({ medianHours: 1.5, sampleSize: 1 });
    // median 100 min -> 1.666.. -> 1.7 h
    expect(computePlaytimeStats([100])).toEqual({ medianHours: 1.7, sampleSize: 1 });
  });
});

const both = { hltbMain: 20, steamPlaytimeMedian: 50, steamPlaytimeSampleSize: 120, isReleased: true };

describe('comparePlaytimes', () => {
  it.each([
    ['above', 50, 20, 30],
    ['below', 12.5, 20, 7.5],
    ['equal', 20, 20, 0],
  ] as const)('%s: median %s against story %s differs by %s hours', (kind, median, story, gap) => {
    expect(comparePlaytimes({ ...both, steamPlaytimeMedian: median, hltbMain: story })).toEqual({
      kind, reviewerHours: median, storyHours: story, differenceHours: gap, sampleSize: 120, storyOrigin: 'cached',
    });
  });

  it('takes the gap between the rounded figures, so the displayed numbers add up', () => {
    // Raw gap 0.12 would round to 0.1, but the figures shown are 10.3 and 10.1.
    expect(comparePlaytimes({ ...both, steamPlaytimeMedian: 10.26, hltbMain: 10.14 }))
      .toMatchObject({ kind: 'above', reviewerHours: 10.3, storyHours: 10.1, differenceHours: 0.2 });
    expect(comparePlaytimes({ ...both, steamPlaytimeMedian: 10.3, hltbMain: 10.34 }))
      .toMatchObject({ kind: 'equal', differenceHours: 0 });
  });

  it('names a manually entered main story', () => {
    expect(comparePlaytimes({ ...both, hltbManual: true })).toMatchObject({ storyOrigin: 'manual' });
  });

  it.each([undefined, null, 0, -5, NaN, Infinity, 0.04])('main story %s leaves only the median', (hltbMain) => {
    expect(comparePlaytimes({ ...both, hltbMain })).toEqual({ kind: 'single-source', source: 'steam_reviews' });
  });

  it.each([undefined, null, 0, -5, NaN, Infinity, 0.04])('median %s leaves only the story', (steamPlaytimeMedian) => {
    expect(comparePlaytimes({ ...both, steamPlaytimeMedian })).toEqual({ kind: 'single-source', source: 'hltb' });
  });

  it('needs at least 20 reviews behind the median', () => {
    expect(comparePlaytimes({ ...both, steamPlaytimeSampleSize: 20 })).toMatchObject({ kind: 'above' });
    for (const steamPlaytimeSampleSize of [19, 0, NaN, null, undefined]) {
      expect(comparePlaytimes({ ...both, steamPlaytimeSampleSize })).toEqual({ kind: 'insufficient-sample' });
    }
  });

  it('ignores a median sampled before release', () => {
    expect(comparePlaytimes({ ...both, isReleased: false })).toEqual({ kind: 'single-source', source: 'hltb' });
    expect(comparePlaytimes({ ...both, isReleased: null })).toMatchObject({ kind: 'above' });
  });

  it('reports neither when no measure is usable', () => {
    expect(comparePlaytimes({})).toEqual({ kind: 'neither' });
  });
});
