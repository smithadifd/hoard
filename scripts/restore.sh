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
# Target selection:
#
#   host mode       DATABASE_URL (default ./data/hoard.db) is a regular host file,
#                   or a missing file with an existing parent when Docker is
#                   absent or confirms that HOARD_CONTAINER does not exist.
#                   Other Docker inspect failures refuse, never fall back.
#   container mode  DATABASE_URL is missing and HOARD_CONTAINER (default
#                   hoard_app) exists. The backup is restored into
#                   /app/data/hoard.db in that container's data volume. The
#                   container must be stopped first; the script refuses while it
#                   runs. The work is done with docker cp and short-lived helper
#                   containers from the same image (--volumes-from, never pulled).
#
# BACKUP_DIR (default ./data/backups) is where backups are listed and where
# container mode writes its safety copy of the current database, a single
# self-contained file named pre-restore_hoard_<timestamp>.db.
#
# A backup with a non-empty sibling -wal file is refused: its committed rows
# may live only in that file, and installing the database without it would
# drop them.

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

# Committed rows can sit in a backup's -wal file until it is folded into the
# database. Installing the database alone would drop them, so refuse when a
# non-empty -wal is still next to the backup (sqlite3 above folds it in when
# it can write the backup).
if [ -s "${RESTORE_FILE}-wal" ]; then
  log_error "Backup has an unmerged write-ahead log: ${RESTORE_FILE}-wal; nothing was restored"
  log_error "Fold it into the backup first: sqlite3 \"$RESTORE_FILE\" \"PRAGMA wal_checkpoint(TRUNCATE);\""
  exit 1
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

# Existing regular host files select host mode. Otherwise a missing target
# selects container mode on successful inspect; host recovery requires Docker
# absent or an explicit no-such-object/container. Non-regular targets and every
# other inspect failure refuse. Only host mode requires an existing parent.
if { [ -e "$DB_PATH" ] || [ -L "$DB_PATH" ]; } && [ ! -f "$DB_PATH" ]; then
  log_error "Database target is not a regular file: $DB_PATH; nothing was restored"
  exit 1
fi

RESTORE_MODE="host"
if [ ! -f "$DB_PATH" ] && command -v docker > /dev/null 2>&1; then
  if CONTAINER_RUNNING=$(docker inspect --format '{{.State.Running}}' "$HOARD_CONTAINER" 2>/dev/null); then
    RESTORE_MODE="container"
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
  else
    if CONTAINER_INSPECT_ERROR=$(docker inspect --format '{{.State.Running}}' "$HOARD_CONTAINER" 2>&1 >/dev/null); then
      log_error "Could not inspect container $HOARD_CONTAINER; nothing was restored: $CONTAINER_INSPECT_ERROR"
      exit 1
    fi
    case "$CONTAINER_INSPECT_ERROR" in
      *"No such object:"*|*"No such container:"*) ;;
      *)
        log_error "Could not inspect container $HOARD_CONTAINER; nothing was restored: $CONTAINER_INSPECT_ERROR"
        exit 1
        ;;
    esac
  fi
fi

if [ "$RESTORE_MODE" = "host" ]; then
  DB_DIR=$(dirname "$DB_PATH")
  if [ ! -d "$DB_DIR" ]; then
    log_error "Database parent directory does not exist: $DB_DIR; nothing was restored"
    exit 1
  fi
  log_warn "Make sure Hoard is stopped before restoring!"
  confirm_restore

  if [ -f "$DB_PATH" ]; then
    # A main-file copy loses committed WAL-only rows when the live WAL is
    # removed below. Complete a self-contained SQLite snapshot before writing.
    if ! command -v sqlite3 > /dev/null 2>&1; then
      log_error "Cannot take a self-contained host safety copy without sqlite3; nothing was restored"
      exit 1
    fi
    SAFETY_BACKUP="${DB_PATH}.pre-restore.$(date +%Y%m%d_%H%M%S)-$$"
    # VACUUM INTO takes an SQL string, so quote apostrophes in the file name.
    SQL_QUOTE="'"
    if ! sqlite3 "$DB_PATH" "VACUUM INTO '${SAFETY_BACKUP//$SQL_QUOTE/$SQL_QUOTE$SQL_QUOTE}';" > /dev/null; then
      log_error "Could not take a self-contained host safety copy; nothing was restored"
      exit 1
    fi
    log_info "Safety backup of current DB: $SAFETY_BACKUP"
  else
    log_warn "No database at $DB_PATH; restoring to $DB_PATH on this host"
  fi

  # The safety snapshot is complete before replacing the database or sidecars.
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

# Prints "present" when the database file exists, otherwise "absent".
PROBE_PROGRAM='
const fs = require("fs");
const path = require("path");
const [dir, name] = process.argv.slice(1);
process.stdout.write(fs.existsSync(path.join(dir, name)) ? "present" : "absent");
'

# Writes a single self-contained snapshot of the current database, with any
# rows still in its -wal folded in, to a new file next to it, and prints the
# snapshot's size and SHA-256. The live files are only read: the database and
# its -wal are copied to a private temporary folder in the helper container and
# the snapshot is taken from that copy with VACUUM INTO.
SNAPSHOT_PROGRAM='
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Database = require("better-sqlite3");
const [dir, name, snapshot] = process.argv.slice(1);
const snapshotPath = path.join(dir, snapshot);
const work = fs.mkdtempSync(path.join(os.tmpdir(), "hoard-restore-"));
try {
  const workPath = path.join(work, name);
  fs.copyFileSync(path.join(dir, name), workPath);
  const walPath = path.join(dir, `${name}-wal`);
  if (fs.existsSync(walPath)) fs.copyFileSync(walPath, `${workPath}-wal`);
  const source = new Database(workPath, { fileMustExist: true });
  try {
    source.prepare("VACUUM INTO ?").run(snapshotPath);
  } finally {
    source.close();
  }
  const copy = new Database(snapshotPath, { fileMustExist: true });
  let integrity;
  try {
    copy.pragma("journal_mode = DELETE");
    integrity = copy.pragma("integrity_check", { simple: true });
  } finally {
    copy.close();
  }
  if (integrity !== "ok") throw new Error(`snapshot integrity check failed: ${integrity}`);
  const owner = fs.statSync(dir);
  fs.chownSync(snapshotPath, owner.uid, owner.gid);
  const bytes = fs.readFileSync(snapshotPath);
  const hash = crypto.createHash("sha256").update(bytes).digest("hex");
  process.stdout.write(`${bytes.length} ${hash}`);
} catch (error) {
  try { fs.unlinkSync(snapshotPath); } catch {}
  console.error(error.message);
  process.exitCode = 1;
} finally {
  fs.rmSync(work, { recursive: true, force: true });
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
SNAPSHOT_NAME=".hoard-restore-safety-${TIMESTAMP}-$$"
STAGING_STARTED=0
RESTORE_DONE=0

cleanup_staging() {
  if [ "$STAGING_STARTED" = "1" ] && [ "$RESTORE_DONE" != "1" ]; then
    run_helper "$CLEANUP_PROGRAM" "$INCOMING_NAME" "$STAGED_NAME" "$SNAPSHOT_NAME" > /dev/null 2>&1 || true
  fi
}
trap cleanup_staging EXIT

host_size_and_sha256() {
  local file=$1 size output
  size=$(wc -c < "$file") || return 1
  size="${size//[[:space:]]/}"
  if [ "$HOST_CHECKSUM_TOOL" = "sha256sum" ]; then
    output=$(sha256sum "$file") || return 1
  else
    output=$(shasum -a 256 "$file") || return 1
  fi
  printf '%s %s' "$size" "${output%% *}"
}

# 1. Safety copy of the container's current database to the host: one
#    self-contained file with any rows still in the -wal folded in. The name
#    does not match hoard_*.db, so retention never deletes it.
if ! DATABASE_PRESENCE=$(run_helper "$PROBE_PROGRAM" "$CONTAINER_DB_NAME"); then
  log_error "Could not inspect the database in container $HOARD_CONTAINER; nothing was restored"
  exit 1
fi
mkdir -p "$BACKUP_DIR"
SAFETY_COPY="$BACKUP_DIR/pre-restore_hoard_${TIMESTAMP}.db"
STAGING_STARTED=1
if [ "$DATABASE_PRESENCE" != "present" ]; then
  log_warn "Container $HOARD_CONTAINER has no current database; no safety copy taken"
else
  if ! SNAPSHOT_METADATA=$(run_helper "$SNAPSHOT_PROGRAM" "$CONTAINER_DB_NAME" "$SNAPSHOT_NAME"); then
    log_error "Could not take a safety copy of the current database in $HOARD_CONTAINER; nothing was restored"
    exit 1
  fi
  if ! docker cp "$HOARD_CONTAINER:$CONTAINER_DATA_DIR/$SNAPSHOT_NAME" "$SAFETY_COPY"; then
    rm -f "$SAFETY_COPY"
    log_error "Could not copy the safety copy out of $HOARD_CONTAINER; nothing was restored"
    exit 1
  fi
  if ! SAFETY_METADATA=$(host_size_and_sha256 "$SAFETY_COPY") ||
     [ "$SAFETY_METADATA" != "$SNAPSHOT_METADATA" ]; then
    rm -f "$SAFETY_COPY"
    log_error "Safety copy on the host does not match the snapshot (size or SHA-256); nothing was restored"
    exit 1
  fi
  run_helper "$CLEANUP_PROGRAM" "$SNAPSHOT_NAME" > /dev/null 2>&1 || true
  log_info "Safety copy of the current container database: $SAFETY_COPY"
fi

# 2. Copy the backup into the volume next to the database and verify it.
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

SOURCE_METADATA=$(host_size_and_sha256 "$RESTORE_FILE")
SOURCE_SIZE="${SOURCE_METADATA%% *}"
SOURCE_SHA256="${SOURCE_METADATA#* }"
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
