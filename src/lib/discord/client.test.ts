import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DiscordClient } from './client';

// Mock getEffectiveConfig
vi.mock('../config', () => ({
  getEffectiveConfig: vi.fn(),
}));

import { getEffectiveConfig } from '../config';
const mockGetConfig = vi.mocked(getEffectiveConfig);

describe('DiscordClient', () => {
  let client: DiscordClient;

  beforeEach(() => {
    client = new DiscordClient();
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  describe('send', () => {
    it('returns false when webhook URL not configured', async () => {
      mockGetConfig.mockReturnValue({ discordWebhookUrl: '' } as never);

      const result = await client.send('test message');
      expect(result).toBe(false);
    });

    it('POSTs to webhook URL with correct payload', async () => {
      mockGetConfig.mockReturnValue({
        discordWebhookUrl: 'https://discord.com/api/webhooks/123/abc',
      } as never);

      const mockFetch = vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(null, { status: 204 })
      );

      const result = await client.send('hello', [{ title: 'Test', color: 0x00ff00 }]);
      expect(result).toBe(true);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://discord.com/api/webhooks/123/abc',
        expect.objectContaining({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const body = JSON.parse(mockFetch.mock.calls[0][1]!.body as string);
      expect(body.content).toBe('hello');
      expect(body.embeds).toHaveLength(1);
      expect(body.embeds[0].title).toBe('Test');
    });

    it('returns false on network error', async () => {
      mockGetConfig.mockReturnValue({
        discordWebhookUrl: 'https://discord.com/api/webhooks/123/abc',
      } as never);

      vi.spyOn(global, 'fetch').mockRejectedValue(new Error('Network error'));

      const result = await client.send('test');
      expect(result).toBe(false);
    });

    it('returns false on non-200 response', async () => {
      mockGetConfig.mockReturnValue({
        discordWebhookUrl: 'https://discord.com/api/webhooks/123/abc',
      } as never);

      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(null, { status: 429 })
      );

      const result = await client.send('test');
      expect(result).toBe(false);
    });

    it('logs the HTTP status and at most 300 body characters, never the webhook URL', async () => {
      const webhookUrl = 'https://discord.com/api/webhooks/123/super-secret-token';
      mockGetConfig.mockReturnValue({ discordWebhookUrl: webhookUrl } as never);
      const tail = 'BODYTAIL';
      const body = `${'x'.repeat(300)}${tail}`;
      vi.spyOn(global, 'fetch').mockResolvedValue(new Response(body, { status: 429 }));
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        const result = await client.send('hello');

        expect(result).toBe(false);
        const logged = err.mock.calls.map((call) => call.map((part) => String(part)).join(' ')).join('\n');
        expect(logged).toContain('429');
        expect(logged).toContain('x'.repeat(300));
        expect(logged).not.toContain(tail);
        expect(logged).not.toContain(webhookUrl);
        expect(logged).not.toContain('super-secret-token');
      } finally {
        err.mockRestore();
      }
    });

  });

  describe('sendPriceAlert', () => {
    beforeEach(() => {
      mockGetConfig.mockReturnValue({
        discordWebhookUrl: 'https://discord.com/api/webhooks/123/abc',
      } as never);
    });

    it('sends correct embed for ATL deal', async () => {
      const mockFetch = vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(null, { status: 204 })
      );

      await client.sendPriceAlert({
        title: 'Test Game',
        currentPrice: 5.99,
        regularPrice: 29.99,
        historicalLow: 5.99,
        discountPercent: 80,
        store: 'Steam',
        storeUrl: 'https://store.steampowered.com/app/123',
      });

      const body = JSON.parse(mockFetch.mock.calls[0][1]!.body as string);
      const embed = body.embeds[0];
      expect(embed.title).toContain('ALL-TIME LOW');
      expect(embed.color).toBe(0x22c55e); // Green
    });

    it('sends correct embed for free game', async () => {
      const mockFetch = vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(null, { status: 204 })
      );

      await client.sendPriceAlert({
        title: 'Free Game',
        currentPrice: 0,
        regularPrice: 19.99,
        historicalLow: 4.99,
        discountPercent: 100,
        store: 'Steam',
        storeUrl: 'https://store.steampowered.com/app/456',
      });

      const body = JSON.parse(mockFetch.mock.calls[0][1]!.body as string);
      const embed = body.embeds[0];
      expect(embed.title).toContain('FREE GAME');
      expect(embed.color).toBe(0x9333ea); // Purple
      expect(embed.fields[0].value).toContain('FREE');
    });

    it('sends correct embed for threshold deal', async () => {
      const mockFetch = vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(null, { status: 204 })
      );

      await client.sendPriceAlert({
        title: 'Deal Game',
        currentPrice: 14.99,
        regularPrice: 29.99,
        historicalLow: 9.99,
        discountPercent: 50,
        store: 'GOG',
        storeUrl: 'https://gog.com/game/123',
      });

      const body = JSON.parse(mockFetch.mock.calls[0][1]!.body as string);
      const embed = body.embeds[0];
      expect(embed.title).toContain('Deal Alert');
      expect(embed.color).toBe(0xeab308); // Yellow
    });

    it('includes $/hr field when provided', async () => {
      const mockFetch = vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(null, { status: 204 })
      );

      await client.sendPriceAlert({
        title: 'Game',
        currentPrice: 10,
        regularPrice: 20,
        historicalLow: 10,
        discountPercent: 50,
        store: 'Steam',
        storeUrl: 'https://store.steampowered.com/app/1',
        dollarsPerHour: 2.50,
      });

      const body = JSON.parse(mockFetch.mock.calls[0][1]!.body as string);
      const fields = body.embeds[0].fields;
      const dollarField = fields.find((f: { name: string }) => f.name === '$/Hour');
      expect(dollarField).toBeDefined();
      expect(dollarField.value).toBe('$2.50/hr');
    });

    it('names the hours behind $/hr when the payload carries its basis', async () => {
      const mockFetch = vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(null, { status: 204 })
      );

      await client.sendPriceAlert({
        title: 'Game',
        currentPrice: 10,
        regularPrice: 20,
        historicalLow: 10,
        discountPercent: 50,
        store: 'Steam',
        storeUrl: 'https://store.steampowered.com/app/1',
        dollarsPerHour: 2.50,
        dollarsPerHourBasis: "Automatic: ~4h reviewers' median playtime (from 40 reviews)",
      });

      const body = JSON.parse(mockFetch.mock.calls[0][1]!.body as string);
      const dollarField = body.embeds[0].fields.find((f: { name: string }) => f.name === '$/Hour');
      expect(dollarField.value).toBe("$2.50/hr (Automatic: ~4h reviewers' median playtime (from 40 reviews))");
    });
  });

  describe('sendAtlDigest', () => {
    beforeEach(() => {
      mockGetConfig.mockReturnValue({
        discordWebhookUrl: 'https://discord.com/api/webhooks/123/abc',
      } as never);
    });

    const games = [
      { title: 'Game A', currentPrice: 4.99, regularPrice: 9.99, discountPercent: 50, store: 'Steam', storeUrl: 'https://store/a' },
      { title: 'Game B', currentPrice: 0, regularPrice: 19.99, discountPercent: 100, store: 'Steam', storeUrl: 'https://store/b' },
    ];

    it('frames a sale-day burst as "Just Hit All-Time Low" in green', async () => {
      const mockFetch = vi.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));

      await client.sendAtlDigest(games, 'new');

      const embed = JSON.parse(mockFetch.mock.calls[0][1]!.body as string).embeds[0];
      expect(embed.title).toContain('Just Hit All-Time Low');
      expect(embed.title).toContain('(2 games)');
      expect(embed.color).toBe(0x22c55e); // Green — matches the new-ATL accent
      expect(embed.description).toContain('Game A');
      expect(embed.description).toContain('Game B');
    });

    it('frames the daily roundup as "Still at All-Time Low" in gray (default kind)', async () => {
      const mockFetch = vi.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));

      await client.sendAtlDigest(games); // kind defaults to 'still'

      const embed = JSON.parse(mockFetch.mock.calls[0][1]!.body as string).embeds[0];
      expect(embed.title).toContain('Still at All-Time Low');
      expect(embed.color).toBe(0x6b7280); // Gray — lower-signal roundup
    });

    it('returns true without sending when the list is empty', async () => {
      const mockFetch = vi.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
      const result = await client.sendAtlDigest([], 'new');
      expect(result).toBe(true);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    // The short-history kind must not claim an all-time low. Repro game:
    // launched Apr 15, 2021, Hoard history since 2026-02-06.
    it("frames 'short-history' as history too short to trust, in amber, with the span on each line", async () => {
      const mockFetch = vi.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));

      await client.sendAtlDigest([
        {
          title: 'The Darkside Detective: A Fumble in the Dark',
          currentPrice: 3.99, regularPrice: 12.99, discountPercent: 69, store: 'Steam', storeUrl: 'https://store/795420',
          historySince: '2026-02-06', launchLabel: 'Apr 15, 2021',
        },
      ], 'short-history');

      const embed = JSON.parse(mockFetch.mock.calls[0][1]!.body as string).embeds[0];
      expect(embed.title).toBe('Low price, history too short to trust (1 game)');
      expect(embed.title).not.toContain('All-Time Low');
      expect(embed.color).toBe(0xf59e0b); // Amber — a caution, not a deal accent
      expect(embed.description).toContain('The Darkside Detective: A Fumble in the Dark');
      expect(embed.description).toContain('history since 2026-02-06, launched Apr 15, 2021');
      expect(embed.footer.text).not.toContain('historical low');
    });

    it('sends one message per chunk when the digest exceeds one embed', async () => {
      // Title length 2000 makes each rendered line 2051 characters, over half
      // of the 4000 description cap, so each of the 3 games is its own chunk.
      const longGames = Array.from({ length: 3 }, (_, i) => ({
        title: `G${i}${'x'.repeat(1998)}`,
        currentPrice: 1,
        regularPrice: 2,
        discountPercent: 50,
        store: 'Steam',
        storeUrl: `https://s/${i}`,
      }));
      const mockFetch = vi.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));

      const result = await client.sendAtlDigest(longGames, 'still');

      expect(result).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(3);
      for (let i = 0; i < 3; i++) {
        const payload = JSON.parse(mockFetch.mock.calls[i][1]!.body as string);
        expect(payload.embeds).toHaveLength(1);
        const embed = payload.embeds[0];
        expect(embed.description.length).toBeLessThanOrEqual(4000);
        expect(embed.description).toContain(`G${i}`);
        const embedChars =
          (embed.title?.length ?? 0) +
          (embed.description?.length ?? 0) +
          (embed.footer?.text?.length ?? 0);
        expect(embedChars).toBeLessThan(6000);
      }
    });

    it('returns false when a chunk is rejected and still sends the later chunks', async () => {
      const longGames = Array.from({ length: 3 }, (_, i) => ({
        title: `G${i}${'x'.repeat(1998)}`,
        currentPrice: 1,
        regularPrice: 2,
        discountPercent: 50,
        store: 'Steam',
        storeUrl: `https://s/${i}`,
      }));
      let calls = 0;
      vi.spyOn(global, 'fetch').mockImplementation(async () => {
        calls += 1;
        if (calls === 2) return new Response('rejected', { status: 400 });
        return new Response(null, { status: 204 });
      });
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        const result = await client.sendAtlDigest(longGames, 'still');

        expect(result).toBe(false);
        expect(calls).toBe(3);
      } finally {
        err.mockRestore();
      }
    });
  });

  describe('sendPricePaidSuggestion', () => {
    beforeEach(() => {
      mockGetConfig.mockReturnValue({
        discordWebhookUrl: 'https://discord.com/api/webhooks/123/abc',
      } as never);
    });

    const games = [
      { gameId: 10, title: 'Game A', suggested: 4.99, asOf: '2026-06-01' },
      { gameId: 20, title: 'Game B', suggested: 9.99, asOf: '2026-06-02' },
    ];

    it('collapses multiple captures into one embed listing every game', async () => {
      const mockFetch = vi.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));

      await client.sendPricePaidSuggestion(games);

      const body = JSON.parse(mockFetch.mock.calls[0][1]!.body as string);
      expect(body.embeds).toHaveLength(1);
      const embed = body.embeds[0];
      expect(embed.title).toContain('2 games');
      expect(embed.color).toBe(0x3b82f6);
      expect(embed.description).toContain('Game A');
      expect(embed.description).toContain('Game B');
      expect(embed.description).toContain('$4.99');
    });

    it('frames a single capture naturally (not "1 game")', async () => {
      const mockFetch = vi.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));

      await client.sendPricePaidSuggestion([games[0]]);

      const embed = JSON.parse(mockFetch.mock.calls[0][1]!.body as string).embeds[0];
      expect(embed.title).toContain('a game');
      expect(embed.title).not.toContain('1 game');
    });

    it('returns true without sending when the list is empty', async () => {
      const mockFetch = vi.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
      const result = await client.sendPricePaidSuggestion([]);
      expect(result).toBe(true);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('sendBackupNotification', () => {
    it('skips success notifications', async () => {
      const result = await client.sendBackupNotification({ success: true });
      expect(result).toBe(true);
    });

    it('sends failure notifications', async () => {
      mockGetConfig.mockReturnValue({
        discordWebhookUrl: 'https://discord.com/api/webhooks/123/abc',
      } as never);

      const mockFetch = vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(null, { status: 204 })
      );

      await client.sendBackupNotification({ success: false, error: 'Disk full' });

      const body = JSON.parse(mockFetch.mock.calls[0][1]!.body as string);
      const embed = body.embeds[0];
      expect(embed.title).toContain('Backup Failed');
      expect(embed.color).toBe(0xef4444); // Red
    });
  });
});
