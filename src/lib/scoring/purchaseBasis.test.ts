import { describe, it, expect } from 'vitest';
import {
  calculateDealScore,
  previewAutomaticBasis,
  purchaseBasisLabel,
  resolvePurchaseBasis,
  type PurchaseBasisInput,
} from './engine';
import { NEW_MEMBERSHIP_PLAYTIME_PREFERENCE, normalizePlaytimePreference, storyHours } from '@/lib/playtimeSource';

/** Released, usable median (50h from 120 reviews), cached story 20h. */
function input(overrides: Partial<PurchaseBasisInput> = {}): PurchaseBasisInput {
  return {
    playtimePreference: 'auto',
    hltbMain: 20,
    hltbManual: false,
    steamPlaytimeMedian: 50,
    steamPlaytimeSampleSize: 120,
    isReleased: true,
    ...overrides,
  };
}

/**
 * The pre-automatic resolver, frozen as it was before this policy existed.
 * Legacy and explicit preferences must keep exactly this {source, hours}.
 */
function frozenLegacy(i: {
  playtimeSource: string | null;
  hltbMain: number | null;
  steamPlaytimeMedian: number | null;
  isReleased: boolean | null;
}): { source: 'hltb' | 'steam_reviews' | null; hours: number | null } {
  const hltb = i.hltbMain ?? null;
  const steam = i.steamPlaytimeMedian ?? null;
  if (i.playtimeSource === 'steam_reviews') {
    if (steam != null) return { source: 'steam_reviews', hours: steam };
    return hltb != null ? { source: 'hltb', hours: hltb } : { source: null, hours: null };
  }
  if (hltb != null) return { source: 'hltb', hours: hltb };
  if (i.isReleased === false) return { source: null, hours: null };
  return steam != null ? { source: 'steam_reviews', hours: steam } : { source: null, hours: null };
}

describe('normalizePlaytimePreference', () => {
  it('reads no row as auto, keeps known values and fails an unknown value closed to hltb', () => {
    expect(normalizePlaytimePreference(null)).toBe('auto');
    expect(normalizePlaytimePreference(undefined)).toBe('auto');
    expect(normalizePlaytimePreference('auto')).toBe('auto');
    expect(normalizePlaytimePreference('hltb')).toBe('hltb');
    expect(normalizePlaytimePreference('steam_reviews')).toBe('steam_reviews');
    // L7: a corrupt stored value is never read as consent to the new default.
    expect(normalizePlaytimePreference('banana')).toBe('hltb');
  });

  it('creates new memberships with the automatic preference', () => {
    expect(NEW_MEMBERSHIP_PLAYTIME_PREFERENCE).toBe('auto');
  });
});

describe('storyHours', () => {
  it('is the story duration when finite and positive, else null', () => {
    expect(storyHours({ hltbMain: 12 })).toBe(12);
    expect(storyHours({ hltbMain: 0 })).toBeNull();
    expect(storyHours({ hltbMain: null })).toBeNull();
    expect(storyHours({ hltbMain: undefined })).toBeNull();
    expect(storyHours({ hltbMain: Number.NaN })).toBeNull();
  });
});

describe('resolvePurchaseBasis — automatic', () => {
  it('C1: prefers a usable reviewer median for a released game', () => {
    expect(resolvePurchaseBasis(input())).toEqual({
      preference: 'auto', source: 'steam_reviews', hours: 50, storyOrigin: null, fellBack: false, sampleSize: 120,
    });
  });

  it('C3: never uses the median for an unreleased game with no story hours', () => {
    const basis = resolvePurchaseBasis(input({ isReleased: false, hltbMain: null }));
    expect(basis).toMatchObject({ source: null, hours: null });
    const score = calculateDealScore({
      currentPrice: 30, regularPrice: 60, historicalLow: 30, reviewPercent: 85, hltbMainHours: basis.hours, personalInterest: 3,
    });
    expect(score.valueScore).toBe(50);
    expect(score.dollarsPerHour).toBeNull();
  });

  it('C11: a median from too few reviews is not usable; story hours fill in, labelled cached', () => {
    const basis = resolvePurchaseBasis(input({ steamPlaytimeMedian: 9, steamPlaytimeSampleSize: 12 }));
    expect(basis).toMatchObject({ source: 'hltb', hours: 20, storyOrigin: 'cached', fellBack: true });
    expect(purchaseBasisLabel(basis)).toBe('Automatic: 20h main story (HowLongToBeat, cached)');
  });

  it('C11b: a median with no recorded sample size is not usable', () => {
    expect(resolvePurchaseBasis(input({ steamPlaytimeSampleSize: null }))).toMatchObject({ source: 'hltb', hours: 20 });
  });

  it('C12: a zero median is not an estimate', () => {
    const basis = resolvePurchaseBasis(input({ steamPlaytimeMedian: 0, hltbMain: null }));
    expect(basis).toMatchObject({ source: null, hours: null });
    expect(purchaseBasisLabel(basis)).toBe('Automatic: No playtime estimate; value scored neutral');
  });

  it('C12b: zero story hours are not an estimate under automatic', () => {
    expect(resolvePurchaseBasis(input({ steamPlaytimeMedian: null, hltbMain: 0 }))).toMatchObject({ source: null, hours: null });
  });

  it('C13: nothing usable resolves to unknown hours, never zero', () => {
    const basis = resolvePurchaseBasis(input({ steamPlaytimeMedian: null, hltbMain: null }));
    expect(basis.source).toBeNull();
    expect(basis.hours).toBeNull();
  });

  it('C14: an unknown release status (null) may use the median', () => {
    expect(resolvePurchaseBasis(input({ isReleased: null }))).toMatchObject({ source: 'steam_reviews', hours: 50 });
  });

  it('C15: the median outranks manual story hours under automatic', () => {
    const basis = resolvePurchaseBasis(input({ hltbManual: true }));
    expect(basis).toMatchObject({ source: 'steam_reviews', hours: 50 });
    expect(purchaseBasisLabel(basis)).toBe("Automatic: ~50h reviewers' median playtime (from 120 reviews)");
  });

  it('C16: manual story hours fill in when no median is usable, labelled as entered', () => {
    const basis = resolvePurchaseBasis(input({ steamPlaytimeMedian: null, hltbManual: true }));
    expect(basis).toMatchObject({ source: 'hltb', hours: 20, storyOrigin: 'manual', fellBack: true });
    expect(purchaseBasisLabel(basis)).toBe('Automatic: 20h main story (entered by you)');
  });

  it('C17: an unreleased game may use story hours but not the median', () => {
    const basis = resolvePurchaseBasis(input({ isReleased: false }));
    expect(basis).toMatchObject({ source: 'hltb', hours: 20 });
    expect(basis.fellBack).toBe(false);
  });

  it('no membership row resolves exactly as automatic', () => {
    expect(resolvePurchaseBasis(input({ playtimePreference: null }))).toEqual(resolvePurchaseBasis(input()));
  });
});

describe('resolvePurchaseBasis — legacy and explicit preferences keep their old result', () => {
  it('L1: legacy hltb with story hours keeps story hours and its old score', () => {
    const basis = resolvePurchaseBasis(input({ playtimePreference: 'hltb' }));
    expect(basis).toMatchObject({ preference: 'hltb', source: 'hltb', hours: 20, fellBack: false });
    expect(purchaseBasisLabel(basis)).toBe('20h main story (HowLongToBeat, cached)');
  });

  it('L2: legacy hltb with no story falls back to the median', () => {
    expect(resolvePurchaseBasis(input({ playtimePreference: 'hltb', hltbMain: null })))
      .toMatchObject({ source: 'steam_reviews', hours: 50, fellBack: true });
  });

  it('L3: legacy hltb with zero story hours stays a zero-hour, value-neutral result', () => {
    const basis = resolvePurchaseBasis(input({ playtimePreference: 'hltb', hltbMain: 0 }));
    expect(basis).toMatchObject({ source: 'hltb', hours: 0 });
    const score = calculateDealScore({
      currentPrice: 30, regularPrice: 60, historicalLow: 30, reviewPercent: 85, hltbMainHours: basis.hours, personalInterest: 3,
    });
    expect(score.valueScore).toBe(50);
    expect(score.dollarsPerHour).toBeNull();
  });

  it('L4: legacy hltb never borrows the median for an unreleased game', () => {
    expect(resolvePurchaseBasis(input({ playtimePreference: 'hltb', hltbMain: null, isReleased: false })))
      .toMatchObject({ source: null, hours: null });
  });

  it('L5: legacy hltb applies no sample-size filter to its median fallback', () => {
    expect(resolvePurchaseBasis(input({
      playtimePreference: 'hltb', hltbMain: null, steamPlaytimeMedian: 9, steamPlaytimeSampleSize: 12,
    }))).toMatchObject({ source: 'steam_reviews', hours: 9 });
  });

  it('L6: every legacy and explicit cell equals the frozen pre-automatic resolver', () => {
    const stories = [null, 0, 20];
    const medians: Array<[number | null, number | null]> = [[null, null], [0, 120], [9, 12], [50, 120]];
    const releases = [true, false, null];
    let cells = 0;
    for (const pref of ['hltb', 'steam_reviews']) {
      for (const story of stories) {
        for (const [median, sample] of medians) {
          for (const released of releases) {
            const got = resolvePurchaseBasis({
              playtimePreference: pref, hltbMain: story, hltbManual: false,
              steamPlaytimeMedian: median, steamPlaytimeSampleSize: sample, isReleased: released,
            });
            const want = frozenLegacy({ playtimeSource: pref, hltbMain: story, steamPlaytimeMedian: median, isReleased: released });
            expect({ source: got.source, hours: got.hours }, `${pref}/${story}/${median}@${sample}/${released}`).toEqual(want);
            cells++;
          }
        }
      }
    }
    expect(cells).toBe(72);
  });

  it('L7: a corrupt stored value resolves as legacy hltb, never automatic', () => {
    const basis = resolvePurchaseBasis(input({ playtimePreference: 'banana' }));
    expect(basis).toMatchObject({ preference: 'hltb', source: 'hltb', hours: 20 });
  });

  it('E2: an explicit story choice with no story hours falls back to the median and says so', () => {
    const basis = resolvePurchaseBasis(input({ playtimePreference: 'hltb', hltbMain: null }));
    expect(basis.fellBack).toBe(true);
    expect(purchaseBasisLabel(basis, '2026-12-22T00:00:00.000Z')).toBe("Your choice: ~50h reviewers' median playtime (from 120 reviews)");
  });

  it('E4: an explicit Steam choice uses the median', () => {
    expect(resolvePurchaseBasis(input({ playtimePreference: 'steam_reviews' })))
      .toMatchObject({ source: 'steam_reviews', hours: 50, fellBack: false });
  });

  it('E5: an explicit Steam choice with no median falls back to story hours', () => {
    expect(resolvePurchaseBasis(input({ playtimePreference: 'steam_reviews', steamPlaytimeMedian: null })))
      .toMatchObject({ source: 'hltb', hours: 20, fellBack: true });
  });

  it('E6: an explicit Steam choice is honoured for an unreleased game', () => {
    expect(resolvePurchaseBasis(input({ playtimePreference: 'steam_reviews', isReleased: false })))
      .toMatchObject({ source: 'steam_reviews', hours: 50 });
  });
});

describe('purchaseBasisLabel', () => {
  it('names the origin: automatic, an explicit automatic choice, an explicit choice, or a legacy row', () => {
    expect(purchaseBasisLabel(resolvePurchaseBasis(input()))).toMatch(/^Automatic: /);
    expect(purchaseBasisLabel(resolvePurchaseBasis(input()), '2026-12-22T00:00:00.000Z')).toMatch(/^Automatic, your choice: /);
    expect(purchaseBasisLabel(resolvePurchaseBasis(input({ playtimePreference: 'steam_reviews' })), '2026-12-22T00:00:00.000Z'))
      .toMatch(/^Your choice: ~50h reviewers' median playtime/);
    expect(purchaseBasisLabel(resolvePurchaseBasis(input({ playtimePreference: 'steam_reviews' }))))
      .toBe("~50h reviewers' median playtime (from 120 reviews)");
  });

  it('never calls reviewer time a story length', () => {
    const label = purchaseBasisLabel(resolvePurchaseBasis(input()));
    expect(label).not.toMatch(/main story|to beat|length/i);
  });
});

describe('previewAutomaticBasis', () => {
  const prices = { currentPrice: 30, regularPrice: 60, historicalLow: 30, reviewPercent: 85, personalInterest: 3 };

  it('PV1: shows a legacy row on its own basis beside the automatic one, scored the same way', () => {
    const preview = previewAutomaticBasis(input({ playtimePreference: 'hltb', hltbMain: 5 }), prices);
    expect(preview.current).toMatchObject({ source: 'hltb', hours: 5 });
    expect(preview.automatic).toMatchObject({ source: 'steam_reviews', hours: 50 });
    expect(preview.currentScore).toEqual(calculateDealScore({ ...prices, hltbMainHours: 5 }));
    expect(preview.automaticScore).toEqual(calculateDealScore({ ...prices, hltbMainHours: 50 }));
    expect(preview.currentScore.overall).not.toBe(preview.automaticScore.overall);
  });

  it('PV2: an automatic row previews as itself', () => {
    const preview = previewAutomaticBasis(input(), prices);
    expect(preview.current).toEqual(preview.automatic);
    expect(preview.currentScore).toEqual(preview.automaticScore);
  });
});
