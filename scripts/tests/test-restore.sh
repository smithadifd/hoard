#!/bin/bash
# Round-trip tests for scripts/restore.sh, host mode and container mode.
# Docker is replaced by a shim: no real Docker, container or volume is used.

set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
BACKUP_SCRIPT="$ROOT/scripts/backup.sh"
RESTORE_SCRIPT="$ROOT/scripts/restore.sh"
SCRATCH=$(mktemp -d)
BIN_DIR="$SCRATCH/bin"
mkdir -p "$BIN_DIR"
trap 'rm -r "$SCRATCH"' EXIT
shopt -s nullglob

CASES=0

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

pass() {
  printf 'PASS: %s\n' "$1"
  CASES=$((CASES + 1))
}

# Creates a SQLite database holding the given game titles.
create_db() {
  local path=$1
  shift
  node -e '
const Database = require("better-sqlite3");
const database = new Database(process.argv[1]);
database.exec("CREATE TABLE games (id INTEGER PRIMARY KEY, title TEXT NOT NULL)");
const insert = database.prepare("INSERT INTO games (title) VALUES (?)");
for (const title of process.argv.slice(2)) insert.run(title);
database.close();
' "$path" "$@"
}

titles() {
  node -e '
const Database = require("better-sqlite3");
const database = new Database(process.argv[1], { readonly: true, fileMustExist: true });
const rows = database.prepare("SELECT title FROM games ORDER BY id").pluck().all();
database.close();
process.stdout.write(rows.join(","));
' "$1"
}

# Prints every file below a directory with its SHA-256, so two snapshots
# compare equal only when no file was added, removed or changed.
snapshot() {
  node -e '
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const root = process.argv[1];
const lines = [];
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else lines.push(`${path.relative(root, full)} ${crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex")}`);
  }
};
if (fs.existsSync(root)) walk(root);
process.stdout.write(lines.sort().join("\n"));
' "$1"
}

cat > "$BIN_DIR/sqlite3" <<'SQLITE_STUB'
#!/bin/bash
set -euo pipefail

source_file=$1
statement=$2
if [[ "$statement" == ".backup "* ]]; then
  destination=${statement#".backup '"}
  destination=${destination%"'"}
  node -e '
const Database = require("better-sqlite3");
const source = new Database(process.argv[1], { readonly: true, fileMustExist: true });
source.backup(process.argv[2])
  .then(() => source.close())
  .catch((error) => {
    source.close();
    console.error(error.message);
    process.exit(1);
  });
' "$source_file" "$destination"
else
  node -e '
const Database = require("better-sqlite3");
let result;
try {
  const database = new Database(process.argv[1], { readonly: true, fileMustExist: true });
  result = database.pragma("integrity_check", { simple: true });
  database.close();
} catch (error) {
  result = error.message;
}
process.stdout.write(String(result));
' "$source_file"
fi
SQLITE_STUB

# Docker shim. The container is STUB_CONTAINER_NAME; its /app/data volume is
# the host directory STUB_VOLUME. `docker run` executes the helper program with
# the host node, mapping /app/data arguments to STUB_VOLUME.
cat > "$BIN_DIR/docker" <<'DOCKER_STUB'
#!/bin/bash
set -euo pipefail

printf '%s\n' "$*" >> "$DOCKER_LOG"

map_path() {
  local path=$1
  if [[ "$path" == /app/data* ]]; then
    printf '%s' "$STUB_VOLUME${path#/app/data}"
  else
    printf '%s' "$path"
  fi
}

case "$1" in
  inspect)
    [ "${STUB_CONTAINER_AVAILABLE:-1}" = "1" ] || exit 1
    [ "$2" = "--format" ] || exit 2
    [ "$4" = "$STUB_CONTAINER_NAME" ] || exit 1
    case "$3" in
      '{{.State.Running}}')
        calls=0
        [ -f "$STUB_STATE_DIR/running-calls" ] && calls=$(<"$STUB_STATE_DIR/running-calls")
        calls=$((calls + 1))
        printf '%s' "$calls" > "$STUB_STATE_DIR/running-calls"
        if [ -n "${STUB_RUNNING_AFTER_CALLS:-}" ] && [ "$calls" -gt "$STUB_RUNNING_AFTER_CALLS" ]; then
          printf 'true\n'
        else
          printf '%s\n' "$STUB_RUNNING"
        fi
        ;;
      '{{.Image}}')
        printf 'sha256:stubimage\n'
        ;;
      *)
        printf 'Unexpected inspect format: %s\n' "$3" >&2
        exit 2
        ;;
    esac
    ;;
  cp)
    source=$2
    destination=$3
    prefix="$STUB_CONTAINER_NAME:"
    if [[ "$source" == "$prefix"* ]]; then
      /bin/cp "$(map_path "${source#"$prefix"}")" "$destination"
    elif [[ "$destination" == "$prefix"* ]]; then
      target=$(map_path "${destination#"$prefix"}")
      /bin/cp "$source" "$target"
      if [ "${STUB_ALTER_COPY:-0}" = "1" ]; then
        node -e '
const fs = require("fs");
const path = process.argv[1];
const descriptor = fs.openSync(path, "r+");
const position = fs.statSync(path).size - 1;
const byte = Buffer.alloc(1);
fs.readSync(descriptor, byte, 0, 1, position);
byte[0] ^= 0xff;
fs.writeSync(descriptor, byte, 0, 1, position);
fs.closeSync(descriptor);
' "$target"
      fi
    else
      printf 'Unexpected docker cp: %s\n' "$*" >&2
      exit 2
    fi
    ;;
  run)
    shift
    removed=0
    no_pull=0
    volumes_from=""
    entrypoint=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --rm) removed=1; shift ;;
        --pull=never) no_pull=1; shift ;;
        --network|--user) shift 2 ;;
        --volumes-from) volumes_from=$2; shift 2 ;;
        --entrypoint) entrypoint=$2; shift 2 ;;
        -*) printf 'Unexpected docker run option: %s\n' "$1" >&2; exit 2 ;;
        *) image=$1; shift; break ;;
      esac
    done
    [ "$removed" = "1" ] || { printf 'helper container must use --rm\n' >&2; exit 2; }
    [ "$no_pull" = "1" ] || { printf 'helper container must use --pull=never\n' >&2; exit 2; }
    [ "$volumes_from" = "$STUB_CONTAINER_NAME" ] || { printf 'helper must use --volumes-from %s\n' "$STUB_CONTAINER_NAME" >&2; exit 2; }
    [ "$image" = "sha256:stubimage" ] || { printf 'helper must use the app image, got %s\n' "$image" >&2; exit 2; }
    [ "$entrypoint" = "node" ] || { printf 'helper entrypoint must be node\n' >&2; exit 2; }
    mapped=()
    for argument in "$@"; do
      mapped+=("$(map_path "$argument")")
    done
    node "${mapped[@]}"
    ;;
  *)
    printf 'Unexpected docker command: %s\n' "$*" >&2
    exit 2
    ;;
esac
DOCKER_STUB
chmod +x "$BIN_DIR/sqlite3" "$BIN_DIR/docker"

cd "$ROOT"

# ---------------------------------------------------------------------------
# Host mode round trip: back up, change, restore.
# ---------------------------------------------------------------------------
HOST_DIR="$SCRATCH/host"
mkdir -p "$HOST_DIR/data"
HOST_DB="$HOST_DIR/data/hoard.db"
create_db "$HOST_DB" Alpha Bravo Charlie

HOST_DOCKER_LOG="$SCRATCH/host-docker.log"
: > "$HOST_DOCKER_LOG"
if ! PATH="$BIN_DIR:$PATH" \
  DATABASE_URL="$HOST_DB" \
  BACKUP_RETENTION_DAYS=0 \
  DOCKER_LOG="$HOST_DOCKER_LOG" \
  bash "$BACKUP_SCRIPT" "$HOST_DIR/backups" > "$SCRATCH/host-backup-output.txt" 2>&1; then
  fail "host backup should succeed; output: $(<"$SCRATCH/host-backup-output.txt")"
fi
HOST_BACKUPS=("$HOST_DIR/backups"/hoard_*.db)
[ "${#HOST_BACKUPS[@]}" -eq 1 ] || fail "expected one host backup, found ${#HOST_BACKUPS[@]}"
ROUND_TRIP_BACKUP="${HOST_BACKUPS[0]}"

node -e '
const Database = require("better-sqlite3");
const database = new Database(process.argv[1]);
database.prepare("DELETE FROM games WHERE title = ?").run("Bravo");
database.prepare("INSERT INTO games (title) VALUES (?)").run("Delta");
database.close();
' "$HOST_DB"
[ "$(titles "$HOST_DB")" = "Alpha,Charlie,Delta" ] || fail "host database should hold the changed rows before restore"
printf 'stale wal\n' > "$HOST_DB-wal"
printf 'stale shm\n' > "$HOST_DB-shm"

HOST_OUTPUT="$SCRATCH/host-restore-output.txt"
if ! PATH="$BIN_DIR:$PATH" \
  DATABASE_URL="$HOST_DB" \
  BACKUP_DIR="$HOST_DIR/backups" \
  DOCKER_LOG="$HOST_DOCKER_LOG" \
  bash "$RESTORE_SCRIPT" --yes "$ROUND_TRIP_BACKUP" > "$HOST_OUTPUT" 2>&1; then
  fail "host restore should succeed; output: $(<"$HOST_OUTPUT")"
fi
[ ! -e "$HOST_DB-wal" ] || fail "host restore should remove the -wal sidecar"
[ ! -e "$HOST_DB-shm" ] || fail "host restore should remove the -shm sidecar"
HOST_TITLES=$(titles "$HOST_DB")
[ "$HOST_TITLES" = "Alpha,Bravo,Charlie" ] || fail "host restore should bring back the original rows, got: $HOST_TITLES"
HOST_SAFETY=("$HOST_DB".pre-restore.*)
[ "${#HOST_SAFETY[@]}" -eq 1 ] || fail "host restore should leave one safety copy, found ${#HOST_SAFETY[@]}"
[ "$(titles "${HOST_SAFETY[0]}")" = "Alpha,Charlie,Delta" ] || fail "host safety copy should hold the pre-restore rows"
[ ! -s "$HOST_DOCKER_LOG" ] || fail "host mode should not invoke docker: $(<"$HOST_DOCKER_LOG")"
pass "host mode round trip restores the original rows and removes -wal/-shm"

# Host mode keeps the interactive confirmation.
node -e '
const Database = require("better-sqlite3");
const database = new Database(process.argv[1]);
database.prepare("INSERT INTO games (title) VALUES (?)").run("Echo");
database.close();
' "$HOST_DB"
CANCEL_OUTPUT="$SCRATCH/host-cancel-output.txt"
if ! printf 'n' | PATH="$BIN_DIR:$PATH" \
  DATABASE_URL="$HOST_DB" \
  BACKUP_DIR="$HOST_DIR/backups" \
  DOCKER_LOG="$HOST_DOCKER_LOG" \
  bash "$RESTORE_SCRIPT" "$ROUND_TRIP_BACKUP" > "$CANCEL_OUTPUT" 2>&1; then
  fail "cancelled host restore should exit 0; output: $(<"$CANCEL_OUTPUT")"
fi
[[ "$(<"$CANCEL_OUTPUT")" == *"Restore cancelled."* ]] || fail "cancelled host restore should say so; output: $(<"$CANCEL_OUTPUT")"
[ "$(titles "$HOST_DB")" = "Alpha,Bravo,Charlie,Echo" ] || fail "cancelled host restore should leave the database unchanged"
pass "host mode without --yes asks and a no leaves the database unchanged"

# A backup that fails its integrity check is refused.
CORRUPT_BACKUP="$SCRATCH/hoard_corrupt.db"
printf 'not a sqlite database\n' > "$CORRUPT_BACKUP"
CORRUPT_OUTPUT="$SCRATCH/host-corrupt-output.txt"
BEFORE_CORRUPT=$(snapshot "$HOST_DIR")
if PATH="$BIN_DIR:$PATH" \
  DATABASE_URL="$HOST_DB" \
  BACKUP_DIR="$HOST_DIR/backups" \
  DOCKER_LOG="$HOST_DOCKER_LOG" \
  bash "$RESTORE_SCRIPT" --yes "$CORRUPT_BACKUP" > "$CORRUPT_OUTPUT" 2>&1; then
  fail "corrupt backup restore should fail"
fi
[[ "$(<"$CORRUPT_OUTPUT")" == *"Backup integrity check FAILED"* ]] || fail "corrupt backup should report the integrity failure; output: $(<"$CORRUPT_OUTPUT")"
[ "$(snapshot "$HOST_DIR")" = "$BEFORE_CORRUPT" ] || fail "corrupt backup restore should change nothing"
pass "a backup that fails its integrity check is refused with nothing changed"

# ---------------------------------------------------------------------------
# Container mode against the docker shim.
# ---------------------------------------------------------------------------

# Prepares a container case: a volume holding the current database
# (Foxtrot, Golf) with stale sidecars, an empty host backup directory, and an
# empty docker log. Sets CASE_DIR, VOLUME, CASE_BACKUPS, CASE_LOG, CASE_STATE.
setup_container_case() {
  CASE_DIR="$SCRATCH/$1"
  VOLUME="$CASE_DIR/volume"
  CASE_BACKUPS="$CASE_DIR/backups"
  CASE_LOG="$CASE_DIR/docker.log"
  CASE_STATE="$CASE_DIR/state"
  mkdir -p "$VOLUME" "$CASE_STATE"
  create_db "$VOLUME/hoard.db" Foxtrot Golf
  printf 'current wal\n' > "$VOLUME/hoard.db-wal"
  printf 'current shm\n' > "$VOLUME/hoard.db-shm"
  : > "$CASE_LOG"
}

# Runs restore.sh in container mode for the current case. Extra environment
# assignments come first, as NAME=value arguments.
run_container_restore() {
  local output=$1
  shift
  env PATH="$BIN_DIR:$PATH" \
    DATABASE_URL="$CASE_DIR/no-host-database.db" \
    BACKUP_DIR="$CASE_BACKUPS" \
    DOCKER_LOG="$CASE_LOG" \
    STUB_CONTAINER_NAME=hoard_app \
    STUB_VOLUME="$VOLUME" \
    STUB_STATE_DIR="$CASE_STATE" \
    "$@" \
    bash "$RESTORE_SCRIPT" --yes "$ROUND_TRIP_BACKUP" > "$output" 2>&1
}

assert_untouched() {
  local description=$1
  [ "$(snapshot "$VOLUME")" = "$PRISTINE_VOLUME" ] || fail "$description should leave the container volume unchanged"
  [ ! -e "$CASE_DIR/no-host-database.db" ] || fail "$description should not create the host DATABASE_URL file"
}

# Running container: refused, nothing changed.
setup_container_case container-running
PRISTINE_VOLUME=$(snapshot "$VOLUME")
RUNNING_OUTPUT="$CASE_DIR/output.txt"
if run_container_restore "$RUNNING_OUTPUT" STUB_RUNNING=true; then
  fail "restore into a running container should fail"
fi
RUNNING_MESSAGE=$(<"$RUNNING_OUTPUT")
[[ "$RUNNING_MESSAGE" == *"Container hoard_app is running; nothing was restored"* ]] ||
  fail "running container should be refused by name; output: $RUNNING_MESSAGE"
[[ "$RUNNING_MESSAGE" == *"Stop it first: docker stop hoard_app"* ]] ||
  fail "running-container refusal should say how to stop it; output: $RUNNING_MESSAGE"
assert_untouched "running-container refusal"
[ -z "$(snapshot "$CASE_BACKUPS")" ] || fail "running-container refusal should write no safety copy"
RUNNING_CALLS=$(<"$CASE_LOG")
[[ "$RUNNING_CALLS" != *"cp "* && "$RUNNING_CALLS" != *"run "* ]] ||
  fail "running-container refusal should make no docker cp or run call; calls: $RUNNING_CALLS"
pass "a running container is refused with nothing changed"

# Unreachable container: refused, nothing changed.
setup_container_case container-missing
PRISTINE_VOLUME=$(snapshot "$VOLUME")
MISSING_OUTPUT="$CASE_DIR/output.txt"
if run_container_restore "$MISSING_OUTPUT" STUB_RUNNING=false STUB_CONTAINER_AVAILABLE=0; then
  fail "restore with no host database and no container should fail"
fi
[[ "$(<"$MISSING_OUTPUT")" == *"Database not found at: $CASE_DIR/no-host-database.db; container not reachable: hoard_app"* ]] ||
  fail "unreachable container should name the host path and container; output: $(<"$MISSING_OUTPUT")"
assert_untouched "unreachable-container refusal"
[ -z "$(snapshot "$CASE_BACKUPS")" ] || fail "unreachable-container refusal should write no safety copy"
pass "an unreachable container is refused with nothing changed"

# Stopped container: restored, verified, safety copy taken, sidecars removed.
setup_container_case container-stopped
PRISTINE_VOLUME=$(snapshot "$VOLUME")
cp "$VOLUME/hoard.db" "$CASE_DIR/pristine.db"
cp "$VOLUME/hoard.db-wal" "$CASE_DIR/pristine.db-wal"
STOPPED_OUTPUT="$CASE_DIR/output.txt"
if ! run_container_restore "$STOPPED_OUTPUT" STUB_RUNNING=false; then
  fail "restore into a stopped container should succeed; output: $(<"$STOPPED_OUTPUT")"
fi
STOPPED_MESSAGE=$(<"$STOPPED_OUTPUT")
[ ! -e "$CASE_DIR/no-host-database.db" ] || fail "container restore should not write the host DATABASE_URL path"
VOLUME_FILES=$(ls -A "$VOLUME")
[ "$VOLUME_FILES" = "hoard.db" ] || fail "volume should hold only hoard.db after restore (no -wal/-shm or staging files), got: $VOLUME_FILES"
cmp -s "$VOLUME/hoard.db" "$ROUND_TRIP_BACKUP" || fail "volume database should be byte-identical to the backup"
VOLUME_TITLES=$(titles "$VOLUME/hoard.db")
[ "$VOLUME_TITLES" = "Alpha,Bravo,Charlie" ] || fail "container restore should bring back the backup rows, got: $VOLUME_TITLES"
[[ "$STOPPED_MESSAGE" == *"Copied backup matches the source:"* ]] ||
  fail "container restore should report the size and SHA-256 match; output: $STOPPED_MESSAGE"
SAFETY_COPIES=("$CASE_BACKUPS"/hoard_pre-restore_*.db)
[ "${#SAFETY_COPIES[@]}" -eq 1 ] || fail "container restore should leave one safety copy, found ${#SAFETY_COPIES[@]}"
cmp -s "${SAFETY_COPIES[0]}" "$CASE_DIR/pristine.db" || fail "safety copy should match the pre-restore container database"
cmp -s "${SAFETY_COPIES[0]}-wal" "$CASE_DIR/pristine.db-wal" || fail "safety copy should include the pre-restore -wal"
[ "$(titles "${SAFETY_COPIES[0]}")" = "Foxtrot,Golf" ] || fail "safety copy should hold the pre-restore rows"
STOPPED_CALLS=$(<"$CASE_LOG")
[[ "$STOPPED_CALLS" == *"inspect --format {{.State.Running}} hoard_app"* ]] ||
  fail "container restore should check the default container hoard_app; calls: $STOPPED_CALLS"
[[ "$STOPPED_CALLS" == *"run --rm --pull=never"*"--volumes-from hoard_app"*"sha256:stubimage"* ]] ||
  fail "container restore should use throwaway helpers from the app image without pulling; calls: $STOPPED_CALLS"
pass "a stopped container gets the restore, a checksum match and a safety copy"

# A copy that does not match the source is refused, nothing changed.
setup_container_case container-altered
PRISTINE_VOLUME=$(snapshot "$VOLUME")
ALTERED_OUTPUT="$CASE_DIR/output.txt"
if run_container_restore "$ALTERED_OUTPUT" STUB_RUNNING=false STUB_ALTER_COPY=1; then
  fail "restore whose copy does not match the source should fail"
fi
[[ "$(<"$ALTERED_OUTPUT")" == *"Copied backup does not match the source backup (size or SHA-256); nothing was restored"* ]] ||
  fail "altered copy should report the mismatch; output: $(<"$ALTERED_OUTPUT")"
assert_untouched "checksum-mismatch refusal"
pass "a copy that does not match the source is refused with the volume unchanged"

# The container is started between the first check and the swap.
setup_container_case container-started
PRISTINE_VOLUME=$(snapshot "$VOLUME")
STARTED_OUTPUT="$CASE_DIR/output.txt"
if run_container_restore "$STARTED_OUTPUT" STUB_RUNNING=false STUB_RUNNING_AFTER_CALLS=1; then
  fail "restore should fail when the container starts before the swap"
fi
[[ "$(<"$STARTED_OUTPUT")" == *"Container hoard_app started during the restore; nothing was restored"* ]] ||
  fail "container started mid-restore should be reported; output: $(<"$STARTED_OUTPUT")"
assert_untouched "container-started refusal"
pass "a container started during the restore stops it with the volume unchanged"

pass "$CASES restore script cases"
