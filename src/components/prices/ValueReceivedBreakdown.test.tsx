// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import type { EnrichedGame } from '@/types';
import { ValueReceivedBreakdown } from './ValueReceivedBreakdown';

afterEach(() => { cleanup(); });

function owned(overrides: Partial<EnrichedGame> = {}): EnrichedGame {
  return {
    id: 1,
    steamAppId: 1,
    title: 'Owned',
    source: 'sync',
    genres: [],
    tags: [],
    isOwned: true,
    isWishlisted: false,
    isWatchlisted: false,
    isIgnored: false,
    wishlistedLocally: false,
    autoAlertDisabled: false,
    playtimeMinutes: 24 * 60,
    personalInterest: 3,
    isCoop: false,
    isMultiplayer: false,
    dataCompleteness: 'partial',
    valueReceivedTier: 'realized',
    valueReceivedLens: 'time',
    completionRatio: 0.8,
    isReleased: true,
    ...overrides,
  };
}

it('D7: a reviewer-median baseline is labelled as a comparison with reviewers, not the main story', () => {
  render(<ValueReceivedBreakdown game={owned({ playtimeSource: 'hltb', steamPlaytimeMedian: 30 })} />);
  expect(screen.getByText('Playtime vs reviewers’ median')).toBeTruthy();
  expect(screen.queryByText('Playtime vs main story')).toBeNull();
  expect(screen.getByText(/Steam reviewers’ median playtime, not the main story/)).toBeTruthy();
  expect(screen.getByText('24h / 30h (80%)')).toBeTruthy();
});

it('keeps the main-story wording for a story baseline', () => {
  render(<ValueReceivedBreakdown game={owned({ playtimeSource: 'auto', hltbMain: 30, steamPlaytimeMedian: 60 })} />);
  expect(screen.getByText('Playtime vs main story')).toBeTruthy();
  expect(screen.getByText(/HowLongToBeat main story/)).toBeTruthy();
});
