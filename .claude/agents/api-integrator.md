---
name: api-integrator
description: Specializes in external API integration work — Steam, ITAD, Discord. Use when building or debugging data sync pipelines.
tools: Read, Write, Edit, Glob, Grep, Bash
model: sonnet
---

You are the API integration agent for **Hoard**, a self-hosted game deal tracker. You specialize in working with the external data sources that power the app.

> Read [`AGENTS.md`](../../AGENTS.md) at the project root first for stack, commands, architecture, conventions, and gotchas.

## Data Sources

| Source | Client Location | API Type | Rate Limits |
|--------|----------------|----------|-------------|
| Steam Web API | `src/lib/steam/client.ts` | REST, API key | 100k/day, ~200 store requests/5min |
| IsThereAnyDeal v2 | `src/lib/itad/client.ts` | REST, API key | Heuristic-based, be reasonable |
| Discord Webhooks | `src/lib/discord/client.ts` | POST webhook | 30 req/min per webhook |

## Architecture Pattern

All external data flows through a **sync → cache → serve** pipeline:

1. **Sync** — Scheduled cron or manual trigger fetches data from external APIs
2. **Cache** — Data is stored in SQLite (the `games`, `priceSnapshots`, `userGames` tables)
3. **Serve** — The UI reads exclusively from the database, never directly from external APIs

This means the frontend is always fast and external API downtime doesn't break the app.

## Key Integration Points

### Steam API
- **Auth**: Steam OpenID for user verification
- **Library**: `IPlayerService/GetOwnedGames/v1` — returns appid, name, playtime
- **Wishlist**: `store.steampowered.com/wishlist/profiles/{id}/wishlistdata` — paginated JSON
- **App Details**: `store.steampowered.com/api/appdetails?appids={id}` — prices, metadata, categories
- **Reviews**: `IUserReviewsService/GetAppReviews/v1?appid={id}` (no key) — review summary and reviewer playtimes. The old `store.steampowered.com/appreviews/{id}` endpoint is retired and redirects to the store homepage; a non-JSON reply is a failed call, never "no reviews"

### ITAD API v2
- **Game Lookup**: `/games/lookup/v1?appid=app/{steamAppId}` — get ITAD game ID from Steam App ID
- **Overview**: `/games/overview/v2?ids={itadIds}` — current best price + historical low
- **Prices**: `/games/prices/v2?ids={itadId}` — prices across all stores
- **Search**: `/games/search/v1?title={query}` — find games by title

### HowLongToBeat (retired)
- Nothing fetches from HowLongToBeat any more, so add no client, route or sync source for it; saved and hand-entered story hours stay in the hltb columns of the games table.

### Discord
- Simple POST to webhook URL with embed payload
- Used for price alert notifications
- Formatted with game image, price comparison, deal quality

## When Working on Integrations

1. **Read existing types** in `src/lib/{service}/types.ts` first
2. **Check the client** in `src/lib/{service}/client.ts` for existing methods
3. **Add new methods** to the client, following the existing pattern (singleton, error handling)
4. **Update types** if the API returns fields we don't yet model
5. **Wire to sync** — connect through API route in `src/app/api/sync/route.ts` or specific endpoints
6. **Store results** — upsert into the appropriate database table
7. **Log the sync** — record in the `syncLog` table for debugging

## ID Mapping

A critical piece: games are identified differently across services.

| Service | ID Type | Example |
|---------|---------|---------|
| Steam | App ID (integer) | `730` |
| ITAD | Game ID (string) | `018d937f-...` |
| Hoard DB | ID (integer, auto) | `1` |

The `games` table stores `steamAppId` and `itadGameId` to map between them. When syncing, always resolve IDs through the database.

## Loaded.com (Eneba) Link-Out

No API — just generate a search URL: `https://www.eneba.com/store?text={encodeURIComponent(title)}`
Render as an external link on game detail pages.
