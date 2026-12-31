# AGENTS.md — Hoard

Canonical, tool-agnostic orientation for any AI coding agent or human contributor working in this
repo (Claude Code, Codex, Cursor, Aider, Zed, Gemini CLI, …). This file is self-contained: you can
run, build, test, and navigate Hoard from what's here without following any link. Links point to
`docs/` for depth, never for a baseline.

> Claude Code users: `CLAUDE.md` imports this file and adds a Claude-only section. Don't duplicate
> content here into `CLAUDE.md`.

---

## What Hoard is

A self-hosted web app for tracking game deals, managing a Steam library/backlog, and making
informed purchasing decisions from price history, review scores, and play-time estimates. Single
user, runs in Docker on a home server behind a Caddy reverse proxy. Status: all phases
shipped; active work is incremental.

## Product identity

Architecture has its "why" in [`docs/.../design-decisions.md`](docs/src/content/docs/design-decisions.md).
This section is the *product* "why" — what Hoard is for, so a new feature can be judged against intent
rather than vibe. These are observed tenets (reverse-engineered from decisions actually made), not
aspirations. Each carries a **revisit signal**: the condition under which it should be reopened. Argue
with them — a tenet that can't be challenged is dogma, not a principle.

**The thesis.** Hoard helps you *collect games at a good price and extract/surface the value of the
games you own* — quantifying a product (price-to-ATL, review %, $/hour, interest) to **inform the
user's decision**. Every legitimate feature is a new way to surface honest value that informs a
decision: buy, skip, wait, or play.

**The test for any new feature:** *Does it surface honest value that informs a decision?* If yes, the
genre is irrelevant — a card, notification, recap, or even gamification can all pass. (That list is
illustrative, not a menu to go build: the test decides, not the format.) If it manufactures engagement
that doesn't inform a decision, or shows value that isn't true, it's out. The thesis says what to
build; the non-goals say what to refuse even when tempting. Both halves are load-bearing.

**Non-goals (and why).** Listed in priority order — when two collide on a real feature, the earlier
one wins. The shape: 1–3 are *don't manipulate the user* (moral core), 4–5 are *who it serves*
(accessibility), 6 is *how to decide* (a tactical tie-breaker that yields to all the rest).

1. **Honesty over compulsion.** Surface only true data; no fabricated dopamine. A metric we can't back
   with real data (e.g. "money you saved" without purchase price) doesn't ship dressed as fact. Be a
   mirror, not a slot machine. *Revisit if the backing data genuinely becomes available.*
2. **Anti-transactional.** The app disciplines buying decisions; it never nudges *more* buying. Never
   reward acquisition for its own sake. *Revisit signal: none expected — this is core.*
3. **No engagement machinery.** No XP, streaks, leaderboards, or daily-login carrots. These exist to
   juice retention in products with a growth metric; Hoard has no such metric for them to grab — even
   with a few people on one install (roommates, a Steam Family Share household), there's no audience to
   out-rank and no DAU to lift. *Revisit if Hoard grows a genuine growth metric or social/competitive
   dynamics.*
4. **Generic by default.** Build for any user's library, not the maintainer's specific one — and for
   any reasonable household using one install (roommates, a family on a shared account), not a single
   assumed user. *Revisit signal: none expected — this keeps the app honest.*
5. **Free, low-friction core.** Hoard's core value runs on services that cost nothing — Steam, ITAD,
   and HowLongToBeat are all free — so a working install never requires a paid subscription. Features
   that add cost (e.g. a paid AI service) or friction (e.g. hand-entering each game's purchase price)
   are welcome, but only as opt-in depth that never gates or degrades the base experience for those who
   skip them. *Revisit if a core dependency (Steam, ITAD, or HLTB) moves its required API behind a
   mandatory paid tier — a fundamental shift that would force the question, not a casual one.*
6. **Restraint over configurability.** Default-sensible beats toggle-everything; every option is
   surface area and a decision pushed onto the user. Don't duplicate a surface that already exists
   (e.g. a homepage card that mirrors the bell or the activity feed). *Revisit per-feature when a
   default genuinely can't serve two real, conflicting needs.*

Note the symmetry with the test: gamification is a *non-goal as engagement machinery*, but **not**
banned if a feature passes the test honestly (a truthful "12 of 40 backlog hours played" informs a
decision and is fair game). The line is honesty + informs-a-decision, never the genre label.

## Tech stack

| Layer | Technology |
|-------|------------|
| Framework | Next.js 16 (App Router) + React 19, TypeScript (strict) |
| Runtime | Node 22 LTS (`.nvmrc`), npm |
| Database | SQLite via Drizzle ORM + better-sqlite3 |
| Styling | Tailwind CSS + shadcn/ui (Radix primitives, Lucide icons) |
| Tests | Vitest |
| Lint | ESLint 9 flat config (`eslint.config.mjs`) |
| Price data | IsThereAnyDeal API v2 |
| Durations | Steam reviewer hours; cached or hand-entered story times (HowLongToBeat fetching retired) |
| Library data | Steam Web API |
| Notifications | In-app + Discord webhooks (unified dispatcher) |
| Scheduling | node-cron, in-process |
| Deploy | Docker Compose over SSH (`scripts/deploy.sh`; target set in gitignored `.deploy.env`) + Caddy |

## Commands

All commands run from the repo root. Use `npm`, not yarn/pnpm/bun.

```bash
npm install              # install dependencies (Node 22)
npm run dev              # dev server (http://localhost:3000)
npm run build            # production build
npm start                # serve a production build

npm run lint             # eslint . --max-warnings 0  (zero-warning gate, matches CI)
npm test                 # vitest run (one-shot)
npm run test:watch       # vitest watch mode
npm run test:coverage    # vitest with coverage

npm run db:push          # apply schema to the SQLite file (dev)
npm run db:generate      # generate a migration into drizzle/
npm run db:migrate       # apply migrations (prod-style)
npm run db:studio        # Drizzle Studio DB browser
npm run db:seed          # seed dev data (scripts/seed.ts)
```

There is no `tsc`-only script; `npm run build` is the type-check gate. CI runs lint, test, and build
(see `.github/workflows/ci.yml`); a separate check validates the pull request title.

## Repo map

```
src/
├── app/                      # Next.js App Router
│   ├── layout.tsx            # root layout + sidebar
│   ├── page.tsx              # dashboard
│   ├── library/  wishlist/  backlog/  games/[id]/  settings/   # pages
│   └── api/                  # route handlers, one dir per domain:
│       alerts auth backup games health notifications
│       onboarding search settings setup steam sync version
├── components/
│   ├── ui/                   # shadcn/ui base components
│   ├── layout/ games/ prices/ filters/   # feature components
├── hooks/                    # client hooks (useInfiniteScroll, useScrollRestoration, …)
├── lib/
│   ├── config.ts             # env config + validateConfig()
│   ├── db/                   # schema.ts (all tables) + index.ts (singleton, WAL, FK pragma)
│   ├── steam/ itad/          # external API clients (getXxxClient() singletons)
│   ├── discord/ notifications/   # outbound notification dispatch
│   ├── sync/                 # sync orchestration (writes external data → DB)
│   ├── scoring/              # value-scoring engine
│   ├── backlog/              # backlog query logic, presets, moods
│   ├── onboarding/           # wizard + drain orchestrator
│   ├── scheduler/            # cron task registry
│   └── utils/                # shared helpers
├── instrumentation.ts        # registers + starts the scheduler on server boot (Node runtime)
├── proxy.ts                  # auth + rate-limit + CSP nonce + demo-mode blocking (replaces middleware.ts)
└── types/index.ts            # shared types (EnrichedGame, GameFilters, ApiResponse<T>, …)
```

Path alias: `@/` → `src/`.

## Architecture in brief

**Cache-first.** All external data syncs into SQLite; the UI and API read exclusively from the DB
and never call Steam/ITAD at request time. This keeps pages fast and resilient to upstream
outages.

```
Steam / ITAD → sync (src/lib/sync) → SQLite ← UI + API reads → Discord (outbound only)
```

**Service layer.** Each external API has a client in `src/lib/{source}/` exposing a
`getXxxClient()` singleton with isolated error handling — one failing source never breaks another.
Rate limiting lives in the sync modules, not the clients.

**Scheduler.** `src/instrumentation.ts` registers cron tasks (price check, library sync, backup,
etc.) once on server boot. Tasks are skipped entirely in demo mode.

**Scoring.** `src/lib/scoring/` rates deals on configurable weights: price (closeness to all-time
low), review %, value ($/hour vs per-review-tier thresholds), and personal interest. Weights are
editable in Settings.

## Database

SQLite via Drizzle ORM. Schema is the single source of truth in `src/lib/db/schema.ts`; connection
singleton (WAL mode, foreign keys on) in `src/lib/db/index.ts`. Key tables: `games`, `tags`,
`game_tags`, `user_games`, `price_snapshots`, `price_alerts`, `settings`, `sync_log`.

Schema-change flow: edit `schema.ts` → `npm run db:generate` → review SQL in `drizzle/` →
`npm run db:push` (dev). SQLite notes: no `ALTER COLUMN`; timestamps stored as ISO TEXT
(`datetime('now')` default); booleans as INTEGER (`{ mode: 'boolean' }`); `settings` values are
JSON strings.

## Conventions

- **TypeScript strict, no `any`.** Annotate params and returns. Use types from `src/types/` or
  co-located `types.ts`. `import type` for type-only imports — and note it can't carry value exports
  (e.g. `DEFAULT_WEIGHTS`), so import those separately.
- **React:** Server Components by default; add `'use client'` only for interactivity. Stable `key`
  props; Next.js `<Image>` for images.
- **`'use client'` exports:** `local/use-client-exports` requires named exports from a `'use client'` module to be PascalCase components, `useXxx` hooks, or types — helpers belong in a module without the directive.
- **Styling:** Tailwind only, no inline styles. There is **no `cn()` helper** — concatenate classes
  with template literals (the established pattern). Use the theme tokens (`steam-*`, `deal-*`).
- **API routes:** App Router handlers, wrapped in try/catch, validate bodies with Zod `.safeParse()`,
  return the consistent `ApiResponse<T>` shape (`{ data, error?, meta? }`), guard non-public routes
  with `requireUserId` / `requireUserIdFromRequest`.
- **Naming:** Components `PascalCase.tsx`; utilities/clients `camelCase.ts`; types co-located in
  `types.ts`.
- **Next.js 16:** route/page `params` are a `Promise` — `await params` before use.
- **Commits:** Conventional Commits (`feat:`, `fix:`, `docs:`, `refactor:`, `chore:`). Feature
  branches off `main` (the repo has branch protection — no direct pushes to `main`). The pull request
  title must be one too; see [Releases](#releases).

## Testing

Vitest. Tests are co-located as `*.test.ts` / `*.test.tsx` next to the code, forming a broad
automated test suite. Match the nearest existing test's structure. Cover business logic (scoring,
sync, queries) and route input/output. `npm test` must be green before a PR; `npm run lint` and
`npm run build` must also pass.

## Releases

Release class: versioned

Pull requests are squash-merged, and the squash-merge title is a Conventional Commit, because
release-please derives the version and `CHANGELOG.md` from those titles. The
`.github/workflows/pr-title.yml` check reports on every pull request whether its title is one; it
blocks merges only once the owner makes it a required check on `main`.

Releases are cut by release-please (`.github/workflows/release-please.yml`,
`release-please-config.json`, `.release-please-manifest.json`). It keeps a release pull request open
on `main`; merging that pull request is the owner's decision and is what tags `vX.Y.Z`. Agents never
merge it.

Deploys stay from `main` by `scripts/deploy.sh`, unchanged: a release or tag deploys nothing.

## Critical gotchas — read before changing these areas

- **Demo mode blocking.** When you add a **mutation endpoint**, also add its method + path prefix to
  `DEMO_BLOCKED` in `src/proxy.ts` — otherwise it leaks into the public demo. The proxy returns 403
  for matching requests when `DEMO_MODE=true`. This is enforced: `src/proxy.test.ts` reflects over
  every `POST/PUT/PATCH/DELETE` route export under `src/app/api` and fails if one isn't demo-blocked
  (the Better Auth catch-all is special-cased — only `sign-up` is blocked; `sign-in`/`sign-out` stay
  open). The two outbound-triggering GETs (`/api/search`, `/api/games/[id]/itad-overview`) are
  rate-limited even though they're reads; all other GETs are unlimited.
- **Migrations run on container boot** via `scripts/start.mjs` (tracked in `__drizzle_migrations`).
  **Never pre-apply a schema change manually on prod** — `start.mjs` will then fail with "duplicate
  column" and crash-loop. Trust the container's migration runner.
- **Back up before destructive schema changes.** `./scripts/backup.sh` (WAL-safe atomic SQLite
  `.backup`). A nightly `CRON_BACKUP` task also runs at 4am.
- **Front page and library reads live in `src/lib/pageReads/`.** Add a new database read of either page
  to its list there, not to the page: the check that `scripts/deploy.sh` runs after a deploy
  (`scripts/page-check.mjs`) times exactly those lists on the real data, read-only.
  `src/lib/pageReads/pageReads.test.ts` follows the imports of both pages, and of the layouts and
  other files Next renders around them, through server modules. It fails when one reaches the database
  client, `queries.ts` or a SQLite driver another way. The exports it accepts from the two lists, and
  the exceptions such as the session lookup, are named there one by one. It does not see:
  - what an accepted export contains, such as a read added inside `readDashboard` but not to its list;
  - what lies behind a `'use client'` module, or behind a package that is not itself a SQLite driver;
  - a page calling the app's own API over HTTP;
  - code outside the page tree that no page imports, such as `src/proxy.ts` and `src/instrumentation.ts`;
  - a module loader reached by a string key, such as `process['getBuiltinModule']`;
  - pages, layouts and similar files in route groups other than `src/app/(app)/`, unless the group is inside a slot. The `(app)` group is followed.
- **`proxy.ts`, not `middleware.ts`.** Next 16 renamed it (same API, Node runtime). Auth, rate
  limiting, CSP nonce, and demo blocking all live there.
- **Clients are server-only.** Never import a `src/lib/{source}/client.ts` from a `'use client'`
  component.
- **Purchase basis.** Every buy-side hours figure ($/hr, deal score, stored `deal_score`, alert
  payloads) comes from `resolvePurchaseBasis` in `src/lib/scoring/engine.ts`; never read `hltbMain`
  or `steamPlaytimeMedian` directly for it. A new `user_games` insert sets
  `playtimeSource: NEW_MEMBERSHIP_PLAYTIME_PREFERENCE` in its VALUES and never in its conflict
  `set` (`src/lib/db/purchase-basis.test.ts` enforces this). Older `hltb` rows move to Automatic in
  bulk only through `switchToAutomaticBasis`, for games the user confirmed; never from a migration,
  sync or boot step. Story-progress meanings (finish soon, remaining hours, short-game counts) read
  `storyHours` only.

## Environment

Config is read in `src/lib/config.ts` (`validateConfig()` logs missing required vars). Copy
`.env.example` → `.env.local` (dev) or `.env.production` (prod); both are gitignored. Required:
`STEAM_API_KEY`, `STEAM_USER_ID`, `BETTER_AUTH_SECRET`. Recommended: `ITAD_API_KEY` (prices),
`DISCORD_WEBHOOK_URL` (alerts), `NEXT_PUBLIC_APP_URL` (must be set at **Docker build time** — it's
inlined by Next.js). `HOARD_SECRETS_KEY` (optional, recommended) enables field-level encryption of
the secret values in the `settings` table (Steam/ITAD keys + both Discord webhooks) — see
`src/lib/settings/secrets.ts`: new writes are `enc:v1:`-tagged AES-256-GCM, existing plaintext rows
stay readable, and an unset key degrades to plaintext with a logged warning (non-bricking). `DEMO_MODE`
/ `NEXT_PUBLIC_DEMO_MODE` gate the public demo. Full reference:
[`docs/.../self-hosting/configuration.md`](docs/src/content/docs/self-hosting/configuration.md).

## Deeper reference (`docs/`)

The docs site (Astro Starlight) is the reference altitude — exhaustive detail this file only
summarizes:

- [Architecture & data flow](docs/src/content/docs/architecture/index.md)
- [Scoring engine](docs/src/content/docs/architecture/scoring-engine.md)
- [Product philosophy](docs/src/content/docs/product-philosophy.md) · [Design decisions](docs/src/content/docs/design-decisions.md)
- [Data sources](docs/src/content/docs/data-sources.md)
- [Features: backlog](docs/src/content/docs/features/backlog.md) · [alerts](docs/src/content/docs/features/alerts.md) · [value received](docs/src/content/docs/features/value-received.md)
- [Self-hosting](docs/src/content/docs/self-hosting/index.md) · [configuration](docs/src/content/docs/self-hosting/configuration.md) · [backups](docs/src/content/docs/self-hosting/backups.md) · [upgrading](docs/src/content/docs/self-hosting/upgrading.md)
- [Demo mode](docs/src/content/docs/demo.md)
- [Changelog](docs/src/content/docs/changelog.md)
