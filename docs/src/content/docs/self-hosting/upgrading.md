---
title: Upgrading
description: Schema migrations, dependency upgrades, and redeploys for Hoard.
---

Hoard upgrades come in three flavors: app code (new features, bug fixes), schema changes (new tables or columns in `src/lib/db/schema.ts`), and dependency bumps. Container startup applies committed migrations before serving requests. Dependency bumps should go through CI before deployment.

## Before any upgrade

Take a backup first. The deploy script does this automatically (it hits `POST /api/backup` on the running container before rebuilding), but it can fail silently if the container is stopped. A manual backup takes ten seconds and means you have a safe restore point no matter what. See [Backups](/self-hosting/backups/) for the full backup and restore workflow.

## App-code upgrade (no schema change)

For a routine update — a new feature, a bug fix, anything that doesn't touch `schema.ts` — the canonical path is the deploy script:

```bash
./scripts/deploy.sh
```

First tell the script where to deploy. Create a `.deploy.env` file in the project root (it is gitignored), or set the same variables in the environment:

```bash
# Required: there is no default, and the script stops if either is missing
DEPLOY_REMOTE=your-server              # SSH host or alias
DEPLOY_REMOTE_PATH=/path/to/hoard      # project directory on that host
```

A value given in the environment wins over the one in `.deploy.env`, for these two and every other `DEPLOY_` setting; an empty value counts as not given.

`.deploy.env` can also set `DEPLOY_COMPOSE_FILE`, `DEPLOY_APP_PORT`, `DEPLOY_REPO_URL` and `DEPLOY_DOCKER_PATH`. The last one is a shell line run on the host first, so that `docker` and `docker-compose` are found; by default it adds `/usr/local/bin` to the `PATH`. **On a Synology** the default is enough when `docker` and `docker-compose` are in `/usr/local/bin`. It used to add `/usr/syno/bin` as well. The script itself runs nothing from there, so if you never set this variable, you only need to set it when one of the two commands is not found:

```bash
DEPLOY_DOCKER_PATH='export PATH=/usr/local/bin:/usr/syno/bin:$PATH'
```

Run the script from your dev machine with the repo on `main` and no uncommitted changes. It:

1. Prints the target host and path
2. Checks you're on `main` and local matches `origin/main` (warns if not, asks to confirm)
3. SSHs into the deploy host
4. Pulls the latest commits from GitHub (`git reset --hard origin/main`)
5. Verifies `.env.production` exists in the project directory on that host
6. Creates a pre-deploy backup via the running container
7. Runs `docker-compose -f docker-compose.prod.yml --env-file .env.production build`
8. Restarts with `docker-compose -f docker-compose.prod.yml --env-file .env.production up -d`
9. Polls the app until it answers, and reports what `GET /api/health` says
10. Runs the [page check](#the-page-check) inside the new container

The script uses the hyphenated `docker-compose` command, so the deploy host needs it on the `PATH`.

### The page check

The health check has no login, so all it sees is the redirect to the login page: a version whose front page hangs can still pass it. The page check closes that gap. It runs the database queries that fill the front page and the library once, on your real data, through a read-only connection and in a process of its own beside the app. It leaves out the lookup of your login session, which needs a logged-in browser. It prints how long each query took, and nothing from your library or account.

All queries together get 5 seconds; a query that is still running then is stopped. Starting the check has a limit of its own of the same length, so the whole check can take up to twice the limit, plus up to 2 seconds if the stopped process is slow to exit. To change the limit, set `DEPLOY_PAGE_CHECK_LIMIT_MS` in `.deploy.env`, in milliseconds, from 1 to 60000.

If a query fails or the limit is passed, the deploy ends with an error. When one query failed or was stopped, the output names it. When every query finished but together they took too long, it gives the total, with the time of each query above it. When the check ran out of time while starting, it names no query. **Nothing is rolled back: the new version is still running.** Look at the container logs, then fix the problem or follow [Rollback](#rollback). Before the first account exists there is nothing to read, so the check says it was skipped and the deploy goes on.

If the check itself is killed outright, for example when the host runs out of memory, it cannot stop its query process. That process then ends by itself before its next query. A single query that never ends is the exception: it keeps running until you restart the container.

The page check does not render pages, load them in a browser or log in, and it covers only those two pages with their default filters. It does not time what a page requests from the app's own API, or work done outside the pages, such as the login check before each request and the scheduled tasks. Open the front page yourself once after every deploy.

### Older games keep their estimates

Upgrading never switches a game's playtime basis. Games added before the Automatic basis existed stay on story hours first, with the same scores. To see what Automatic would change and switch the ones you choose, open **Settings → Scoring → Preview Automatic**. See [Moving older games to Automatic](/architecture/scoring-engine/#moving-older-games-to-automatic).

## Schema migration

Drizzle's schema is defined in `src/lib/db/schema.ts`. Committed migrations in `drizzle/` are applied automatically on container startup and tracked in `__drizzle_migrations`.

**In development**, after editing `schema.ts`:

```bash
npm run db:push
```

This applies the changes to your local SQLite file at `./data/hoard.db` (or whatever `DATABASE_URL` points to).

**In production**, take a backup, then deploy the new code. Container startup applies pending migrations before starting the app. Do not run `db:push` or manually apply SQL against the production database: changes made outside the migration journal can conflict with later startup migrations.

For a source installation, stop the app and run `npm run db:migrate` against the same `DATABASE_URL` before restarting it. This uses the same migration runner as container startup.

The release-status repair supports fresh databases, existing databases missing the column, and databases where that column was already added manually. It preserves existing release values; unknown status stays unknown until Steam supplies it. Repeated starts do not rewrite games. An incompatible release-status column stops migration without recording it as applied; investigate the error and preserve your backup rather than dropping or recreating data.

**When developing a schema change**, generate and review a committed migration so it reaches new and upgraded installations:

```bash
npm run db:generate
```

Test it with `npm run db:migrate` on isolated fresh and upgraded databases. Additive repairs that must tolerate earlier manual changes need schema-aware handling, not an unconditional duplicate-column `ALTER`. Destructive changes require particular care and a verified backup.

## Dependency upgrades

Dependabot opens PRs for npm dependency bumps weekly. The process:

1. Review the PR — check the changelog for breaking changes, especially for Next.js major versions, Drizzle major versions, or anything touching the auth stack.
2. CI runs on the PR: lint, type-check, unit tests, and a Docker build.
3. Merge when CI is green.
4. CI runs again on `main`. Once it passes, deploy: `./scripts/deploy.sh`.

For minor and patch bumps that CI accepts, this is quick. For major version upgrades (e.g., a Next.js major), test locally first with `npm run build` before merging.

## Docker image updates

Hoard doesn't use a pre-built registry image. The deploy script builds the image from source directly on the deploy host using the `docker/Dockerfile` in the repo. There's nothing to `docker pull`. Getting the latest image means pulling the latest code and rebuilding, which is what `./scripts/deploy.sh` does.

If you ever switch to a registry-based workflow, this section is where that process would live.

## Rollback

**Code rollback**: Revert the offending commit on `main`, push, run `./scripts/deploy.sh`. The deploy script always builds from `origin/main`, so whatever is on `main` is what lands on the deploy host.

```bash
git revert <commit-hash>
git push origin main
./scripts/deploy.sh
```

**Schema rollback**: Restoring older app code does not undo journaled migrations. Restore a compatible database backup when a schema rollback is necessary; do not use `db:push` with an older schema to drop production columns. See [Backups](/self-hosting/backups/).

## Post-upgrade checks

Once the deploy script reports success, confirm the app is healthy:

- **Front page** — Log in and open it once. No automatic check does this.
- **Health endpoint** — `GET /api/health` returns `{ "status": "healthy" }` when the database is reachable, the scheduler has registered tasks, and no sync rows are stuck. The deploy script checks this automatically; you can also hit it directly: `http://your-server:3001/api/health`.
- **Steam sync** — Go to Settings → Sync and trigger a manual library sync. If it completes without error, the database, Steam API key, and scheduler are all working.
- **Cron tasks** — The sync log on the Settings page shows the last run time for each task. Confirm the timestamps are recent and no tasks show a failed status.
- **Discord webhook** — If you use deal or ops alerts, go to Settings and use the "Test webhook" button to confirm the webhook URL is still valid and the container can reach Discord.
