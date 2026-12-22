#!/bin/bash
# Round-trip tests for scripts/restore.sh, host mode and container mode.
# Docker is replaced by a shim: no real Docker, container or volume is used.

set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
BACKUP_SCRIPT="$ROOT/scripts/backup.sh"
RESTORE_SCRIPT="$ROOT/scripts/restore.sh"
TMP_ROOT="${TMPDIR:-/tmp}"
SCRATCH=$(mktemp -d "${TMP_ROOT%/}/hoard-restore-test.XXXXXX")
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

# Writes the files a WAL-mode database leaves when its process stops without
# closing it: <path> holds the rows in the comma list $2, and <path>-wal holds
# the committed rows in the comma list $3, which are not in <path> itself.
create_wal_db() {
  node -e '
const Database = require("better-sqlite3");
const fs = require("fs");
const os = require("os");
const path = require("path");
const [target, checkpointed, walOnly] = process.argv.slice(1);
const work = fs.mkdtempSync(path.join(os.tmpdir(), "hoard-wal-fixture-"));
const live = path.join(work, "live.db");
const database = new Database(live);
database.pragma("journal_mode = WAL");
database.exec("CREATE TABLE games (id INTEGER PRIMARY KEY, title TEXT NOT NULL)");
const insert = database.prepare("INSERT INTO games (title) VALUES (?)");
for (const title of checkpointed.split(",")) insert.run(title);
database.pragma("wal_checkpoint(TRUNCATE)");
database.pragma("wal_autocheckpoint = 0");
for (const title of walOnly.split(",")) insert.run(title);
for (const suffix of ["", "-wal", "-shm"]) fs.copyFileSync(`${live}${suffix}`, `${target}${suffix}`);
database.close();
fs.rmSync(work, { recursive: true, force: true });
' "$1" "$2" "$3"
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
elif [[ "$statement" == "VACUUM INTO "* ]]; then
  destination=${statement#"VACUUM INTO '"}
  destination=${destination%"';"}
  destination=${destination//\'\'/\'}
  node -e '
const Database = require("better-sqlite3");
const source = new Database(process.argv[1], { readonly: true, fileMustExist: true });
source.prepare("VACUUM INTO ?").run(process.argv[2]);
source.close();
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

flip_last_byte() {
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
' "$1"
}

case "$1" in
  inspect)
    if [ -n "${STUB_INSPECT_WARNING:-}" ]; then
      printf '%s\n' "$STUB_INSPECT_WARNING" >&2
    fi
    if [ -n "${STUB_INSPECT_ERROR:-}" ] || [ "${STUB_INSPECT_EMPTY_ERROR:-0}" = "1" ]; then
      printf '%s\n' "${STUB_INSPECT_ERROR:-}" >&2
      exit 1
    fi
    if [ "${STUB_CONTAINER_AVAILABLE:-1}" != "1" ]; then
      printf 'Error: No such object: %s\n' "$STUB_CONTAINER_NAME" >&2
      exit 1
    fi
    [ "$2" = "--format" ] || exit 2
    [ "$4" = "$STUB_CONTAINER_NAME" ] || exit 1
    case "$3" in
      '{{.State.Running}}')
        calls=0
        [ -f "$STUB_STATE_DIR/running-calls" ] && calls=$(<"$STUB_STATE_DIR/running-calls")
        calls=$((calls + 1))
        printf '%s' "$calls" > "$STUB_STATE_DIR/running-calls"
        if [ "${STUB_INSPECT_FAIL_FIRST:-0}" = "1" ] && [ "$calls" -eq 1 ]; then
          printf 'stub: first running-state inspect failed\n' >&2
          exit 1
        fi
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
      if [ "${STUB_FAIL_COPY_OUT:-0}" = "1" ]; then
        printf 'stub: copy out of the container failed\n' >&2
        exit 1
      fi
      /bin/cp "$(map_path "${source#"$prefix"}")" "$destination"
      if [ "${STUB_ALTER_COPY_OUT:-0}" = "1" ]; then
        flip_last_byte "$destination"
      fi
    elif [[ "$destination" == "$prefix"* ]]; then
      target=$(map_path "${destination#"$prefix"}")
      /bin/cp "$source" "$target"
      if [ "${STUB_ALTER_COPY:-0}" = "1" ]; then
        flip_last_byte "$target"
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
    TMPDIR="$STUB_STATE_DIR" node "${mapped[@]}"
    if [[ "${mapped[1]}" == *"const [dir, name, snapshot]"* ]] &&
       [ "${STUB_FAIL_SNAPSHOT_AFTER_METADATA:-0}" = "1" ]; then
      printf 'stub: snapshot failed after valid metadata\n' >&2
      exit 1
    fi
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
  "$BASH" "$RESTORE_SCRIPT" --yes "$ROUND_TRIP_BACKUP" > "$HOST_OUTPUT" 2>&1; then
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
  "$BASH" "$RESTORE_SCRIPT" "$ROUND_TRIP_BACKUP" > "$CANCEL_OUTPUT" 2>&1; then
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
  "$BASH" "$RESTORE_SCRIPT" --yes "$CORRUPT_BACKUP" > "$CORRUPT_OUTPUT" 2>&1; then
  fail "corrupt backup restore should fail"
fi
[[ "$(<"$CORRUPT_OUTPUT")" == *"Backup integrity check FAILED"* ]] || fail "corrupt backup should report the integrity failure; output: $(<"$CORRUPT_OUTPUT")"
[ "$(snapshot "$HOST_DIR")" = "$BEFORE_CORRUPT" ] || fail "corrupt backup restore should change nothing"
pass "a backup that fails its integrity check is refused with nothing changed"

# A backup whose committed rows still sit in a sibling -wal is refused by name.
WAL_SOURCE_DIR="$SCRATCH/wal-source"
mkdir -p "$WAL_SOURCE_DIR"
WAL_SOURCE="$WAL_SOURCE_DIR/hoard_with_wal.db"
create_wal_db "$WAL_SOURCE" "India,Juliet" "Kilo"
WAL_SOURCE_OUTPUT="$SCRATCH/host-wal-source-output.txt"
BEFORE_WAL_SOURCE=$(snapshot "$HOST_DIR")
if PATH="$BIN_DIR:$PATH" \
  DATABASE_URL="$HOST_DB" \
  BACKUP_DIR="$HOST_DIR/backups" \
  DOCKER_LOG="$HOST_DOCKER_LOG" \
  "$BASH" "$RESTORE_SCRIPT" --yes "$WAL_SOURCE" > "$WAL_SOURCE_OUTPUT" 2>&1; then
  fail "a backup with an unmerged -wal should be refused"
fi
[[ "$(<"$WAL_SOURCE_OUTPUT")" == *"Backup has an unmerged write-ahead log: $WAL_SOURCE-wal; nothing was restored"* ]] ||
  fail "a backup with an unmerged -wal should be refused by name; output: $(<"$WAL_SOURCE_OUTPUT")"
[ "$(snapshot "$HOST_DIR")" = "$BEFORE_WAL_SOURCE" ] || fail "a refused backup with an unmerged -wal should change nothing"
pass "a backup with an unmerged -wal is refused with nothing changed"

# Host safety snapshots must include rows committed only in the live WAL.
REAL_SQLITE=$(command -v sqlite3) || fail "real sqlite3 is absent: apostrophe-path safety snapshot cannot be tested"
REAL_SQLITE_BIN="$SCRATCH/real-sqlite-bin"
mkdir -p "$REAL_SQLITE_BIN"
ln -s "$REAL_SQLITE" "$REAL_SQLITE_BIN/sqlite3"
HOST_WAL_DB="$HOST_DIR/data/hoard's-wal.db"
create_wal_db "$HOST_WAL_DB" "November,Oscar" "Papa"
cp "$HOST_WAL_DB" "$HOST_DIR/main-file-only.db"
[ "$(titles "$HOST_DIR/main-file-only.db")" = "November,Oscar" ] || fail "fixture: host main file should omit the WAL-only row"
HOST_WAL_OUTPUT="$SCRATCH/host-wal-output.txt"
if ! PATH="$REAL_SQLITE_BIN:$BIN_DIR:$PATH" DATABASE_URL="$HOST_WAL_DB" \
  "$BASH" "$RESTORE_SCRIPT" --yes "$ROUND_TRIP_BACKUP" > "$HOST_WAL_OUTPUT" 2>&1; then
  fail "real sqlite3 apostrophe-path restore with committed WAL rows should succeed; output: $(<"$HOST_WAL_OUTPUT")"
fi
HOST_WAL_SAFETY=("$HOST_WAL_DB".pre-restore.*)
[ "${#HOST_WAL_SAFETY[@]}" -eq 1 ] || fail "host WAL restore should leave one safety snapshot"
[ -f "${HOST_WAL_SAFETY[0]}" ] || fail "real sqlite3 safety snapshot must exist at the exact apostrophe path: ${HOST_WAL_SAFETY[0]}"
[ ! -e "${HOST_WAL_SAFETY[0]}-wal" ] && [ ! -e "${HOST_WAL_SAFETY[0]}-shm" ] ||
  fail "host WAL safety snapshot should be self-contained"
[ "$(titles "${HOST_WAL_SAFETY[0]}")" = "November,Oscar,Papa" ] ||
  fail "host safety snapshot should include committed WAL-only rows"
[ ! -e "$HOST_WAL_DB-wal" ] && [ ! -e "$HOST_WAL_DB-shm" ] || fail "host WAL restore should remove live sidecars"
[ "$(titles "$HOST_WAL_DB")" = "Alpha,Bravo,Charlie" ] || fail "host WAL restore should install backup rows"
pass "real sqlite3 apostrophe-path safety snapshot folds committed WAL-only rows into one file (bash $BASH_VERSION)"

# Restricted PATHs model a host with no Docker, or with no SQLite CLI.
NO_DOCKER_BIN="$SCRATCH/no-docker-bin"
NO_SQLITE_BIN="$SCRATCH/no-sqlite-bin"
mkdir -p "$NO_DOCKER_BIN" "$NO_SQLITE_BIN"
for tool in bash cp date dirname node rm; do
  ln -s "$(command -v "$tool")" "$NO_DOCKER_BIN/$tool"
  ln -s "$(command -v "$tool")" "$NO_SQLITE_BIN/$tool"
done
ln -s "$BIN_DIR/sqlite3" "$NO_DOCKER_BIN/sqlite3"
NO_DOCKER_DB="$HOST_DIR/data/recovered.db"
NO_DOCKER_OUTPUT="$SCRATCH/no-docker-output.txt"
if ! PATH="$NO_DOCKER_BIN" DATABASE_URL="$NO_DOCKER_DB" \
  "$BASH" "$RESTORE_SCRIPT" --yes "$ROUND_TRIP_BACKUP" > "$NO_DOCKER_OUTPUT" 2>&1; then
  fail "missing host database should restore when docker is absent; output: $(<"$NO_DOCKER_OUTPUT")"
fi
cmp -s "$NO_DOCKER_DB" "$ROUND_TRIP_BACKUP" || fail "docker-absent recovery should install the backup at DATABASE_URL"
pass "missing host database with an existing parent restores when docker is absent"

NO_SQLITE_DB="$HOST_DIR/data/no-sqlite.db"
create_wal_db "$NO_SQLITE_DB" "Quebec,Romeo" "Sierra"
NO_SQLITE_OUTPUT="$SCRATCH/no-sqlite-output.txt"
BEFORE_NO_SQLITE=$(snapshot "$HOST_DIR")
if PATH="$NO_SQLITE_BIN" DATABASE_URL="$NO_SQLITE_DB" \
  "$BASH" "$RESTORE_SCRIPT" --yes "$ROUND_TRIP_BACKUP" > "$NO_SQLITE_OUTPUT" 2>&1; then
  fail "host safety snapshot without sqlite3 should refuse"
fi
[[ "$(<"$NO_SQLITE_OUTPUT")" == *"Cannot take a self-contained host safety copy without sqlite3; nothing was restored"* ]] ||
  fail "missing host safety snapshot tool should be refused by name; output: $(<"$NO_SQLITE_OUTPUT")"
[ "$(snapshot "$HOST_DIR")" = "$BEFORE_NO_SQLITE" ] || fail "missing host safety snapshot tool should preserve the database and WAL"
pass "host restore without a WAL-aware safety tool refuses with nothing changed"

UNREADABLE_HOST_DB="$HOST_DIR/data/unreadable.db"
printf 'not a sqlite database\n' > "$UNREADABLE_HOST_DB"
HOST_SNAPSHOT_FAILURE_OUTPUT="$SCRATCH/host-snapshot-failure-output.txt"
if PATH="$BIN_DIR:$PATH" DATABASE_URL="$UNREADABLE_HOST_DB" \
  "$BASH" "$RESTORE_SCRIPT" --yes "$ROUND_TRIP_BACKUP" > "$HOST_SNAPSHOT_FAILURE_OUTPUT" 2>&1; then
  fail "failed host safety snapshot should refuse"
fi
[[ "$(<"$HOST_SNAPSHOT_FAILURE_OUTPUT")" == *"Could not take a self-contained host safety copy; nothing was restored"* ]] ||
  fail "failed host safety snapshot should be refused by name; output: $(<"$HOST_SNAPSHOT_FAILURE_OUTPUT")"
[ "$(<"$UNREADABLE_HOST_DB")" = "not a sqlite database" ] || fail "failed host snapshot should leave the current database unchanged"
pass "failed host safety snapshot refuses before replacing the current database"

# ---------------------------------------------------------------------------
# Container mode against the docker shim.
# ---------------------------------------------------------------------------

# Prepares a container case: a volume holding the current database as a
# stopped app leaves it (Foxtrot, Golf in hoard.db; Hotel committed but only in
# hoard.db-wal; plus hoard.db-shm), an empty host backup directory, and an
# empty docker log. Sets CASE_DIR, VOLUME, CASE_BACKUPS, CASE_LOG, CASE_STATE
# and CASE_SOURCE (the backup to restore, ROUND_TRIP_BACKUP by default).
setup_container_case() {
  CASE_DIR="$SCRATCH/$1"
  VOLUME="$CASE_DIR/volume"
  CASE_BACKUPS="$CASE_DIR/backups"
  CASE_LOG="$CASE_DIR/docker.log"
  CASE_STATE="$CASE_DIR/state"
  CASE_SOURCE="$ROUND_TRIP_BACKUP"
  mkdir -p "$VOLUME" "$CASE_STATE"
  create_wal_db "$VOLUME/hoard.db" "Foxtrot,Golf" "Hotel"
  : > "$CASE_LOG"
}

# Runs restore.sh for the current case with no host database file, so a
# reachable container selects container mode. Extra environment assignments
# come after the defaults, as NAME=value arguments, and override them.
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
    "$BASH" "$RESTORE_SCRIPT" --yes "$CASE_SOURCE" > "$output" 2>&1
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

# Only a confirmed missing container permits host recovery when Docker exists.
setup_container_case host-missing
PRISTINE_VOLUME=$(snapshot "$VOLUME")
MISSING_OUTPUT="$CASE_DIR/output.txt"
if ! run_container_restore "$MISSING_OUTPUT" STUB_RUNNING=false STUB_CONTAINER_AVAILABLE=0; then
  fail "restore with no host database and no container should restore to DATABASE_URL; output: $(<"$MISSING_OUTPUT")"
fi
[[ "$(<"$MISSING_OUTPUT")" == *"No database at $CASE_DIR/no-host-database.db; restoring to $CASE_DIR/no-host-database.db on this host"* ]] ||
  fail "host restore into a missing file should say so; output: $(<"$MISSING_OUTPUT")"
cmp -s "$CASE_DIR/no-host-database.db" "$ROUND_TRIP_BACKUP" || fail "missing host database should be restored from the backup"
[ "$(titles "$CASE_DIR/no-host-database.db")" = "Alpha,Bravo,Charlie" ] || fail "restored host database should hold the backup rows"
[ "$(snapshot "$VOLUME")" = "$PRISTINE_VOLUME" ] || fail "host restore should leave the container volume unchanged"
[ -z "$(snapshot "$CASE_BACKUPS")" ] || fail "host restore into a missing file should write nothing to BACKUP_DIR"
MISSING_CALLS=$(<"$CASE_LOG")
[[ "$MISSING_CALLS" != *"cp "* && "$MISSING_CALLS" != *"run "* ]] ||
  fail "host restore into a missing file should make no docker cp or run call; calls: $MISSING_CALLS"
pass "with no host database and no container the backup is restored to DATABASE_URL"

setup_container_case host-no-such-container
NO_SUCH_CONTAINER_OUTPUT="$CASE_DIR/output.txt"
if ! run_container_restore "$NO_SUCH_CONTAINER_OUTPUT" \
  STUB_INSPECT_ERROR="Error response from daemon: No such container: hoard_app"; then
  fail "confirmed no-such-container should permit host recovery; output: $(<"$NO_SUCH_CONTAINER_OUTPUT")"
fi
cmp -s "$CASE_DIR/no-host-database.db" "$ROUND_TRIP_BACKUP" || fail "confirmed no-such-container recovery should install the backup"
pass "Docker no-such-container response permits host recovery"

for inspect_error in "Cannot connect to the Docker daemon" "permission denied while connecting to the Docker daemon socket" "unexpected inspect error"; do
  setup_container_case "inspect-error-$CASES"
  PRISTINE_VOLUME=$(snapshot "$VOLUME")
  INSPECT_ERROR_OUTPUT="$CASE_DIR/output.txt"
  if run_container_restore "$INSPECT_ERROR_OUTPUT" STUB_INSPECT_ERROR="$inspect_error"; then
    fail "docker inspect failure must not fall back to host mode: $inspect_error"
  fi
  [[ "$(<"$INSPECT_ERROR_OUTPUT")" == *"Could not inspect container hoard_app; nothing was restored: $inspect_error"* ]] ||
    fail "docker inspect failure should be refused by name; output: $(<"$INSPECT_ERROR_OUTPUT")"
  assert_untouched "inspect-error refusal"
  [ -z "$(snapshot "$CASE_BACKUPS")" ] || fail "inspect-error refusal should write no safety copy"
  pass "docker inspect error refuses with nothing changed: $inspect_error"
done

# Restore must not need a host temporary file, even when mktemp ignores TMPDIR.
NO_TEMP_BIN="$SCRATCH/no-temp-bin"
NO_TEMP_DIR="$SCRATCH/unwritable-temp"
mkdir -p "$NO_TEMP_BIN" "$NO_TEMP_DIR"
chmod 500 "$NO_TEMP_DIR"
[ ! -w "$NO_TEMP_DIR" ] || fail "fixture: host TMPDIR must be unwritable"
cat > "$NO_TEMP_BIN/mktemp" <<'MKTEMP_STUB'
#!/bin/bash
printf 'stub: mktemp cannot create a temporary file\n' >&2
exit 1
MKTEMP_STUB
chmod +x "$NO_TEMP_BIN/mktemp"
for temp_case in stopped running inspect-error no-such-container; do
  setup_container_case "no-temp-$temp_case"
  PRISTINE_VOLUME=$(snapshot "$VOLUME")
  NO_TEMP_OUTPUT="$CASE_DIR/output.txt"
  TEMP_SETTINGS=(STUB_RUNNING=false)
  case "$temp_case" in
    running) TEMP_SETTINGS=(STUB_RUNNING=true) ;;
    inspect-error) TEMP_SETTINGS=(STUB_INSPECT_ERROR="stub: inspect permission denied") ;;
    no-such-container) TEMP_SETTINGS=(STUB_INSPECT_ERROR="Error: No such container: hoard_app") ;;
  esac
  if run_container_restore "$NO_TEMP_OUTPUT" \
    PATH="$NO_TEMP_BIN:$BIN_DIR:$PATH" TMPDIR="$NO_TEMP_DIR" "${TEMP_SETTINGS[@]}"; then
    case "$temp_case" in
      stopped)
        cmp -s "$VOLUME/hoard.db" "$ROUND_TRIP_BACKUP" || fail "no-temp stopped restore should install backup bytes"
        [ "$(titles "$VOLUME/hoard.db")" = "Alpha,Bravo,Charlie" ] || fail "no-temp stopped restore should install backup rows"
        [ ! -e "$CASE_DIR/no-host-database.db" ] || fail "no-temp stopped restore should not create a host database"
        ;;
      no-such-container)
        cmp -s "$CASE_DIR/no-host-database.db" "$ROUND_TRIP_BACKUP" || fail "no-temp missing-container recovery should install backup bytes"
        [ "$(titles "$CASE_DIR/no-host-database.db")" = "Alpha,Bravo,Charlie" ] || fail "no-temp host recovery should install backup rows"
        [ "$(snapshot "$VOLUME")" = "$PRISTINE_VOLUME" ] || fail "no-temp host recovery should preserve the volume"
        [ -z "$(snapshot "$CASE_BACKUPS")" ] || fail "no-temp host recovery should leave the backup folder unchanged"
        ;;
      *) fail "no-temp $temp_case should refuse the restore" ;;
    esac
  else
    NO_TEMP_STATUS=$?
    [ "$NO_TEMP_STATUS" -eq 1 ] || fail "no-temp refusal should exit 1, got: $NO_TEMP_STATUS"
    case "$temp_case" in
      running) EXPECTED_TEMP_MESSAGE="Container hoard_app is running; nothing was restored" ;;
      inspect-error) EXPECTED_TEMP_MESSAGE="Could not inspect container hoard_app; nothing was restored: stub: inspect permission denied" ;;
      *) fail "no-temp $temp_case should restore normally; output: $(<"$NO_TEMP_OUTPUT")" ;;
    esac
    [[ "$(<"$NO_TEMP_OUTPUT")" == *"$EXPECTED_TEMP_MESSAGE"* ]] ||
      fail "no-temp $temp_case should retain its refusal text; output: $(<"$NO_TEMP_OUTPUT")"
    assert_untouched "no-temp $temp_case refusal"
    [ -z "$(snapshot "$CASE_BACKUPS")" ] || fail "no-temp refusal should leave the backup folder unchanged"
  fi
  pass "failing mktemp and unwritable TMPDIR preserve $temp_case behavior"
done

# A successful retry cannot prove that the first failure meant "not found".
for retry_state in false true; do
  for retry_warning in "" "Error: No such container: hoard_app"; do
    setup_container_case "inspect-retry-$CASES"
    PRISTINE_VOLUME=$(snapshot "$VOLUME")
    RETRY_OUTPUT="$CASE_DIR/output.txt"
    if run_container_restore "$RETRY_OUTPUT" STUB_INSPECT_FAIL_FIRST=1 \
      STUB_RUNNING="$retry_state" STUB_INSPECT_WARNING="$retry_warning"; then
      fail "successful inspect retry ($retry_state, $retry_warning) must refuse"
    else
      RETRY_STATUS=$?
    fi
    [ "$RETRY_STATUS" -eq 1 ] || fail "successful inspect retry should exit 1, got: $RETRY_STATUS"
    [[ "$(<"$RETRY_OUTPUT")" == *"Could not inspect container hoard_app; nothing was restored:"* ]] ||
      fail "successful inspect retry should refuse by name; output: $(<"$RETRY_OUTPUT")"
    [ "$(<"$CASE_STATE/running-calls")" = 2 ] || fail "successful inspect retry should make exactly two running-state calls"
    assert_untouched "successful inspect retry"
    [ -z "$(snapshot "$CASE_BACKUPS")" ] || fail "successful inspect retry should leave the backup folder unchanged"
    RETRY_CALLS=$(<"$CASE_LOG")
    [[ "$RETRY_CALLS" != *"cp "* && "$RETRY_CALLS" != *"run "* ]] ||
      fail "successful inspect retry should make no docker cp or run call; calls: $RETRY_CALLS"
    pass "successful inspect retry refuses running=$retry_state with stderr='$retry_warning' and nothing changed"
  done
done

for target_kind in directory fifo dangling-link; do
  setup_container_case "host-$target_kind"
  PRISTINE_VOLUME=$(snapshot "$VOLUME")
  INVALID_TARGET="$CASE_DIR/invalid-target"
  case "$target_kind" in
    directory) mkdir "$INVALID_TARGET"; printf 'keep\n' > "$INVALID_TARGET/sentinel" ;;
    fifo) mkfifo "$INVALID_TARGET" ;;
    dangling-link) ln -s "$CASE_DIR/missing-target" "$INVALID_TARGET" ;;
  esac
  INVALID_TARGET_OUTPUT="$CASE_DIR/output.txt"
  if run_container_restore "$INVALID_TARGET_OUTPUT" STUB_CONTAINER_AVAILABLE=0 DATABASE_URL="$INVALID_TARGET"; then
    fail "$target_kind DATABASE_URL target should refuse"
  fi
  [[ "$(<"$INVALID_TARGET_OUTPUT")" == *"Database target is not a regular file: $INVALID_TARGET; nothing was restored"* ]] ||
    fail "$target_kind target should be refused by name; output: $(<"$INVALID_TARGET_OUTPUT")"
  case "$target_kind" in
    directory)
      [ "$(ls -A "$INVALID_TARGET")" = "sentinel" ] || fail "directory refusal should not copy the backup into it"
      [ "$(<"$INVALID_TARGET/sentinel")" = "keep" ] || fail "directory refusal should preserve contents"
      ;;
    fifo) [ -p "$INVALID_TARGET" ] || fail "FIFO refusal should preserve the FIFO" ;;
    dangling-link) [ -L "$INVALID_TARGET" ] && [ ! -e "$CASE_DIR/missing-target" ] || fail "dangling-link refusal should preserve the link without creating its target" ;;
  esac
  assert_untouched "$target_kind target refusal"
  [ ! -s "$CASE_LOG" ] || fail "invalid host target should refuse before Docker is inspected"
  pass "$target_kind DATABASE_URL target refuses with nothing changed"
done

# The same, but the directory of DATABASE_URL is missing: refused, nothing changed.
setup_container_case host-missing-directory
PRISTINE_VOLUME=$(snapshot "$VOLUME")
NO_DIRECTORY_OUTPUT="$CASE_DIR/output.txt"
if run_container_restore "$NO_DIRECTORY_OUTPUT" STUB_RUNNING=false STUB_CONTAINER_AVAILABLE=0 \
  DATABASE_URL="$CASE_DIR/missing-directory/hoard.db"; then
  fail "restore into a missing directory should fail"
fi
[[ "$(<"$NO_DIRECTORY_OUTPUT")" == *"Database parent directory does not exist: $CASE_DIR/missing-directory; nothing was restored"* ]] ||
  fail "missing directory should be refused by name; output: $(<"$NO_DIRECTORY_OUTPUT")"
[ ! -e "$CASE_DIR/missing-directory" ] || fail "missing-directory refusal should create nothing"
assert_untouched "missing-directory refusal"
[ -z "$(snapshot "$CASE_BACKUPS")" ] || fail "missing-directory refusal should write no safety copy"
pass "with no host database, no container and no directory the restore is refused with nothing changed"

# Parent validation belongs to host mode, not container target selection.
for parent_state in present missing; do
  for running_state in false true; do
    setup_container_case "warning-$parent_state-$running_state"
    PRISTINE_VOLUME=$(snapshot "$VOLUME")
    TARGET="$CASE_DIR/no-host-database.db"
    if [ "$parent_state" = missing ]; then
      TARGET="$CASE_DIR/missing-directory/hoard.db"
    fi
    WARNING_OUTPUT="$CASE_DIR/output.txt"
    if run_container_restore "$WARNING_OUTPUT" STUB_RUNNING="$running_state" \
      STUB_INSPECT_WARNING="WARNING: Error loading config file" DATABASE_URL="$TARGET"; then
      [ "$running_state" = false ] || fail "inspect warning must not permit a running-container restore"
      cmp -s "$VOLUME/hoard.db" "$ROUND_TRIP_BACKUP" || fail "stopped container with inspect warning should hold the backup bytes"
      [ "$(titles "$VOLUME/hoard.db")" = "Alpha,Bravo,Charlie" ] || fail "stopped container with inspect warning should hold backup rows"
      WARNING_SAFETY=("$CASE_BACKUPS"/pre-restore_hoard_*.db)
      [ "${#WARNING_SAFETY[@]}" -eq 1 ] || fail "stopped container with inspect warning should retain a safety copy"
      [ "$(titles "${WARNING_SAFETY[0]}")" = "Foxtrot,Golf,Hotel" ] || fail "inspect warning safety copy should retain WAL-only rows"
    else
      [ "$running_state" = true ] || fail "stopped container with inspect warning should restore ($parent_state host parent); output: $(<"$WARNING_OUTPUT")"
      [[ "$(<"$WARNING_OUTPUT")" == *"Container hoard_app is running; nothing was restored"* ]] ||
        fail "inspect warning with $parent_state host parent should still refuse as running; output: $(<"$WARNING_OUTPUT")"
      assert_untouched "running-container inspect-warning refusal"
      [ -z "$(snapshot "$CASE_BACKUPS")" ] || fail "running-container inspect warning should write no safety copy"
    fi
    [ ! -e "$TARGET" ] || fail "container mode should not create the host database"
    [ ! -e "$CASE_DIR/missing-directory" ] || fail "container mode should not create the host parent"
    pass "inspect warning with $parent_state host parent preserves running=$running_state target selection"
  done
done

for docker_state in absent no-such-container; do
  setup_container_case "missing-parent-$docker_state"
  PRISTINE_VOLUME=$(snapshot "$VOLUME")
  RECOVERY_PATH="$BIN_DIR:$PATH"
  [ "$docker_state" != absent ] || RECOVERY_PATH="$NO_DOCKER_BIN"
  RECOVERY_OUTPUT="$CASE_DIR/output.txt"
  if run_container_restore "$RECOVERY_OUTPUT" PATH="$RECOVERY_PATH" \
    STUB_INSPECT_ERROR="Error: No such container: hoard_app" \
    DATABASE_URL="$CASE_DIR/missing-directory/hoard.db"; then
    fail "host recovery with $docker_state Docker and a missing parent should refuse"
  fi
  [[ "$(<"$RECOVERY_OUTPUT")" == *"Database parent directory does not exist: $CASE_DIR/missing-directory; nothing was restored"* ]] ||
    fail "host recovery with $docker_state Docker should name the missing parent; output: $(<"$RECOVERY_OUTPUT")"
  [ ! -e "$CASE_DIR/missing-directory" ] || fail "host recovery should not create the missing parent"
  assert_untouched "missing-parent host recovery refusal"
  [ -z "$(snapshot "$CASE_BACKUPS")" ] || fail "missing-parent host recovery should write no safety copy"
  pass "host recovery with $docker_state Docker refuses a missing parent with nothing changed"
done

# Stopped container: restored, verified, safety copy taken, sidecars removed.
setup_container_case container-stopped
# The fixture's Hotel row is committed only in the -wal.
cp "$VOLUME/hoard.db" "$CASE_DIR/main-file-only.db"
[ "$(titles "$CASE_DIR/main-file-only.db")" = "Foxtrot,Golf" ] || fail "fixture: hoard.db alone should hold Foxtrot,Golf"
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
SAFETY_COPIES=("$CASE_BACKUPS"/pre-restore_hoard_*.db)
[ "${#SAFETY_COPIES[@]}" -eq 1 ] || fail "container restore should leave one pre-restore_hoard_*.db safety copy, found ${#SAFETY_COPIES[@]}"
SAFETY_FILES=$(ls -A "$CASE_BACKUPS")
[ "$SAFETY_FILES" = "$(basename "${SAFETY_COPIES[0]}")" ] ||
  fail "safety copy should be one self-contained file with no -wal/-shm, got: $SAFETY_FILES"
RETAINED_NAMES=("$CASE_BACKUPS"/hoard_*.db)
[ "${#RETAINED_NAMES[@]}" -eq 0 ] || fail "safety copy name should not match hoard_*.db, found ${RETAINED_NAMES[*]}"
SAFETY_TITLES=$(titles "${SAFETY_COPIES[0]}")
[ "$SAFETY_TITLES" = "Foxtrot,Golf,Hotel" ] ||
  fail "safety copy should hold the pre-restore rows, including those only in the -wal, got: $SAFETY_TITLES"
STOPPED_CALLS=$(<"$CASE_LOG")
[[ "$STOPPED_CALLS" == *"inspect --format {{.State.Running}} hoard_app"* ]] ||
  fail "container restore should check the default container hoard_app; calls: $STOPPED_CALLS"
[[ "$STOPPED_CALLS" == *"run --rm --pull=never"*"--volumes-from hoard_app"*"sha256:stubimage"* ]] ||
  fail "container restore should use throwaway helpers from the app image without pulling; calls: $STOPPED_CALLS"
pass "a stopped container gets the restore, a checksum match and a safety copy"

# Rolling back to that safety copy brings back the rows that were only in the
# -wal. The host sqlite3 here (the stub) does not fold a -wal into a backup.
CASE_SOURCE="${SAFETY_COPIES[0]}"
CASE_BACKUPS="$CASE_DIR/rollback-backups"
ROLLBACK_OUTPUT="$CASE_DIR/rollback-output.txt"
if ! run_container_restore "$ROLLBACK_OUTPUT" STUB_RUNNING=false; then
  fail "rolling back to the safety copy should succeed; output: $(<"$ROLLBACK_OUTPUT")"
fi
cp "$VOLUME/hoard.db" "$CASE_DIR/rolled-back.db"
ROLLBACK_TITLES=$(titles "$CASE_DIR/rolled-back.db")
[ "$ROLLBACK_TITLES" = "Foxtrot,Golf,Hotel" ] ||
  fail "rolling back to the safety copy should bring back the rows that were only in the -wal, got: $ROLLBACK_TITLES"
pass "rolling back to the safety copy restores the rows that were only in the -wal"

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

# A safety copy that cannot be taken, cannot be copied out, or does not match
# its snapshot after the copy is refused, with the volume unchanged and no
# safety copy left in BACKUP_DIR.
setup_container_case container-unreadable
printf 'not a sqlite database\n' > "$VOLUME/hoard.db"
PRISTINE_VOLUME=$(snapshot "$VOLUME")
UNREADABLE_OUTPUT="$CASE_DIR/output.txt"
if run_container_restore "$UNREADABLE_OUTPUT" STUB_RUNNING=false; then
  fail "restore should fail when the current database cannot be snapshotted"
fi
[[ "$(<"$UNREADABLE_OUTPUT")" == *"Could not take a safety copy of the current database in hoard_app; nothing was restored"* ]] ||
  fail "failed snapshot should be refused by name; output: $(<"$UNREADABLE_OUTPUT")"
assert_untouched "failed-snapshot refusal"
[ -z "$(snapshot "$CASE_BACKUPS")" ] || fail "failed-snapshot refusal should leave no safety copy"
pass "a current database that cannot be snapshotted is refused with the volume unchanged"

setup_container_case container-snapshot-fails-after-metadata
PRISTINE_VOLUME=$(snapshot "$VOLUME")
SNAPSHOT_METADATA_OUTPUT="$CASE_DIR/output.txt"
if run_container_restore "$SNAPSHOT_METADATA_OUTPUT" STUB_RUNNING=false STUB_FAIL_SNAPSHOT_AFTER_METADATA=1; then
  fail "snapshot helper failing after valid metadata must stop the restore"
fi
[[ "$(<"$SNAPSHOT_METADATA_OUTPUT")" == *"Could not take a safety copy of the current database in hoard_app; nothing was restored"* ]] ||
  fail "snapshot failure after valid metadata should be refused by name; output: $(<"$SNAPSHOT_METADATA_OUTPUT")"
assert_untouched "snapshot failure after valid metadata"
[ -z "$(snapshot "$CASE_BACKUPS")" ] || fail "snapshot failure after valid metadata should leave no host safety copy"
pass "snapshot helper failure after valid metadata refuses with the volume unchanged"

setup_container_case container-copy-out-fails
PRISTINE_VOLUME=$(snapshot "$VOLUME")
COPY_OUT_OUTPUT="$CASE_DIR/output.txt"
if run_container_restore "$COPY_OUT_OUTPUT" STUB_RUNNING=false STUB_FAIL_COPY_OUT=1; then
  fail "restore should fail when the safety copy cannot be copied out"
fi
[[ "$(<"$COPY_OUT_OUTPUT")" == *"Could not copy the safety copy out of hoard_app; nothing was restored"* ]] ||
  fail "failed safety copy-out should be refused by name; output: $(<"$COPY_OUT_OUTPUT")"
assert_untouched "failed-copy-out refusal"
[ -z "$(snapshot "$CASE_BACKUPS")" ] || fail "failed-copy-out refusal should leave no safety copy"
pass "a safety copy that cannot be copied out is refused with the volume unchanged"

setup_container_case container-safety-altered
PRISTINE_VOLUME=$(snapshot "$VOLUME")
SAFETY_ALTERED_OUTPUT="$CASE_DIR/output.txt"
if run_container_restore "$SAFETY_ALTERED_OUTPUT" STUB_RUNNING=false STUB_ALTER_COPY_OUT=1; then
  fail "restore should fail when the safety copy does not match its snapshot"
fi
[[ "$(<"$SAFETY_ALTERED_OUTPUT")" == *"Safety copy on the host does not match the snapshot (size or SHA-256); nothing was restored"* ]] ||
  fail "altered safety copy should be refused by name; output: $(<"$SAFETY_ALTERED_OUTPUT")"
assert_untouched "altered-safety-copy refusal"
[ -z "$(snapshot "$CASE_BACKUPS")" ] || fail "altered-safety-copy refusal should leave no safety copy"
pass "a safety copy that does not match its snapshot is refused with the volume unchanged"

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
[ "$(<"$CASE_STATE/running-calls")" = 2 ] || fail "starts-before-swap case should reach the second running-state check"
[[ "$(<"$STARTED_OUTPUT")" == *"Copied backup matches the source:"* ]] ||
  fail "starts-before-swap case should stage and verify the backup before refusing"
pass "a container started during the restore stops it with the volume unchanged"

pass "$CASES restore script cases"
