---
title: Discord alerts
description: How Hoard sends price alerts and ops notifications to Discord — watchlist setup, alert types, throttling, and webhook configuration.
---

Hoard sends price notifications to Discord when a watched game hits a threshold or reaches its all-time low. There are two webhook targets: one for deal alerts, one for operational events. Neither is required — if neither is configured, notifications are skipped silently.

For basic webhook setup (creating the URL in Discord, setting the env vars), see [Self-hosting](/self-hosting/). This page covers how alerts work once the webhooks are in place.

## Webhook targets

Two env vars control where notifications go:

| Variable | Purpose |
|---|---|
| `DISCORD_WEBHOOK_URL` | Price alerts — new lows, threshold hits, free games, and the daily "Today's low prices" digest |
| `DISCORD_OPS_WEBHOOK_URL` | Operational alerts — sync task failures, weekly health summary |

If `DISCORD_OPS_WEBHOOK_URL` is not set, ops alerts fall back to `DISCORD_WEBHOOK_URL`. If neither is set, all notifications are dropped without error. Both can also be set through Settings → Notifications in the UI, where the DB value takes priority over the env var at runtime.

See [Configuration](/self-hosting/configuration/) for the full variable reference.

## Alert types

The alert checker (`src/lib/sync/alerts.ts`) splits notifications into two tiers to reduce noise.

### Individual alerts

Sent as a standalone Discord embed per game. Triggers when any of the following is true:

- The game is currently free (100% discount)
- The current price is at or below a manually set target price
- The current price is a **new low**

Only the shared price-recurrence classification can call a price a new low (see [Scoring engine → New low or repeat](/architecture/scoring-engine/#new-low-or-repeat-price-recurrence)). Each run reads it with `getPriceRecurrence` for the run's date, and the immediate alert fires only for kind `new`. A repeat of an earlier low, a history too short or broken to judge (`unknown`), a first recorded price and a reduced regular price never produce a new-low alert, even when the provider's historical low dropped. A new low still alerts once per observed low: the same price, or a higher one, does not re-fire.

The new-low alert says so in both channels: the bell's body leads with "New low · was $X.XX" (the previous lowest price), and the Discord embed is titled "New low" with the same line. A threshold hit that happens to sit at a repeated low says "Back at its low · Nth time near this price, last in Mon YYYY" instead, and is never framed as a new low.

### Daily digest

Games at their low with a real discount that did not alert immediately are batched into one daily digest, headed **"Today's low prices (N games)"**, in the bell and in Discord. Its games run in three groups, in this order:

1. **New lows**, each with its price and "New low · was $X.XX". These are new lows already announced by an immediate alert; they stay in the day's list.
2. **Back at their low**: repeats, one line each, "Nth time near this price, last in Mon YYYY".
3. **History too short to judge**: "tracking since Mon YYYY". This includes games whose stored history starts long after launch, an `unknown` classification, and a first recorded price ("First recorded price · tracking since Mon YYYY").

A price classified `none` or `regular-reduced` is not a sale low and is left out. The bell opens the digest in a modal grouped the same way. A short list arrives in one Discord message. A list that would exceed Discord's embed limits is split into one message per chunk, in order, so a large digest is not rejected whole.

The digest is a **once-daily reminder**, sent independently of the price-check cadence. Price checks still run on `CRON_PRICE_CHECK` (every 12h by default), so new lows and free/threshold hits fire individually as often as that — but the daily list is sent once per day. The run on or after the configured digest hour owns that day's list; if that hour falls after the last price check, the next check sends it. That hour is set in **Settings → Notifications** ("Daily deals summary at"), evaluated in the server's timezone (the same reference quiet hours use); it defaults to `12` (≈ 8 AM US Eastern on the default UTC container) and can also be seeded with the `ATL_DIGEST_HOUR` env var. The stored `last_atl_digest_date` is that occurrence (today when the run is on or after the hour, otherwise yesterday), so a later run does not repeat it.

This is deliberate: with a 12h check and a 24h throttle, games at their low used to ping in *alternating* runs, so two consecutive digests were near-disjoint half-lists and the count swung wildly. Decoupling the digest gives one complete, stable list per day. Because the daily window is what limits digest frequency, the per-game throttle is **not** applied to digest entries — every game at its low appears in each day's digest, even if it was individually alerted earlier. Each channel's delivery is still checked on its own: a failed channel is logged, and the day counts as sent when either channel delivered.

The daily digest embed is gray (`0x6b7280`) to distinguish it visually from the green (`0x22c55e`) new-low alerts.

### Burst condensing

The once-daily digest above is a reminder. Immediate **new lows** normally fire individually and bypass the throttle — correct on a normal day, but during a major sale (e.g. Steam's seasonal sale) a single price-check run can produce dozens of new lows at once, flooding the in-app bell (which shows the most recent 20) and the deal channel.

To handle this, a single run that produces **`atl_burst_threshold` or more** new lows (default `8`, tunable via the `atl_burst_threshold` setting) collapses them into one summary instead — a "New lows (N games)" message delivered on **both** channels (in-app + Discord), each line carrying "New low · was $X.XX". The rationale is that a burst of new lows in one run is a *correlated event* (the sale), not N independent ones. The burst embed is green (`0x22c55e`) to match the new-low accent, distinct from the gray daily digest. It stays separate from the daily digest.

Free games and explicit **threshold hits are never condensed** — they're rare and high-signal (a giveaway, or a price *you* set), so they always ping individually even mid-burst. Each condensed alert still records its own `lastNotifiedAt`, so per-game throttle/dedup is unaffected; the next run won't re-fire. The exception is a game whose IsThereAnyDeal ID is replaced while the message is being sent: nothing is recorded for it, so a low of the new entry can still alert. Below the threshold, new ATLs ping individually as before.

The burst summary is routed under the **individual** deal category, not the digest category, even though it renders as a single condensed message. These are genuine new lows — only the *presentation* is batched — so they follow the same per-channel toggle as individual deal alerts. Disabling the (lower-signal) once-daily digest never silences a sale's new lows.

## Auto-ATL alerts

In addition to the manual watchlist, Hoard can automatically alert on any wishlisted game that reaches its all-time low and has a deal score of 55 or above. This is controlled by the `auto_atl_deal_alerts` setting (Settings → Notifications), which defaults to enabled. The same individual-vs-digest split applies: new lows (kind `new`) and free games get individual alerts; repeats and games whose history cannot be judged go into the daily digest.

Switching older games to the Automatic basis (Settings → Scoring) can lift a score to 55 while the price stays the same. That is not announced as a new low; a strictly lower price later still is. The daily digest follows the current score, so a switched game can appear there while it is at its low.

## When alerts run

The alert checker runs automatically after every price sync. `syncPrices` in `src/lib/sync/prices.ts` calls `checkPriceAlerts` via dynamic import once the price snapshot phase completes. If the alert check throws, the error is logged but the price sync itself is not marked failed.

The default price sync schedule is every 12 hours (`CRON_PRICE_CHECK`, default `0 */12 * * *`), so alerts fire at most twice a day under normal circumstances. The throttle setting adds a further per-game limit on top of that.

See [Architecture](/architecture/) for the full scheduler chain.

## Stale prices

A game's latest price is only treated as current while it is fresh. Its age is measured from when the price check last saw it (`observed_at`), or, for a row with no observation time (history backfill and older rows), from the end of its snapshot day in UTC. A latest price older than **36 hours** (`STALE_PRICE_HOURS` in `src/lib/db/price-age.ts`) is stale: the game is left out of explicit alerts, auto alerts and every digest until a fresh price arrives, so an ended sale cannot keep appearing in the daily list. A price whose age cannot be worked out is treated the same way.

On the Wishlist and purchase page, an old offer shows its snapshot date or **Price date unknown**. A hollow dot marks the old price. Other cards and the watchlist still show its age. The freshness limit isn't configurable.

**Price alert** on the game page is a dollar threshold, not the hourly play goal. A bell on the price line marks the saved amount only when the watch and threshold alert are active and the amount fits the scale. Editing the input doesn't move it until you save. A saved amount doesn't guarantee delivery. Automatic deal alerts have a separate switch.

## Throttle and deduplication

`ALERT_THROTTLE_HOURS` (default: `24`) sets the minimum gap between **individual** notifications for the same game. Before queuing an individual alert, the checker reads `lastNotifiedAt` from the alert record and computes how many hours have passed. If fewer than `alertThrottleHours` hours have elapsed, the alert is skipped and counted as throttled. A new low bypasses the throttle (it's fresh news). The throttle does **not** gate digest entries — those are limited by the once-daily digest window (the configurable digest hour) instead, so the daily list stays complete.

The throttle applies independently to explicit watchlist alerts and auto-ATL alerts — each has its own `lastNotifiedAt` tracking column.

To change the default, set `ALERT_THROTTLE_HOURS` in your env file or update it through Settings → Notifications. The Settings value takes priority over the env var.

## What the embed contains

Individual price alert embeds include:

- Title linking to the store page: "New low" for a new low, "FREE GAME" for a free game, "Deal Alert" otherwise
- The price-recurrence line as the description, when there is one ("New low · was $X.XX", "Back at its low · Nth time near this price, last in Mon YYYY", "Lowest seen · tracking since Mon YYYY", "First recorded price")
- Price field: original price struck through, current price, discount percentage
- Historical low
- Store name
- $/hour (if HLTB duration data is available for the game)
- Review description (e.g., "Very Positive") if present
- Deal score (rated Excellent / Great / Good / Okay) if available

The daily digest lists each game as a hyperlinked line with price, store and its line, under a bold heading for each group (New lows, Back at their low, History too short to judge).

## Setting up the watchlist

The `/watchlist` page lists all games you've flagged for price alerts, with active count and a count of alerts triggered in the past week.

To add a game to the watchlist, go to its detail page and enable the watchlist toggle. From there you can set:

- A **target price** — alert when the price drops to or below this value
- **Notify on all-time low** — alert when the game is at its low: immediately for a new low, otherwise in the daily digest (see above)

The `/watchlist` page lets you review and edit all of your alert configurations in one place. To remove a game, disable both notification options or delete the alert from the watchlist table.

## Testing the webhook

Settings → Notifications has a "Send test notification" button. It calls `POST /api/alerts/test`, which sends a test embed to `DISCORD_WEBHOOK_URL`. If the webhook URL is not configured, the endpoint returns a validation error instead of attempting the send. The test does not use the ops webhook.

## Ops alerts

Operational alerts go to `DISCORD_OPS_WEBHOOK_URL` (falling back to `DISCORD_WEBHOOK_URL` if unset). They are sent by the scheduler when a cron task throws an unhandled error — the embed includes the task name, schedule, error message, and recent run history for context.

A completed run in which too few items succeeded sends a "Low Success Rate" alert, at most once in six days for each source. For IsThereAnyDeal (the price check and the nightly price history job) one failed lookup is not enough: a run with fewer than 3 attempts sends it only if IsThereAnyDeal answered neither in that run nor in the run before it. Runs with nothing to fetch are passed over in that look back, which covers the last 50 runs. When two games share one IsThereAnyDeal entry, a failed price check request for it can look answered, so this alert can be delayed. If two such games are all the price check has, the price check sends no such alert during an outage.

The price check does not count a reply that IsThereAnyDeal does not know a game. So this alert can come although such a reply arrived in between, and it stays silent when every reply is of that kind, because the run then looks empty.

A weekly health summary also goes to the ops channel every Monday at 9 am (hardcoded, no env var override). Backup failures send to the ops channel as well; successful backups do not generate a notification.
