#!/bin/bash
# ===========================================
# Hoard - SQLite Database Restore Script
# ===========================================
#
# Restores a backup to the database the app reads.
# Takes a safety copy of the current database before writing.
#
# Usage:
#   ./scripts/restore.sh                                        # List available backups
#   ./scripts/restore.sh data/backups/hoard_20260206.db         # Restore a specific backup
#   ./scripts/restore.sh --yes data/backups/hoard_20260206.db   # Restore without the prompt
#
# The target is chosen the same way scripts/backup.sh chooses its source:
#
#   host mode       DATABASE_URL (default ./data/hoard.db) is a file on this host.
#                   The backup is copied over that file.
#   container mode  DATABASE_URL is not a host file and HOARD_CONTAINER (default
#                   hoard_app) exists. The backup is restored into
#                   /app/data/hoard.db in that container's data volume. The
#                   container must be stopped first; the script refuses while it
#                   runs. The work is done with docker cp and short-lived helper
#                   containers from the same image (--volumes-from, never pulled).
#
# BACKUP_DIR (default ./data/backups) is where backups are listed and where
# container mode writes its safety copy of the current database.

set -euo pipefail

DB_PATH="${DATABASE_URL:-./data/hoard.db}"
HOARD_CONTAINER="${HOARD_CONTAINER:-hoard_app}"
BACKUP_DIR="${BACKUP_DIR:-./data/backups}"
CONTAINER_DATA_DIR="/app/data"
CONTAINER_DB_NAME="hoard.db"

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

log_info()  { echo -e "${GREEN}[RESTORE]${NC} $1"; }
log_warn()  { echo -e "${YELLOW}[RESTORE]${NC} $1"; }
log_error() { echo -e "${RED}[RESTORE]${NC} $1"; }

ASSUME_YES=0
RESTORE_FILE=""
for arg in "$@"; do
  case "$arg" in
    -y|--yes)
      ASSUME_YES=1
      ;;
    -*)
      log_error "Unknown option: $arg"
      echo "Usage: $0 [--yes] <path-to-backup.db>"
      exit 1
      ;;
    *)
      if [ -n "$RESTORE_FILE" ]; then
        log_error "Only one backup file may be given"
        exit 1
      fi
      RESTORE_FILE="$arg"
      ;;
  esac
done

# No backup file = list available backups
if [ -z "$RESTORE_FILE" ]; then
  echo ""
  log_info "Available backups:"
  echo ""
  if [ -d "$BACKUP_DIR" ]; then
    ls -lh "$BACKUP_DIR"/hoard_*.db 2>/dev/null | awk '{print "  " $NF " (" $5 ", " $6 " " $7 " " $8 ")"}'
    echo ""
    TOTAL=$(find "$BACKUP_DIR" -name "hoard_*.db" | wc -l)
    log_info "$TOTAL backup(s) found"
  else
    log_warn "No backup directory found at $BACKUP_DIR"
  fi
  echo ""
  echo "Usage: $0 [--yes] <path-to-backup.db>"
  exit 0
fi

# Verify backup file exists
if [ ! -f "$RESTORE_FILE" ]; then
  log_error "Backup file not found: $RESTORE_FILE"
  exit 1
fi

# Integrity check on the backup before restoring
if command -v sqlite3 &> /dev/null; then
  INTEGRITY=$(sqlite3 "$RESTORE_FILE" "PRAGMA integrity_check;" 2>&1)
  if [ "$INTEGRITY" != "ok" ]; then
    log_error "Backup integrity check FAILED: $INTEGRITY"
    log_error "Aborting restore."
    exit 1
  fi
  log_info "Backup integrity verified"
fi

confirm_restore() {
  if [ "$ASSUME_YES" = "1" ]; then
    return 0
  fi
  echo ""
  read -p "Continue with restore? (y/N) " -n 1 -r || REPLY=""
  echo ""
  if [[ ! $REPLY =~ ^[Yy]$ ]]; then
    log_info "Restore cancelled."
    exit 0
  fi
}

# Select the host database when present, otherwise the app container's volume.
RESTORE_MODE="host"
if [ ! -f "$DB_PATH" ]; then
  RESTORE_MODE="container"
  if ! command -v docker > /dev/null 2>&1 ||
     ! CONTAINER_RUNNING=$(docker inspect --format '{{.State.Running}}' "$HOARD_CONTAINER" 2>/dev/null); then
    log_error "Database not found at: $DB_PATH; container not reachable: $HOARD_CONTAINER"
    exit 1
  fi
  if [ "$CONTAINER_RUNNING" != "false" ]; then
    if [ "$CONTAINER_RUNNING" = "true" ]; then
      log_error "Container $HOARD_CONTAINER is running; nothing was restored"
      log_error "Stop it first: docker stop $HOARD_CONTAINER"
      log_error "(or: docker compose -f docker-compose.prod.yml stop app), then rerun this script."
    else
      log_error "Could not read the running state of container $HOARD_CONTAINER: $CONTAINER_RUNNING"
    fi
    exit 1
  fi
fi

if [ "$RESTORE_MODE" = "host" ]; then
  # Safety backup of current database
  SAFETY_BACKUP="${DB_PATH}.pre-restore.$(date +%Y%m%d_%H%M%S)"
  cp "$DB_PATH" "$SAFETY_BACKUP"
  log_info "Safety backup of current DB: $SAFETY_BACKUP"

  # Stop the app if possible (inform user)
  log_warn "Make sure Hoard is stopped before restoring!"
  confirm_restore

  # Perform restore
  cp "$RESTORE_FILE" "$DB_PATH"
  # Remove WAL/SHM files to force clean state
  rm -f "${DB_PATH}-wal" "${DB_PATH}-shm"

  log_info "Database restored from: $RESTORE_FILE"
  log_info "Restart Hoard to use the restored database."
  exit 0
fi

# ---------------------------------------------------------------------------
# Container mode
# ---------------------------------------------------------------------------

if command -v sha256sum > /dev/null 2>&1; then
  HOST_CHECKSUM_TOOL="sha256sum"
elif command -v shasum > /dev/null 2>&1; then
  HOST_CHECKSUM_TOOL="shasum"
else
  log_error "Cannot verify the restore: sha256sum and shasum are unavailable on the host"
  exit 1
fi

if ! CONTAINER_IMAGE=$(docker inspect --format '{{.Image}}' "$HOARD_CONTAINER" 2>/dev/null) ||
   [ -z "$CONTAINER_IMAGE" ]; then
  log_error "Could not read the image of container $HOARD_CONTAINER"
  exit 1
fi

# Runs a Node program in a throwaway container built from the app container's
# own image, with the app container's volumes. The image is never pulled. It
# runs as root so it can read the file docker cp wrote and hand the restored
# file to the owner of the data directory (the app user).
# The first program argument is always the container data directory.
run_helper() {
  local program=$1
  shift
  docker run --rm --pull=never --network none --user 0:0 \
    --volumes-from "$HOARD_CONTAINER" \
    --entrypoint node \
    "$CONTAINER_IMAGE" -e "$program" "$CONTAINER_DATA_DIR" "$@"
}

# Prints which of the database and its -wal/-shm sidecars exist, one name per line.
PROBE_PROGRAM='
const fs = require("fs");
const path = require("path");
const [dir, name] = process.argv.slice(1);
for (const candidate of [name, `${name}-wal`, `${name}-shm`]) {
  if (fs.existsSync(path.join(dir, candidate))) process.stdout.write(`${candidate}\n`);
}
'

# Copies the file docker cp placed to a new file owned by the owner of the data
# directory (the app user), removes the docker cp file, and prints the new
# file's size and SHA-256.
STAGE_PROGRAM='
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const [dir, incoming, staged] = process.argv.slice(1);
const incomingPath = path.join(dir, incoming);
const stagedPath = path.join(dir, staged);
try {
  fs.copyFileSync(incomingPath, stagedPath, fs.constants.COPYFILE_EXCL);
  const owner = fs.statSync(dir);
  fs.chownSync(stagedPath, owner.uid, owner.gid);
  fs.chmodSync(stagedPath, 0o644);
  fs.unlinkSync(incomingPath);
  const bytes = fs.readFileSync(stagedPath);
  const hash = crypto.createHash("sha256").update(bytes).digest("hex");
  process.stdout.write(`${bytes.length} ${hash}`);
} catch (error) {
  for (const leftover of [incomingPath, stagedPath]) {
    try { fs.unlinkSync(leftover); } catch {}
  }
  console.error(error.message);
  process.exit(1);
}
'

# Moves the current -wal/-shm aside, renames the verified file over the
# database, then deletes the set-aside sidecars. On a failed rename the
# sidecars are put back, so the current database is left as it was.
SWAP_PROGRAM='
const fs = require("fs");
const path = require("path");
const [dir, name, staged, stamp] = process.argv.slice(1);
const databasePath = path.join(dir, name);
const stagedPath = path.join(dir, staged);
const movedAside = [];
try {
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${databasePath}${suffix}`;
    if (fs.existsSync(sidecar)) {
      const aside = `${sidecar}.pre-restore-${stamp}`;
      fs.renameSync(sidecar, aside);
      movedAside.push([sidecar, aside]);
    }
  }
  fs.renameSync(stagedPath, databasePath);
} catch (error) {
  for (const [sidecar, aside] of movedAside.reverse()) {
    try { fs.renameSync(aside, sidecar); } catch {}
  }
  try { fs.unlinkSync(stagedPath); } catch {}
  console.error(error.message);
  process.exit(1);
}
for (const [, aside] of movedAside) {
  try { fs.unlinkSync(aside); } catch (error) { console.error(`left ${aside}: ${error.message}`); }
}
'

# Removes this run's staging files; missing files are fine.
CLEANUP_PROGRAM='
const fs = require("fs");
const path = require("path");
const [dir, ...names] = process.argv.slice(1);
for (const name of names) {
  try { fs.unlinkSync(path.join(dir, name)); } catch {}
}
'

log_info "No host database at $DB_PATH; restoring into $CONTAINER_DATA_DIR/$CONTAINER_DB_NAME in stopped container $HOARD_CONTAINER"
confirm_restore

TIMESTAMP=$(date +%Y%m%d_%H%M%S)
INCOMING_NAME=".hoard-restore-incoming-${TIMESTAMP}-$$"
STAGED_NAME=".hoard-restore-staged-${TIMESTAMP}-$$"
STAGING_STARTED=0
RESTORE_DONE=0

cleanup_staging() {
  if [ "$STAGING_STARTED" = "1" ] && [ "$RESTORE_DONE" != "1" ]; then
    run_helper "$CLEANUP_PROGRAM" "$INCOMING_NAME" "$STAGED_NAME" > /dev/null 2>&1 || true
  fi
}
trap cleanup_staging EXIT

# 1. Safety copy of the container's current database (and sidecars) to the host.
if ! PRESENT_FILES=$(run_helper "$PROBE_PROGRAM" "$CONTAINER_DB_NAME"); then
  log_error "Could not inspect the database in container $HOARD_CONTAINER; nothing was restored"
  exit 1
fi
mkdir -p "$BACKUP_DIR"
SAFETY_BASE="$BACKUP_DIR/hoard_pre-restore_${TIMESTAMP}.db"
if [ -z "$PRESENT_FILES" ]; then
  log_warn "Container $HOARD_CONTAINER has no current database; no safety copy taken"
else
  while IFS= read -r present_name; do
    [ -n "$present_name" ] || continue
    suffix="${present_name#"$CONTAINER_DB_NAME"}"
    if ! docker cp "$HOARD_CONTAINER:$CONTAINER_DATA_DIR/$present_name" "${SAFETY_BASE}${suffix}"; then
      log_error "Could not copy the current $present_name out of $HOARD_CONTAINER; nothing was restored"
      exit 1
    fi
  done <<< "$PRESENT_FILES"
  log_info "Safety copy of the current container database: $SAFETY_BASE"
fi

# 2. Copy the backup into the volume next to the database and verify it.
STAGING_STARTED=1
if ! docker cp "$RESTORE_FILE" "$HOARD_CONTAINER:$CONTAINER_DATA_DIR/$INCOMING_NAME"; then
  log_error "Could not copy the backup into container $HOARD_CONTAINER; nothing was restored"
  exit 1
fi
if ! STAGED_METADATA=$(run_helper "$STAGE_PROGRAM" "$INCOMING_NAME" "$STAGED_NAME"); then
  log_error "Could not stage the backup in container $HOARD_CONTAINER; nothing was restored"
  exit 1
fi
if [[ "$STAGED_METADATA" =~ ^([0-9]+)\ ([0-9a-f]{64})$ ]]; then
  STAGED_SIZE="${BASH_REMATCH[1]}"
  STAGED_SHA256="${BASH_REMATCH[2]}"
else
  log_error "Staging returned invalid metadata: $STAGED_METADATA; nothing was restored"
  exit 1
fi

SOURCE_SIZE=$(wc -c < "$RESTORE_FILE")
SOURCE_SIZE="${SOURCE_SIZE//[[:space:]]/}"
if [ "$HOST_CHECKSUM_TOOL" = "sha256sum" ]; then
  SOURCE_CHECKSUM_OUTPUT=$(sha256sum "$RESTORE_FILE")
else
  SOURCE_CHECKSUM_OUTPUT=$(shasum -a 256 "$RESTORE_FILE")
fi
SOURCE_SHA256="${SOURCE_CHECKSUM_OUTPUT%% *}"
if [ "$STAGED_SIZE" != "$SOURCE_SIZE" ] || [ "$STAGED_SHA256" != "$SOURCE_SHA256" ]; then
  log_error "Copied backup does not match the source backup (size or SHA-256); nothing was restored"
  exit 1
fi
log_info "Copied backup matches the source: $SOURCE_SIZE bytes, SHA-256 $SOURCE_SHA256"

# 3. The container must still be stopped before the database is replaced.
if ! CONTAINER_RUNNING=$(docker inspect --format '{{.State.Running}}' "$HOARD_CONTAINER" 2>/dev/null) ||
   [ "$CONTAINER_RUNNING" != "false" ]; then
  log_error "Container $HOARD_CONTAINER started during the restore; nothing was restored"
  log_error "Stop it first: docker stop $HOARD_CONTAINER, then rerun this script."
  exit 1
fi

# 4. Swap the verified file over the database and drop the old -wal/-shm.
if ! run_helper "$SWAP_PROGRAM" "$CONTAINER_DB_NAME" "$STAGED_NAME" "$TIMESTAMP"; then
  log_error "Could not swap the restored database into place in $HOARD_CONTAINER; the current database was left in place"
  exit 1
fi
RESTORE_DONE=1

log_info "Database restored from: $RESTORE_FILE into $HOARD_CONTAINER:$CONTAINER_DATA_DIR/$CONTAINER_DB_NAME"
log_info "Start Hoard to use the restored database: docker start $HOARD_CONTAINER"
