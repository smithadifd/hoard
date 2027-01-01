---
title: Scoring engine
description: How Hoard computes deal scores from price, reviews, value per hour, and interest.
---

Every game gets a 0–100 deal score derived from four sub-scores combined via weighted average. Higher is better.

## The four sub-scores

### Price score

Measures how close the current price is to the all-time low (ATL).

```
position = (regularPrice - currentPrice) / (regularPrice - historicalLow)
priceScore = round(position * 100)
```

Edge cases:

- `currentPrice <= 0` → 100 (free games are as cheap as it gets)
- `regularPrice <= 0` → 50 (no baseline data, neutral)
- `currentPrice <= historicalLow` → 100 (at or below ATL)
- `regularPrice == historicalLow` (no range) → 50

So a game at its regular price scores 0, a game at ATL scores 100, and anything in between is linear.

### Review score

Steam review percentage maps directly to 0–100 with no transformation:

```
reviewScore = reviewPercent   // e.g., 92% positive → score 92
```

If review data is unavailable, the score is 50 (neutral). No curve, no logarithm — it's a direct pass-through.

### Value score

This is the most interesting sub-score. It computes dollars per hour (`currentPrice / hltbMainHours`) and compares that against a tier-specific threshold. The tier is determined by the game's review percentage.

**Review tiers and default thresholds:**

| Review tier | Review % range | Default max $/hr |
|---|---|---|
| Overwhelmingly Positive | 95%+ | $4.00 |
| Very Positive | 80–94% | $3.00 |
| Positive | 70–79% | $2.00 |
| Mixed | 40–69% | $1.00 |
| Negative | below 40% | $0.50 |

Once `dollarsPerHour` and `maxAcceptable` are known, the score is stepped (not linear):

| Condition | Score |
|---|---|
| `$/hr ≤ maxAcceptable × 0.5` | 100 |
| `$/hr ≤ maxAcceptable` | 75 |
| `$/hr ≤ maxAcceptable × 1.5` | 50 |
| `$/hr ≤ maxAcceptable × 2.0` | 25 |
| `$/hr > maxAcceptable × 2.0` | 10 |

Edge cases: if the hours are unknown or zero, the score is 50 (neutral). Free games (`price <= 0`) score 100 when hours are known.

### Purchase basis

The hours behind every buy-side $/hour — the live deal score, the stored score the wishlist sorts by, the $/hr on cards and the detail page, alert payloads and Deal Outcomes' predicted $/hr — come from one function, `resolvePurchaseBasis` (`src/lib/scoring/engine.ts`). Each game's membership stores a preference in `user_games.playtime_source`:

| Preference | Order |
|---|---|
| **Automatic** (`auto`), released or unknown release | a usable reviewers' median → story hours (cached or entered) → unknown |
| **Automatic**, not yet released | story hours → unknown (a pre-launch median is noise) |
| **Story** (`hltb`) | story hours, even 0 → for a released game, the reviewers' median → unknown |
| **Reviews** (`steam_reviews`) | the reviewers' median → story hours → unknown |

A median is usable when it is positive and drawn from at least 20 reviews; story hours are usable when positive. Under Automatic, anything else is not an estimate: the hours stay unknown and the value score is neutral.

New games start on Automatic. Existing games keep their preference. Before buying, choose **Automatic**, **Main story** or **Steam reviewers’ median** under **Hours**. **Selected** marks the preference; **In use** marks the estimate that supplies the score. They can differ when a source is missing. Owned games keep the **$/hour basis** control. A deliberate choice records its time (`playtime_source_chosen_at`); simply opening a game or syncing does not change it. A lookup starts on Automatic.

**Sources and math** gives the basis, including the review sample or whether the story time was cached or entered by you. It distinguishes an automatic default from an explicit selection.

#### Moving older games to Automatic

**Settings → Scoring → Preview Automatic** lists the games that still use the old default and shows what Automatic would change for each: source, hours, estimated price per hour, score and wishlist position. Opening it, selecting and cancelling change nothing. Only the games you select and confirm are switched, up to 500 at a time.

- **Which games are listed.** Games on Story with no recorded choice that are owned, on your wishlist or watched, and not ignored. Hoard did not record choices at first, so an old default and an old deliberate story choice look the same here. Leave out any game where story hours were your choice. A game whose basis you have picked since is never listed.
- **If something changed since you looked.** Each confirm is checked against live data. If the hours, sources, scores or price shown for any selected game differ, nothing in that request is switched and the list reloads for you to review again.
- **What follows a switch.** The stored score is refreshed at once and the game is labelled "Automatic, your choice". Story hours, older price history and Value Received stay as they were. Deal Outcomes' predicted $/hr follows the new basis.
- **A game with no usable median** can be switched too. It keeps using story hours, if it has any, until a median arrives. A median from too few reviews is not used, so a game relying on one loses its estimate; the preview says so.
- **Going back.** Pick **Main story** under **Hours** (or **Story** under **$/hour basis** for owned games). On a released game with no story hours it falls back to the reviewers' median. There is no bulk undo.

Reviewer time never stands in for story progress. Up Next's "finish soon" bucket, its remaining-hours reason, the shelf's short-game count and the length filters read story hours only.

Unknown or zero hours leave the value score at 50. That gap is not filled with a guess. Separately, a priced game you have not bought shows how long you would need to play for the **current offer** to meet your configured $/hr target for its review tier:

```
hours = currentPrice / maxDollarsPerHour(review tier)
```

At $24 with a $3/h target, the goal is 8 hours. Unknown reviews use the Positive tier. The clock on the Wishlist and ticks under **Hours** show this goal, not an estimate or a score input. Each cost per hour divides the offer by that row's estimate. A missing price, free offer or unusable target gives no play goal.

This is not [value received](/features/value-received/). Value received's break-even divides the price you paid on a game you own. This divides the current offer on a game you have not bought.

### Interest score

Maps the 1–5 personal interest rating to 0–100 linearly:

```
interestScore = round(((interest - 1) / 4) * 100)
```

| Interest | Score |
|---|---|
| 1 | 0 |
| 2 | 25 |
| 3 | 50 |
| 4 | 75 |
| 5 | 100 |

## Weighted combination

The overall score is a weighted sum of the four sub-scores, clamped to 0–100:

```
dealScore = round(
  priceScore    × priceWeight   +
  reviewScore   × reviewWeight  +
  valueScore    × valueWeight   +
  interestScore × interestWeight
)
```

**Default weights** (from `DEFAULT_WEIGHTS` in `src/lib/scoring/types.ts`):

| Weight | Default |
|---|---|
| `priceWeight` | 0.30 |
| `reviewWeight` | 0.25 |
| `valueWeight` | 0.25 |
| `interestWeight` | 0.20 |

The weights don't need to sum to 1.0 by constraint, but the defaults do. If you adjust them in Settings, the raw `round()` result is still clamped to `[0, 100]` in `calculateDealScore`.

## Rating labels

The numeric score maps to five rating labels:

| Score range | Rating |
|---|---|
| 85–100 | `excellent` |
| 70–84 | `great` |
| 55–69 | `good` |
| 40–54 | `okay` |
| 0–39 | `poor` |

The breakdown shows this rating. For games you don't own, the Wishlist shows the numeric score only on deal-score sort. Sorting still uses the stored score, so a freshly calculated figure can differ from the order.

A short human-readable summary string is also generated from the raw scores — for example, "Back at its low, stellar reviews, great value ($1.23/hr)". It's built from the same threshold comparisons, so it stays consistent with the badge. At the historical low, the price phrase is the short form of the game's price-recurrence line (below): "New low", "Back at its low", "First recorded price", "Regular price reduced" or "Lowest seen". When a game has no classification, or its kind is `none`, the summary says nothing about a low.

## Customizing weights and thresholds

Weights (`priceWeight`, `reviewWeight`, `valueWeight`, `interestWeight`) and the per-tier $/hr thresholds are configurable through the Settings page. Changes persist in the `settings` table in SQLite as JSON-encoded values. The scoring engine reads these at runtime — no restart needed. For full details on the Settings fields and environment variable equivalents, see [Configuration](/self-hosting/configuration/).

## Backward-looking: value received

The deal score is forward-looking — it grades a *price you could pay*. Its mirror, the **value received** score, grades a game you already own: realized $/hour (what you paid ÷ hours played) against the same per-review-tier thresholds, or, when no price is recorded, playtime against the HowLongToBeat main story. It reuses `getMaxDollarsPerHour` and the same 0.5×/1×/2× bands as the value sub-score, so the two stay consistent — a good-value buy reads as "realized" once you've played it through. The logic lives in `src/lib/scoring/valueReceived.ts`; see [Value received](/features/value-received/).

### Rating-led verdict

Once you record a **post-play enjoyment rating** (`user_games.enjoyment_rating`, 1–5), that rating *leads* the verdict and the efficiency lens ($/hr, completion) is demoted to supporting context. The reasoning: for a game you've actually played, your own rating is the most honest measure of value received — review % is a crowd proxy and $/hour is an efficiency proxy that's structurally unfair to short games (a two-hour game you loved can never "break even" on $/hour no matter the threshold).

`formatVerdict(rating, moneyTier)` produces a warm, first-person headline — *Glad I played it* (4–5), *On the fence* (3), *Not for me* (2), *Regret it* (1) — plus an efficiency **qualifier** that appears only when it would otherwise be misread: *loved + overpaid* → "paid a premium", *disliked + a steal* → "at least it was cheap", and the neutral (3★) row always shows the efficiency. Clean cells (rating and efficiency agree) carry no qualifier. A rating also rescues the no-baseline (`lens: 'none'`) case — a played game with no price and no duration still gets an honest verdict.

The verdict is purely additive: the existing `tier`/`lens`/`summary` fields are unchanged, so an unrated game scores exactly as before (`verdict: null`). A separate **bet → payoff** signal (`computeBetPayoff`) compares pre-purchase `personalInterest` against the post-play rating — but only when both were explicitly set — to surface whether the bet paid off ("exceeded / met / fell short"). The opt-in *Worth it?* triage view (`/triage?view=value`) lists owned, played, unrated games for backfill; settled (rated) games drop out of it.

## New low or repeat: price recurrence

The deal score says how good a price is. A separate rule says whether that price is **new**: a game's current price is classified against its own USD price history, so every surface makes the same claim about it. The rule is pure and lives in `src/lib/scoring/priceRecurrence.ts`; `getPriceRecurrence(gameIds, asOf)` in `src/lib/db/queries.ts` reads its inputs for many games in one query and takes the current price from the shared latest-price row, the one cards show. Game list pages and the game detail response carry the result as `priceRecurrence`.

**The day series.** Prices are compared in whole cents, one best price per day:

- A history-backfill row is a store's price change, so it carries forward until that store's next row.
- A live row (a price check: `observed_at` set, or created on its own snapshot day) counts on its own day only, and ends every other store's carried price from that day on, including backfill prices recorded on the live day itself.
- A temporary free row (price 0 with a regular price above 0, a giveaway) never enters the record.

**The current episode** is the trailing run of days within 2 percent of the current price on both sides. Two runs are one episode when fewer than 14 higher-price days separate them. A lower day breaks the episode and stays in the comparison history. The current episode is left out of the history it is compared with.

**The verdict**, checked in this order:

| Kind | When |
|------|------|
| `unknown` | The history cannot be trusted: its reach falls short of launch, it has fewer snapshots than the `min_snapshots_for_atl_alert` floor (default 3), or, without a full backfill, it has a gap of more than 14 days with no row. |
| `none` | The current price is free, not on sale with the regular price unchanged, or would be `new` but an earlier day in the episode was cheaper. |
| `regular-reduced` | Not on sale, and the regular price is below the store's earlier regular price. |
| `first-recorded` | No day before the current episode. Never `new`: there is nothing to beat. |
| `new` | The current price is strictly below `previousLow`, the lowest day before the current episode, and no earlier day in the episode was cheaper. |
| `repeat` | Otherwise. `priorEpisodes` counts the earlier episodes (this is time `priorEpisodes + 1`) and `lastSeen` is the last day of the latest one. |

A backfill stamp alone does not waive continuity: it also records give-ups and empty pulls. The waiver requires a stamp, zero consecutive misses, and usable USD backfill rows that reach a known launch under the history-reach rule. Otherwise the gap check still applies.

Every result also carries `trackingSince`, the earliest usable price day. Any doubt about the history gives `unknown` or `first-recorded`, never `new`.

The Deals page's *New ATLs* view uses the same test (`newLowSql`), with the same usable rows, so the view and the `new` verdict agree: there is a usable price from an earlier day, and none of the earlier ones is at or under this one. Prices fetched with an IsThereAnyDeal link that was replaced since do not count, in the view or in the verdict.

### Where the verdict shows

Every surface that claims a low reads this one classification and words it the same way (`src/lib/scoring/recurrenceText.ts`):

| Kind | Line |
|------|------|
| `new` | New low · was $X.XX (the previous lowest price) |
| `repeat` | Back at its low · Nth time near this price, last in Mon YYYY (N is `priorEpisodes + 1`) |
| `first-recorded` | First recorded price |
| `regular-reduced` | Regular price reduced |
| `unknown` | Lowest seen · tracking since Mon YYYY |
| `none` | No line |

`unknown` and `first-recorded` never read "New low". The `repeat` and `unknown` wordings assert that the price is at its low, so they show only where the game's snapshot is flagged at its historical low; the other kinds describe the current price on their own and always show.

- **Wishlist** cards for unowned games put the short event on the cover edge. When history supports it, a price above the low can show the gap instead. Other cards keep the line under the price.
- **Price History** on the purchase page gives the full event above the chart. The reference is the latest offer's recorded low, not necessarily the cheapest price drawn that day. When that low conflicts with the event, the price tag stands alone.
- **The deal summary** (above) uses the short form.
- **Alerts**: the immediate new-low alert fires only for `new` and carries "New low · was $X.XX". The once-daily digest is headed "Today's low prices (N games)" and lists new lows first, then repeats, then games whose history is too short to judge. See [Discord alerts](/features/alerts/).

## Implementation note

The value score branching is a flat conditional chain, not a recursive tree. The Mermaid flowchart described in the plan would be misleading — there's no looping or backtracking. The path is: check if hours are known → compute $/hr → look up the review-tier threshold → compare against the five stepped bands → return the score.

Deal scores live in `src/lib/scoring/engine.ts`. The pre-purchase hours condition lives in `src/lib/scoring/valueTargetHours.ts` and is not an input to that score. The types and defaults are in `src/lib/scoring/types.ts`.
