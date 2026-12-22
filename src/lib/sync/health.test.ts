import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../db/queries', () => ({
  getRecentSyncStats: vi.fn(),
  getSyncLogsSince: vi.fn(),
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  getFirstUserId: () => 'default',
  getSteamPlaytimeUserIds: () => ['default'],
}));

vi.mock('../discord/client', () => ({
  getDiscordClient: vi.fn(),
}));

vi.mock('../notifications/create', () => ({
  createNotification: vi.fn().mockReturnValue(null),
}));
vi.mock('./steam-playtime-health', () => ({
  getSteamPlaytimeHealth: () => ({ state: 'unknown', collections: [], lastSampleAt: null, warning: null }),
}));
import { evaluateSyncHealth, sendWeeklyHealthSummary } from './health';
import { getRecentSyncStats, getSyncLogsSince, getSetting, setSetting } from '../db/queries';
import { getDiscordClient } from '../discord/client';

const mockGetRecentSyncStats = vi.mocked(getRecentSyncStats);
const mockGetSyncLogsSince = vi.mocked(getSyncLogsSince);
const mockGetSetting = vi.mocked(getSetting);
const mockSetSetting = vi.mocked(setSetting);
const mockGetDiscordClient = vi.mocked(getDiscordClient);

function makeMockDiscord() {
  return {
    sendOperationalAlert: vi.fn().mockResolvedValue(true),
  } as unknown as ReturnType<typeof getDiscordClient>;
}

describe('evaluateSyncHealth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does nothing when source has no threshold defined', async () => {
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    await evaluateSyncHealth('steam_library', { attempted: 10, succeeded: 2, failed: 8, skipped: 0 });

    expect(mockDiscord.sendOperationalAlert).not.toHaveBeenCalled();
  });

  it('does nothing when stats.attempted is 0', async () => {
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    await evaluateSyncHealth('price-history-backfill', { attempted: 0, succeeded: 0, failed: 0, skipped: 0 });

    expect(mockDiscord.sendOperationalAlert).not.toHaveBeenCalled();
  });

  it('does nothing when success rate is at or above threshold', async () => {
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    // price-history-backfill threshold is 0.50, rate here is 5/10 = 0.50
    await evaluateSyncHealth('price-history-backfill', { attempted: 10, succeeded: 5, failed: 5, skipped: 0 });

    expect(mockDiscord.sendOperationalAlert).not.toHaveBeenCalled();
  });

  it('sends Discord alert when rate is below threshold', async () => {
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);
    mockGetRecentSyncStats.mockReturnValue([]);

    // price-history-backfill threshold is 0.50, rate here is 1/10 = 0.10
    await evaluateSyncHealth('price-history-backfill', { attempted: 10, succeeded: 1, failed: 9, skipped: 0 });

    expect(mockDiscord.sendOperationalAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Low Success Rate: price-history-backfill',
        color: 0xf59e0b,
      })
    );
  });

  it('does not alert for price-history-backfill when attempts are below the per-source floor', async () => {
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    // price-history-backfill requires ≥10 attempts before firing; 4 attempts at 0% should be silent
    await evaluateSyncHealth('price-history-backfill', { attempted: 4, succeeded: 0, failed: 0, skipped: 4 });

    expect(mockDiscord.sendOperationalAlert).not.toHaveBeenCalled();
  });

  it('alerts for price-history-backfill below the attempt floor when the items failed, e.g. a run stopped early because ITAD is down', async () => {
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);
    mockGetRecentSyncStats.mockReturnValue([]);

    await evaluateSyncHealth('price-history-backfill', { attempted: 3, succeeded: 0, failed: 3, skipped: 0 });

    expect(mockDiscord.sendOperationalAlert).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Low Success Rate: price-history-backfill' })
    );
  });

  it('does not alert for steam_playtime when games are only skipped for too few reviews', async () => {
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    // The normal day: a few wishlist games without enough reviews to sample.
    await evaluateSyncHealth('steam_playtime', { attempted: 3, succeeded: 0, failed: 0, skipped: 3 });

    expect(mockDiscord.sendOperationalAlert).not.toHaveBeenCalled();
  });

  it('alerts for steam_playtime when Steam fetches fail', async () => {
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);
    mockGetRecentSyncStats.mockReturnValue([]);

    await evaluateSyncHealth('steam_playtime', { attempted: 3, succeeded: 0, failed: 3, skipped: 0 });

    expect(mockDiscord.sendOperationalAlert).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Low Success Rate: steam_playtime' })
    );
  });

  it('alerts for reviews when every item failed, so a broken reviews endpoint cannot pass as healthy', async () => {
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);
    mockGetRecentSyncStats.mockReturnValue([]);

    await evaluateSyncHealth('reviews', { attempted: 100, succeeded: 0, failed: 100, skipped: 0 });

    expect(mockDiscord.sendOperationalAlert).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Low Success Rate: reviews' })
    );
  });

  it('includes recent run summary in Discord embed when prior runs exist', async () => {
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);
    mockGetRecentSyncStats.mockReturnValue([
      { status: 'success', itemsProcessed: 8, itemsAttempted: 10 },
      { status: 'partial', itemsProcessed: 3, itemsAttempted: 10 },
      { status: 'error', itemsProcessed: 0, itemsAttempted: 5 },
    ] as ReturnType<typeof getRecentSyncStats>);

    await evaluateSyncHealth('reviews', { attempted: 10, succeeded: 2, failed: 8, skipped: 0 });

    expect(mockDiscord.sendOperationalAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: expect.arrayContaining([
          expect.objectContaining({ name: 'Recent Runs', value: '8/10, 3/10' }),
        ]),
      })
    );
  });
});

describe('evaluateSyncHealth cooldown', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSetting.mockReturnValue(null);
    mockGetRecentSyncStats.mockReturnValue([]);
  });

  const bad = { attempted: 20, succeeded: 0, failed: 20, skipped: 0 };

  it('alerts once and stamps the source', async () => {
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    await evaluateSyncHealth('reviews', bad);

    expect(mockDiscord.sendOperationalAlert).toHaveBeenCalledTimes(1);
    expect(mockSetSetting).toHaveBeenCalledWith('sync_health_alerted_at:reviews', expect.any(String));
  });

  it('does not start the cooldown when no channel delivered the alert', async () => {
    const mockDiscord = makeMockDiscord();
    vi.mocked(mockDiscord.sendOperationalAlert).mockResolvedValue(false);
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    await evaluateSyncHealth('reviews', bad);

    expect(mockSetSetting).not.toHaveBeenCalled();
  });

  it('stays quiet while a recent alert for the same source is inside the cooldown', async () => {
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);
    mockGetSetting.mockReturnValue(new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());

    await evaluateSyncHealth('reviews', bad);

    expect(mockDiscord.sendOperationalAlert).not.toHaveBeenCalled();
  });

  it('alerts again once the cooldown has passed', async () => {
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);
    mockGetSetting.mockReturnValue(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString());

    await evaluateSyncHealth('reviews', bad);

    expect(mockDiscord.sendOperationalAlert).toHaveBeenCalledTimes(1);
  });
});

describe('sendWeeklyHealthSummary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends green embed when all sources have runs and good success rates', async () => {
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    // Return healthy logs for every source
    mockGetSyncLogsSince.mockReturnValue([
      {
        status: 'success',
        itemsProcessed: 10,
        itemsAttempted: 10,
        itemsFailed: 0,
        completedAt: new Date().toISOString(),
      },
    ] as unknown as ReturnType<typeof getSyncLogsSince>);

    await sendWeeklyHealthSummary();

    expect(mockDiscord.sendOperationalAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Weekly Sync Health Summary',
        description: 'All sync sources operating normally.',
        color: 0x22c55e, // Green
      })
    );
  });

  it('sends amber embed when a required source has no runs', async () => {
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);

    // Return empty for steam_library (required), logs for others
    mockGetSyncLogsSince.mockImplementation((source: string) => {
      if (source === 'steam_library') return [];
      return [
        {
          status: 'success',
          itemsProcessed: 10,
          itemsAttempted: 10,
          itemsFailed: 0,
          completedAt: new Date().toISOString(),
        },
      ] as unknown as ReturnType<typeof getSyncLogsSince>;
    });

    await sendWeeklyHealthSummary();

    expect(mockDiscord.sendOperationalAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Weekly Sync Health Summary',
        description: 'Some sync sources are below expected thresholds.',
        color: 0xf59e0b, // Amber
        fields: expect.arrayContaining([
          expect.objectContaining({ name: 'steam_library', value: 'No runs (expected weekly)' }),
        ]),
      })
    );
  });

  const log = (over: Record<string, unknown>) =>
    ({ status: 'success', itemsProcessed: 10, itemsAttempted: 10, itemsFailed: 0, completedAt: new Date().toISOString(), ...over });

  it('stays green when partial runs come from a handful of permanent failures', async () => {
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);
    mockGetSyncLogsSince.mockImplementation(((source: string) =>
      source === 'metadata_refresh'
        ? [log({ status: 'partial', itemsProcessed: 96, itemsAttempted: 100, itemsFailed: 4 })]
        : [log({})]) as unknown as typeof getSyncLogsSince);

    await sendWeeklyHealthSummary();

    expect(mockDiscord.sendOperationalAlert).toHaveBeenCalledWith(
      expect.objectContaining({ color: 0x22c55e })
    );
  });

  it('goes amber when a thresholded source is below its rate', async () => {
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);
    mockGetSyncLogsSince.mockImplementation(((source: string) =>
      source === 'metadata_refresh'
        ? [log({ status: 'partial', itemsProcessed: 0, itemsAttempted: 100, itemsFailed: 0 })]
        : [log({})]) as unknown as typeof getSyncLogsSince);

    await sendWeeklyHealthSummary();

    expect(mockDiscord.sendOperationalAlert).toHaveBeenCalledWith(
      expect.objectContaining({ color: 0xf59e0b })
    );
  });

  it('includes steam_playtime and itad_history, and judges itad_history by its share of successful runs', async () => {
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);
    mockGetSyncLogsSince.mockImplementation(((source: string) =>
      source === 'itad_history'
        ? [log({ status: 'error' }), log({ status: 'error' }), log({ status: 'error' }), log({})]
        : [log({})]) as unknown as typeof getSyncLogsSince);

    await sendWeeklyHealthSummary();

    const call = mockDiscord.sendOperationalAlert as unknown as ReturnType<typeof vi.fn>;
    const arg = call.mock.calls[0][0];
    const names = arg.fields.map((f: { name: string }) => f.name);
    expect(names).toContain('steam_playtime');
    expect(names).toContain('itad_history');
    // The retired HLTB source is no longer summarised, so it can never read as "No runs".
    expect(names).not.toContain('hltb');
    expect(arg.color).toBe(0xf59e0b);
  });

  it('counts skipped steam_playtime games as healthy', async () => {
    const mockDiscord = makeMockDiscord();
    mockGetDiscordClient.mockReturnValue(mockDiscord);
    mockGetSyncLogsSince.mockImplementation(((source: string) =>
      source === 'steam_playtime'
        ? [log({ status: 'success', itemsProcessed: 0, itemsAttempted: 3, itemsFailed: 0 })]
        : [log({})]) as unknown as typeof getSyncLogsSince);

    await sendWeeklyHealthSummary();

    expect(mockDiscord.sendOperationalAlert).toHaveBeenCalledWith(
      expect.objectContaining({ color: 0x22c55e })
    );
  });
});
