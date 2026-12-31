const KEY = Symbol.for('hoard.test.fetch');

const owned = Array.from({ length: 36 }, (_, i) => ({
  appid: 900000001 + i, name: `Lantern Circuit ${i + 1}`, playtime_forever: i * 30,
}));

/** One process-wide fetch boundary; stubs never delegate to the real transport. */
export function installTestFetch() {
  if (globalThis[KEY]) return globalThis[KEY];
  const original = globalThis.fetch;
  const state = { steam: 0, itad: 0, discord: 0, refused: 0 };
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)) {
      // Never follow a loopback redirect to an outside address.
      return original(input, { ...init, redirect: 'error' });
    }
    if (url.protocol === 'https:' && ['api.steampowered.com', 'store.steampowered.com'].includes(url.hostname)) {
      state.steam++;
      if (url.pathname.includes('GetOwnedGames')) return Response.json({ response: { game_count: owned.length, games: owned } });
      if (url.pathname.includes('GetWishlist')) return Response.json({ response: { items: [] } });
      if (url.pathname.includes('GetAppReviews')) return Response.json({ response: { success: 1, query_summary: { total_reviews: 120, total_positive: 108, total_negative: 12, review_score: 8, review_score_desc: 'Very Positive' }, reviews: [], cursor: '*' } });
      if (url.pathname.includes('appdetails')) {
        const id = url.searchParams.get('appids');
        return Response.json({ [id]: { success: true, data: { steam_appid: Number(id), name: 'Lantern Circuit', type: 'game', short_description: 'An invented clockwork expedition.', detailed_description: 'Explore a synthetic world of lanterns and circuits.', developers: ['Fixture Workshop'], publishers: ['Fixture Workshop'], genres: [{ id: '1', description: 'Adventure' }], categories: [], release_date: { coming_soon: false, date: '1 Jan, 2020' }, price_overview: { currency: 'USD', initial: 2000, final: 1000, discount_percent: 50 } } } });
      }
      if (url.pathname.includes('storesearch')) return Response.json({ items: [] });
      throw new Error('Unimplemented fixture Steam request');
    }
    if (url.protocol === 'https:' && url.hostname === 'api.isthereanydeal.com') {
      state.itad++;
      if (url.pathname === '/games/lookup/v1') {
        // One invented id per game, as the real service gives.
        const id = `00000000-0000-4000-8000-${(url.searchParams.get('appid') ?? '').padStart(12, '0')}`;
        return Response.json({ found: true, game: { id, title: 'Lantern Circuit', slug: 'lantern-circuit' } });
      }
      if (url.pathname === '/games/overview/v2') return Response.json({ prices: [], bundles: [] });
      if (['/games/search/v1', '/games/prices/v3', '/games/history/v2', '/deals/v2'].includes(url.pathname)) return Response.json([]);
      throw new Error('Unimplemented fixture IsThereAnyDeal request');
    }
    if (url.protocol === 'https:' && url.hostname === 'discord.com' && url.pathname.startsWith('/api/webhooks/')) {
      state.discord++;
      return new Response(null, { status: 204 });
    }
    state.refused++;
    throw new Error('Outside fetch refused in test mode');
  };
  globalThis[KEY] = state;
  return state;
}
