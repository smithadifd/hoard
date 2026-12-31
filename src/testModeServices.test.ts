import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { fixtureContext } from '../test/test-mode-context';
import { installTestFetch } from '../scripts/test-mode-fetch.mjs';

const stored = vi.hoisted(() => ({
  getAllSettings: vi.fn(() => ({
    steam_api_key: 'stored-invented-steam-key', steam_user_id: '00000000000000002',
    itad_api_key: 'stored-invented-itad-key', discord_webhook_url: 'https://stored.fixture.invalid/deals',
    discord_ops_webhook_url: 'https://stored.fixture.invalid/operations',
  })),
  setSetting: vi.fn(),
}));
vi.mock('@/lib/db/queries', () => ({ ...stored, getNotificationPreferences: () => ({ frequency: { throttleHours: 24, digestHour: 12 } }) }));
vi.mock('@/lib/auth-helpers', () => ({ requireUserIdFromRequest: async () => 'fixture-player' }));
vi.mock('@/lib/onboarding/state', () => ({ updateOnboardingState: vi.fn() }));
const task = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn(), execute: vi.fn(), getNextRun: () => null }));
vi.mock('node-cron', () => ({ default: { createTask: vi.fn(() => task) } }));

const fixture = fixtureContext();
const originalFetch = globalThis.fetch;
const transport = vi.fn<typeof fetch>(async () => { throw new Error('Real transport touched'); });
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv('DATABASE_URL', undefined);
  vi.stubEnv('DEMO_MODE', 'false');
  vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', 'false');
  for (const [key, value] of Object.entries(fixture.env)) vi.stubEnv(key, value);
  vi.stubEnv('STEAM_API_KEY', 'environment-invented-key');
  vi.stubEnv('ITAD_API_KEY', 'environment-invented-key');
  vi.stubEnv('DISCORD_WEBHOOK_URL', 'https://environment.fixture.invalid/webhook');
  Reflect.deleteProperty(globalThis, Symbol.for('hoard.test.fetch'));
  Reflect.deleteProperty(globalThis, Symbol.for('hoard.scheduler.tasks'));
  globalThis.fetch = transport;
  installTestFetch();
});
afterEach(() => {
  vi.unstubAllEnvs();
  globalThis.fetch = originalFetch;
  Reflect.deleteProperty(globalThis, Symbol.for('hoard.test.fetch'));
  Reflect.deleteProperty(globalThis, Symbol.for('hoard.scheduler.tasks'));
});

describe('test-mode service boundary', () => {
  it('stored credentials and inherited credentials are powerless', async () => {
    const { getEffectiveConfig } = await import('./lib/config');
    const config = getEffectiveConfig();
    expect(config.steamApiKey).toBe('fixture-steam-key');
    expect(config.steamUserId).toBe('00000000000000001');
    expect(config.itadApiKey).toBe('fixture-itad-key');
    expect(config.discordWebhookUrl).toBe('https://discord.com/api/webhooks/fixture/fixture');
    expect(config.discordOpsWebhookUrl).toBe('https://discord.com/api/webhooks/fixture/operations');
    expect(config.databaseUrl).toBe(fixture.context.database);
    expect(config.appUrl).toBe(fixture.context.origin);
    expect(stored.getAllSettings).not.toHaveBeenCalled();
  });
  it('the unchanged Steam client consumes invented owned games, details and reviews', async () => {
    const { SteamClient } = await import('./lib/steam/client');
    const client = new SteamClient();
    expect((await client.getOwnedGames()).games[0].name).toBe('Lantern Circuit 1');
    expect((await client.getAppDetails(900000001))?.name).toBe('Lantern Circuit');
    expect(await client.getWishlist()).toEqual([]);
    expect((await client.getReviewSummary(900000001))?.total_reviews).toBe(120);
    expect(transport).not.toHaveBeenCalled();
  });
  it('the unchanged IsThereAnyDeal client consumes an invented lookup', async () => {
    const { ITADClient } = await import('./lib/itad/client');
    expect((await new ITADClient().lookupBySteamAppId(900000001))?.game?.title).toBe('Lantern Circuit');
    expect(transport).not.toHaveBeenCalled();
  });
  it('the unchanged Discord client accepts an invented webhook reply', async () => {
    const { DiscordClient } = await import('./lib/discord/client');
    expect(await new DiscordClient().send('Invented fixture message')).toBe(true);
    expect(transport).not.toHaveBeenCalled();
  });
  it('the unchanged onboarding direct probe consumes the Steam stub', async () => {
    const { POST } = await import('./app/api/onboarding/validate-steam/route');
    const response = await POST(new NextRequest('http://127.0.0.1:3100/api/onboarding/validate-steam', {
      method: 'POST', body: JSON.stringify({ steamApiKey: 'invented-probe-key', steamUserId: '00000000000000001' }),
    }));
    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual({ ok: true, profileVisible: true, gameCount: 36 });
    expect(stored.setSetting).toHaveBeenCalledWith('steam_api_key', 'invented-probe-key', 'Steam Web API key');
    expect(transport).not.toHaveBeenCalled();
  });
  it.each(['/api/sync', '/api/sync/sources', '/api/steam/sync', '/api/onboarding/drain'])('refuses sync admission at %s', async (path) => {
    const { withAuth } = await import('./lib/utils/api');
    const handler = vi.fn(() => new Response('started'));
    const response = await withAuth(new Request(fixture.context.origin + path, { method: 'POST' }), handler);
    expect(response.status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });
  it('allows ordinary writes and sync status reads', async () => {
    const { withAuth } = await import('./lib/utils/api');
    for (const [path, method] of [['/api/games/1', 'PATCH'], ['/api/settings', 'PUT'], ['/api/sync', 'GET']]) {
      const response = await withAuth(new Request(fixture.context.origin + path, { method }), () => new Response('ordinary'));
      expect(await response.text()).toBe('ordinary');
    }
  });
  it('refuses scheduler registration', async () => {
    const { registerTask, getTaskStatus } = await import('./lib/scheduler');
    expect(() => registerTask('fixture', '* * * * *', async () => {})).toThrow('Scheduler registration is unavailable in test mode');
    expect(getTaskStatus()).toEqual([]);
  });
  it('refuses scheduler start and manual run even for a task registered earlier', async () => {
    vi.stubEnv('HOARD_TEST_MODE', 'false');
    const scheduler = await import('./lib/scheduler');
    scheduler.registerTask('fixture', '* * * * *', async () => {});
    vi.stubEnv('HOARD_TEST_MODE', 'true');
    expect(() => scheduler.startScheduler()).toThrow('Scheduler start is unavailable in test mode');
    await expect(scheduler.runTaskNow('fixture')).rejects.toThrow('Scheduler manual run is unavailable in test mode');
    expect(task.start).not.toHaveBeenCalled();
    expect(task.execute).not.toHaveBeenCalled();
  });
  it('normal mode still registers, starts and manually executes a task', async () => {
    vi.stubEnv('HOARD_TEST_MODE', 'false');
    const scheduler = await import('./lib/scheduler');
    scheduler.registerTask('fixture', '* * * * *', async () => {});
    scheduler.startScheduler();
    expect(await scheduler.runTaskNow('fixture')).toBe(true);
    expect(scheduler.getTaskStatus().map((entry) => entry.name)).toEqual(['fixture']);
    expect(task.start).toHaveBeenCalledOnce();
    expect(task.execute).toHaveBeenCalledOnce();
  });
  it('demo mode still skips registration and blocks ordinary writes', async () => {
    vi.stubEnv('HOARD_TEST_MODE', 'false');
    vi.stubEnv('DEMO_MODE', 'true');
    const scheduler = await import('./lib/scheduler');
    scheduler.registerTask('fixture', '* * * * *', async () => {});
    expect(scheduler.getTaskStatus()).toEqual([]);
    const { proxy } = await import('./proxy');
    const response = proxy(new NextRequest('http://127.0.0.1:3100/api/games/1', { method: 'PATCH' }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'This action is disabled in demo mode.' });
  });
});
