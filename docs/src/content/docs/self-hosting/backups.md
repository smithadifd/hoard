---
title: Backup and restore
description: SQLite .backup runbook for Hoard — manual, scheduled, and restore operations.
---

Hoard uses SQLite's built-in `.backup` API rather than a plain file copy. The difference matters: `cp` on a live database can catch it mid-write, and in WAL mode the main file alone is incomplete — the `-wal` and `-shm` sidecar files hold uncommitted data. `.backup` does an atomic, page-level copy that works correctly regardless of WAL state. The resulting backup file is a fully self-contained, valid SQLite database.

## Backup via script (manual)

Run `./scripts/backup.sh` from the project root. An optional first argument sets the output directory. The script uses `DATABASE_URL` as a host file when that file exists. When it does not, the script falls back to the running `HOARD_CONTAINER`, which defaults to the Compose container name `hoard_app`.

```bash
# Default: writes to ./data/backups/
./scripts/backup.sh

# Write to a Synology shared folder
./scripts/backup.sh /volume1/backups/hoard

# Override the container name when it differs from the Compose default
HOARD_CONTAINER=my_hoard_container ./scripts/backup.sh
```

Backup files are named `hoard_YYYYMMDD_HHMMSS.db`. In container mode, the script runs Node and `better-sqlite3` inside the app container to perform SQLite's online backup into a temporary container file, copies that file to the requested host backup directory with `docker cp`, and removes the temporary file.

After creating the host file, the script runs `PRAGMA integrity_check` against the backup when the host has the `sqlite3` CLI. If the backup or this check fails, the script removes the file it was writing and exits with an error; if it cannot remove that file, the error names it. A failed integrity check is a real problem — investigate the live database before relying on the next backup.

Retention defaults to 30 days. The script deletes files matching `hoard_*.db` older than that threshold from the backup directory, together with their `-wal` and `-shm` sidecar files. A `hoard_*.db-wal` or `hoard_*.db-shm` file whose database is already gone is deleted once it is itself older than the threshold. Override per-run with the `BACKUP_RETENTION_DAYS` environment variable:

```bash
BACKUP_RETENTION_DAYS=14 ./scripts/backup.sh
```

Host-file mode needs the `sqlite3` CLI on the host. If `sqlite3` is not in `PATH`, the script exits with an error before it creates the backup folder or deletes any old backup. It never copies the live database files. Container mode still creates its snapshot with `better-sqlite3`, because the production image does not include the `sqlite3` CLI.

## Backup via in-app scheduler (automated)

The scheduler registers a `database-backup` task at startup via `src/instrumentation.ts`. It runs on the `CRON_BACKUP` schedule, defaulting to `0 4 * * *` (4am daily).

The in-app task uses `better-sqlite3`'s `.backup()` API directly — no shell dependency required. It writes to a `backups/` subdirectory alongside the database file. In production, `DATABASE_URL` is `/app/data/hoard.db`, so backups land at `/app/data/backups/`.

That container path is bind-mounted from the host via `docker-compose.prod.yml`:

```yaml
volumes:
  - ${BACKUP_PATH:-./backups}:/app/data/backups
```

If `BACKUP_PATH` is unset, backups appear in `./backups/` next to your compose file on the host. Set `BACKUP_PATH` in `.env.production` to redirect them to a named share or external volume.

The in-app task also runs `PRAGMA integrity_check` after each backup and sends a Discord ops alert on failure (if `DISCORD_OPS_WEBHOOK_URL` is configured).

**Path difference to be aware of:** the shell script writes to `./data/backups/` by default and can read the live database from `hoard_app` when no host database file exists. The in-app task writes to `/app/data/backups/` inside the container, mounted from `./backups/` on the host. If you're running both, pass the host `BACKUP_PATH` to the shell script to consolidate the output.

## Restore from backup

Run `./scripts/restore.sh` with no arguments to list available backups. It lists `./data/backups/` by default; set `BACKUP_DIR` to list another folder, such as the host `BACKUP_PATH` folder in production:

```bash
./scripts/restore.sh
BACKUP_DIR=./backups ./scripts/restore.sh
```

Restore from a specific file:

```bash
./scripts/restore.sh data/backups/hoard_20260206_040000.db
```

Before writing anything, the script runs `PRAGMA integrity_check` on the backup file when the host has the `sqlite3` CLI, and aborts if it fails. It then prompts `Continue with restore? (y/N)`; pass `--yes` to skip the prompt.

A backup can have committed rows that are still in a sibling `-wal` file (for example a file-copy backup taken by an older version of the backup script, on a host without `sqlite3`). The script refuses, changing nothing, when a non-empty `<backup>-wal` sits next to the backup, because installing the database without it would drop those rows. Fold it in first with `sqlite3 <backup> "PRAGMA wal_checkpoint(TRUNCATE);"`, then rerun the restore.

The script uses an existing regular host database first; otherwise it checks for the app container. A failed Docker connection is not evidence that the container is absent.

### Host mode

When `DATABASE_URL` (default `./data/hoard.db`) is a regular file on the host, the script restores into that file without invoking Docker. It first creates a self-contained safety snapshot at `<db-path>.pre-restore.<timestamp>-<pid>` using the host `sqlite3` CLI's `VACUUM INTO`, including committed rows still in the current database's WAL. If `sqlite3` is absent or the snapshot fails, it refuses before replacing the database or removing its sidecars. After the snapshot completes, it copies the backup over the database and removes the old `-wal` and `-shm` files. Stop Hoard before restoring in this mode, and start it again afterwards: the app holds a singleton database connection via `getDb()`, so swapping the file under a running process has no effect.

When `DATABASE_URL` is missing (for example after it was lost or deleted), the script restores to that host path only if Docker is absent from `PATH` or `docker inspect` explicitly reports `No such object` or `No such container`. Once host mode is selected, its parent folder must already exist; a missing parent is refused by name before the confirmation prompt. Container mode does not require that host folder. No safety snapshot is needed because there is no current database. A daemon connection failure, socket permission error, or any other inspect error stops the restore instead of creating a misleading host database. Directory targets and other non-regular targets are refused by name before Docker is inspected.

### Container mode (production)

In production the database lives in the `hoard_data` Docker volume at `/app/data/hoard.db`, not in a host file. When `DATABASE_URL` is not a host file and the container named by `HOARD_CONTAINER` (default `hoard_app`) exists, the script restores into that volume.

**Stop the container first.** The script refuses, and changes nothing, while the container is running:

```bash
docker stop hoard_app
# or: docker compose -f docker-compose.prod.yml stop app

BACKUP_DIR=./backups ./scripts/restore.sh ./backups/hoard_20260206_040000.db

docker start hoard_app
```

A stopped container cannot run `docker exec`, so the script works with `docker cp` and short-lived helper containers started from the app container's own image with `--volumes-from` (the image is never pulled). In order, it:

1. Takes a safety copy of the current database and writes it to `BACKUP_DIR` as `pre-restore_hoard_<timestamp>.db`. The copy is a single self-contained file: rows the app had committed only to `hoard.db-wal` are folded in, so it has no `-wal` or `-shm` file of its own. The live files are only read. The copy's size and SHA-256 are checked after it reaches the host. This is your rollback point; restore it with `restore.sh` like any backup, and don't delete it until you've confirmed the restored database is healthy. Its name doesn't match `hoard_*.db`, so neither retention step deletes it and the backup count doesn't include it; delete it yourself once you no longer need it.
2. Copies the backup into the volume next to the database and checks that the copy matches the backup's size and SHA-256 checksum. On a mismatch it removes the copy and stops with the database unchanged.
3. Checks again that the container is still stopped, then moves the verified copy over `hoard.db` and removes the old `-wal` and `-shm` files.

The restored file is owned by the same user as the data folder, so the app can open it after `docker start`. Container mode needs `sha256sum` or `shasum` on the host.

For production, ensure Docker is on `PATH` and the operator can access its daemon before restoring. If Docker is absent, a missing database path with an existing parent selects host recovery instead; it cannot reach the production volume. With Docker available, only an explicit no-such-container response permits that fallback; daemon and permission errors never do.

## Retention

The default retention period is 30 days, controlled by `BACKUP_RETENTION_DAYS`. Both the shell script and the in-app task respect this value.

Override it permanently via `.env.production`:

```
BACKUP_RETENTION_DAYS=14
```

Or per-run when calling the shell script directly:

```bash
BACKUP_RETENTION_DAYS=60 ./scripts/backup.sh /volume1/backups/hoard
```

Set `BACKUP_RETENTION_DAYS=0` to disable automatic cleanup entirely — files will accumulate until you remove them manually.

## External cron entry (NAS)

The in-app scheduler handles daily backups automatically. If you want a second independent layer, add an entry to the NAS cron that runs the shell script. The script will use the host database file when present or fall back to `hoard_app` when the database is held only in the named Docker volume:

```text
0 4 * * * cd /volume3/docker/hoard && ./scripts/backup.sh /volume1/backups/hoard
```

Stagger this from the in-app backup schedule if you're running both, so they don't contend on the database simultaneously. The cron user needs permission to run Docker when container fallback is required.

## Before destructive operations

Always take a manual backup before running `npm run db:push`, pulling a new Docker image with schema changes, or running `restore.sh`. The in-app scheduler runs nightly, but a manual backup gives you a known-good snapshot from exactly before the operation.

For the full upgrade + migration flow, see [Upgrading](/self-hosting/upgrading/).
