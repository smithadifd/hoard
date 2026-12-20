import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HLTBClient, HLTBProviderError } from './client';

// Routes the three request kinds the client makes: the homepage, the auth init
// and the search POST. Module-level auth caching means a fresh client still
// reuses state, so every test answers all three.
function stubFetch(search: () => Response) {
  return vi.spyOn(global, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes('init')) {
      return new Response(JSON.stringify({ token: 't', hpKey: 'k', hpVal: 'v' }), { status: 200 });
    }
    const parsed = new URL(url);
    if (parsed.hostname === 'howlongtobeat.com' && parsed.pathname === '/') {
      return new Response('<html></html>', { status: 200 });
    }
    return search();
  });
}

describe('HLTBClient.search', () => {
  let client: HLTBClient;

  beforeEach(() => {
    client = new HLTBClient();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('throws a provider error when HLTB answers with an HTML challenge page', async () => {
    stubFetch(() => new Response('<html><title>Client Challenge</title></html>', { status: 200 }));

    await expect(client.search('Hades')).rejects.toBeInstanceOf(HLTBProviderError);
  });

  it('throws a provider error on a 403, after the fresh-auth retry', async () => {
    stubFetch(() => new Response('forbidden', { status: 403 }));

    await expect(client.search('Hades')).rejects.toBeInstanceOf(HLTBProviderError);
  });

  it('throws a provider error on a 5xx', async () => {
    stubFetch(() => new Response('down', { status: 503 }));

    await expect(client.search('Hades')).rejects.toBeInstanceOf(HLTBProviderError);
  });

  it('throws a provider error when the JSON has no result list', async () => {
    stubFetch(() => new Response(JSON.stringify({ error: 'x' }), { status: 200 }));

    await expect(client.search('Hades')).rejects.toBeInstanceOf(HLTBProviderError);
  });

  it('resolves null for a valid empty result', async () => {
    stubFetch(() => new Response(JSON.stringify({ data: [] }), { status: 200 }));

    await expect(client.search('Zzzz Not A Game')).resolves.toBeNull();
  });

  it('returns the best match for a valid result', async () => {
    stubFetch(
      () =>
        new Response(
          JSON.stringify({ data: [{ game_id: 1, game_name: 'Hades', comp_main: 72000 }] }),
          { status: 200 },
        ),
    );

    const result = await client.search('Hades');
    expect(result?.name).toBe('Hades');
    expect(result?.gameplayMain).toBe(20);
  });
});
