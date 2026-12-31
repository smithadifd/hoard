---
title: Offline test mode
description: Run a writable, synthetic Hoard instance without credentials or outside calls.
---

Test mode is separate from the read-only demo. It runs from a source checkout with dependencies already installed, builds offline, and listens only on loopback (default `http://127.0.0.1:3100`).

## Start a fresh run

Choose a new absolute database filename outside the checkout's `data` folder. Its parent must be absent or empty; no component may be a symlink. Use a different directory for every run.

```bash
HOARD_TEST_MODE=true HOARD_TEST_DB=/absolute/path/to/new-run/fixture.db npm run test-mode
```

Set `HOARD_TEST_PORT` to choose another port, for example `HOARD_TEST_PORT=4321`. Only decimal digits representing a whole number from 1024 to 65535 are accepted; empty, fractional, padded-with-whitespace and out-of-range values refuse before creating a database. When absent, the port is 3100. The server, launcher context and auth/app origins all use the chosen port.

The checkout must have no `data/hoard.db` and no root `.env*` files except `.env.example`. `DATABASE_URL` must be absent, even if empty. Do not move or delete a real database or configuration to make a checkout eligible: use a separate source checkout instead.

The launcher prints the fixture email and a newly generated password. The auth secret also changes every run; neither credential can be supplied from outside. `HOARD_TEST_RUN` optionally supplies the run label; otherwise the launcher generates one. The **TEST MODE** banner and `/api/version` identify the built commit and run on both the sign-in page and app pages.

## What is available

- 60 invented games: 36 owned, 18 wishlisted, and 6 watchlisted; no exported library data.
- A populated dashboard, two library pages, varied backlog states and ratings, recorded purchase prices, recent activity, price alerts, and eight price-history points per game with stored deal scores.
- Game 1, **Lantern Circuit**, has descriptions, multiple genres, review data, story times, price history, and purchase data.
- Real fixture sign-in and ordinary mutations, including game and settings edits.

There are no scheduled jobs, startup cleanup, startup backfill, or startup notices. Sync and onboarding drains refuse to run. What a page fetches for itself, such as a game's price history, and a manual backup both work; the backup is written beside the run's database. Steam, IsThereAnyDeal, Discord, and the onboarding Steam probe receive invented fetch responses; every other non-loopback fetch fails before connecting. Stored credentials cannot override synthetic settings. Fonts are local system fonts, remote images become titled gradients, external destinations are inert labels, DNS prefetch is disabled, and no service worker registers.

## Lifecycle and limits

Stop the launcher with Ctrl-C. It stops its child server; it never overwrites or deletes a database. The generated database and private `launcher.json` remain in the directory you chose for inspection. A failed or interrupted run also leaves that directory in place; rerun with a new empty directory, not the old path.

The test build lives in ignored `.next-test-mode`, separate from normal `.next` output. Build and serving modes must match. Direct app entry without a launcher context, container startup, deployment scripts, and image maintenance refuse test mode. Test mode cannot be combined with either demo flag. Only exact `true` enables it; unset, empty, and `false` preserve normal behavior; other values refuse.

For fixtures without starting a server, use the same inputs with `npm run db:seed`. The same admission and freshness rules apply. No dependencies are downloaded by either command.

## Verification

```bash
npm test -- src/testMode.test.ts src/testModeStartup.test.ts src/testModeServices.test.ts src/testModeFixtures.test.ts src/testModeAssets.test.tsx src/testModeRecorder.test.ts src/testModeLinks.test.tsx
node --test scripts/tests/test-mode.test.mjs
```

The process test launches a fresh instance with an independent connection recorder, signs in through the real auth handler, writes and reads a purchase price, checks the populated pages and identity, and requires zero outside connection attempts, jobs, or notices. It terminates only its own process group and removes only its own temporary run directory.
