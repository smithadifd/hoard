#!/bin/bash

set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
BACKUP_SCRIPT="$ROOT/scripts/backup.sh"
TMP_ROOT="${TMPDIR:-/tmp}"
SCRATCH=$(mktemp -d "${TMP_ROOT%/}/hoard-backup-test.XXXXXX")
BIN_DIR="$SCRATCH/bin"
mkdir -p "$BIN_DIR"
trap 'rm -r "$SCRATCH"' EXIT
NO_SQLITE_BIN="$SCRATCH/no-sqlite-bin"
NO_CHECKSUM_BIN="$SCRATCH/no-checksum-bin"
mkdir -p "$NO_SQLITE_BIN" "$NO_CHECKSUM_BIN"
shopt -s nullglob

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

pass() {
  printf 'PASS: %s\n' "$1"
}

create_fixture() {
  node -e '
const Database = require("better-sqlite3");
const database = new Database(process.argv[1]);
database.exec("CREATE TABLE games (id INTEGER PRIMARY KEY, title TEXT NOT NULL)");
const insert = database.prepare("INSERT INTO games (title) VALUES (?)");
for (const title of ["Alpha", "Bravo", "Charlie"]) insert.run(title);
database.close();
' "$1"
}

single_backup() {
  local backup_dir=$1
  local files=("$backup_dir"/hoard_*.db)
  if [ "${#files[@]}" -ne 1 ]; then
    fail "expected one backup in $backup_dir, found ${#files[@]}"
  fi
  printf '%s\n' "${files[0]}"
}
assert_no_backup() {
  local backup_dir=$1
  local description=$2
  local files=("$backup_dir"/hoard_*.db)
  if [ "${#files[@]}" -ne 0 ]; then
    fail "$description should leave no .db backup, found ${#files[@]}"
  fi
}

assert_backup() {
  local backup_file=$1
  local integrity
  local row_count
  integrity=$(node -e '
const Database = require("better-sqlite3");
const database = new Database(process.argv[1], { readonly: true, fileMustExist: true });
process.stdout.write(String(database.pragma("integrity_check", { simple: true })));
database.close();
' "$backup_file")
  [ "$integrity" = "ok" ] || fail "backup integrity should be ok, got: $integrity"

  row_count=$(node -e '
const Database = require("better-sqlite3");
const database = new Database(process.argv[1], { readonly: true, fileMustExist: true });
process.stdout.write(String(database.prepare("SELECT COUNT(*) FROM games").pluck().get()));
database.close();
' "$backup_file")
  [ "$row_count" = "3" ] || fail "backup row count should be 3, got: $row_count"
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

cat > "$BIN_DIR/docker" <<'DOCKER_STUB'
#!/bin/bash
set -euo pipefail

printf '%s\n' "$*" >> "$DOCKER_LOG"
case "$1" in
  inspect)
    if [ "${STUB_CONTAINER_AVAILABLE:-1}" = "1" ]; then
      printf 'true\n'
    else
      exit 1
    fi
    ;;
  exec)
    if [ "$3" = "node" ] && [ "$4" = "-e" ]; then
      if [[ "$5" == *"database.backup"* ]]; then
        if [ "${STUB_RAW_COPY:-0}" = "1" ]; then
          /bin/cp "$STUB_FIXTURE_DB" "$STUB_CONTAINER_BACKUP"
        else
          DATABASE_URL="$STUB_FIXTURE_DB" node -e "$5" "$STUB_CONTAINER_BACKUP"
        fi
      elif [[ "$5" == *"integrity_check"* ]]; then
        if [ "${STUB_CONTAINER_VERIFIER_AVAILABLE:-1}" != "1" ]; then
          printf 'in-container SQLite verifier unavailable\n' >&2
          exit 127
        fi
        node -e "$5" "$STUB_CONTAINER_BACKUP"
      else
        printf 'Unexpected docker node program\n' >&2
        exit 2
      fi
    elif [ "$3" = "rm" ]; then
      /bin/rm -f "$STUB_CONTAINER_BACKUP"
    else
      printf 'Unexpected docker exec command: %s\n' "$*" >&2
      exit 2
    fi
    ;;
  cp)
    /bin/cp "$STUB_CONTAINER_BACKUP" "$3"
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
' "$3"
    fi
    ;;
  *)
    printf 'Unexpected docker command: %s\n' "$*" >&2
    exit 2
    ;;
esac
DOCKER_STUB
chmod +x "$BIN_DIR/sqlite3" "$BIN_DIR/docker"
# cp is here so that a script which copies the database could do so.
for tool in bash cp cut date du find mkdir node rm wc; do
  tool_path=$(command -v "$tool") || fail "required test tool is unavailable: $tool"
  ln -s "$tool_path" "$NO_SQLITE_BIN/$tool"
  ln -s "$tool_path" "$NO_CHECKSUM_BIN/$tool"
done
ln -s "$BIN_DIR/docker" "$NO_SQLITE_BIN/docker"
ln -s "$BIN_DIR/docker" "$NO_CHECKSUM_BIN/docker"
if command -v sha256sum > /dev/null 2>&1; then
  CHECKSUM_TOOL="sha256sum"
elif command -v shasum > /dev/null 2>&1; then
  CHECKSUM_TOOL="shasum"
else
  fail "sha256sum or shasum is required to exercise the checksum fallback"
fi
ln -s "$(command -v "$CHECKSUM_TOOL")" "$NO_SQLITE_BIN/$CHECKSUM_TOOL"

cd "$ROOT"
FIXTURE_DB="$SCRATCH/container-fixture.db"
create_fixture "$FIXTURE_DB"

CONTAINER_BACKUPS="$SCRATCH/container-backups"
CONTAINER_LOG="$SCRATCH/container-docker.log"
CONTAINER_OUTPUT="$SCRATCH/container-output.txt"
if ! PATH="$BIN_DIR:$PATH" \
  DATABASE_URL="$SCRATCH/no-host-database.db" \
  HOARD_CONTAINER='' \
  BACKUP_RETENTION_DAYS=0 \
  DOCKER_LOG="$CONTAINER_LOG" \
  STUB_FIXTURE_DB="$FIXTURE_DB" \
  STUB_CONTAINER_BACKUP="$SCRATCH/container-copy.db" \
  bash "$BACKUP_SCRIPT" "$CONTAINER_BACKUPS" > "$CONTAINER_OUTPUT" 2>&1; then
  fail "container database case should succeed"
fi
CONTAINER_BACKUP=$(single_backup "$CONTAINER_BACKUPS")
assert_backup "$CONTAINER_BACKUP"
CONTAINER_CALLS=$(<"$CONTAINER_LOG")
[[ "$CONTAINER_CALLS" == *"inspect --format {{.State.Running}} hoard_app"* ]] ||
  fail "docker stub was not invoked with default container hoard_app"
pass "container-only database is backed up with the default container name"

HOST_BACKUPS="$SCRATCH/host-backups"
HOST_LOG="$SCRATCH/host-docker.log"
HOST_OUTPUT="$SCRATCH/host-output.txt"
: > "$HOST_LOG"
if ! PATH="$BIN_DIR:$PATH" \
  DATABASE_URL="$FIXTURE_DB" \
  HOARD_CONTAINER=unused_container \
  BACKUP_RETENTION_DAYS=0 \
  DOCKER_LOG="$HOST_LOG" \
  STUB_FIXTURE_DB="$FIXTURE_DB" \
  STUB_CONTAINER_BACKUP="$SCRATCH/unused-container-copy.db" \
  bash "$BACKUP_SCRIPT" "$HOST_BACKUPS" > "$HOST_OUTPUT" 2>&1; then
  fail "host database case should succeed"
fi
HOST_BACKUP=$(single_backup "$HOST_BACKUPS")
assert_backup "$HOST_BACKUP"
[ ! -s "$HOST_LOG" ] || fail "host database path should not invoke docker"
pass "host database path is backed up without Docker"

MISSING_OUTPUT="$SCRATCH/missing-output.txt"
if PATH="$BIN_DIR:$PATH" \
  DATABASE_URL="$SCRATCH/missing-host.db" \
  HOARD_CONTAINER=missing_app \
  BACKUP_RETENTION_DAYS=0 \
  DOCKER_LOG="$SCRATCH/missing-docker.log" \
  STUB_CONTAINER_AVAILABLE=0 \
  STUB_FIXTURE_DB="$FIXTURE_DB" \
  STUB_CONTAINER_BACKUP="$SCRATCH/missing-container-copy.db" \
  bash "$BACKUP_SCRIPT" "$SCRATCH/missing-backups" > "$MISSING_OUTPUT" 2>&1; then
  fail "missing host and container case should fail"
fi
MISSING_MESSAGE=$(<"$MISSING_OUTPUT")
[[ "$MISSING_MESSAGE" == *"Database not found at: $SCRATCH/missing-host.db; container not reachable: missing_app"* ]] ||
  fail "missing-source error should name the host path and container; output: $MISSING_MESSAGE"
pass "missing host database and container produce a clear error"

CORRUPT_DB="$SCRATCH/corrupt-container.db"
printf 'not a sqlite database\n' > "$CORRUPT_DB"
CORRUPT_OUTPUT="$SCRATCH/corrupt-output.txt"
if PATH="$BIN_DIR:$PATH" \
  DATABASE_URL="$SCRATCH/no-corrupt-host.db" \
  HOARD_CONTAINER=hoard_app \
  BACKUP_RETENTION_DAYS=0 \
  DOCKER_LOG="$SCRATCH/corrupt-docker.log" \
  STUB_FIXTURE_DB="$CORRUPT_DB" \
  STUB_CONTAINER_BACKUP="$SCRATCH/corrupt-container-copy.db" \
  STUB_RAW_COPY=1 \
  bash "$BACKUP_SCRIPT" "$SCRATCH/corrupt-backups" > "$CORRUPT_OUTPUT" 2>&1; then
  fail "corrupt container database should fail integrity validation"
fi
CORRUPT_MESSAGE=$(<"$CORRUPT_OUTPUT")
[[ "$CORRUPT_MESSAGE" == *"Integrity check FAILED:"* ]] ||
  fail "corrupt container database should report integrity failure; output: $CORRUPT_MESSAGE"
pass "corrupt copied database fails host integrity validation"

NO_SQLITE_VALID_BACKUPS="$SCRATCH/no-sqlite-valid-backups"
NO_SQLITE_VALID_OUTPUT="$SCRATCH/no-sqlite-valid-output.txt"
if ! PATH="$NO_SQLITE_BIN" \
  DATABASE_URL="$SCRATCH/no-sqlite-valid-host.db" \
  HOARD_CONTAINER=hoard_app \
  BACKUP_RETENTION_DAYS=0 \
  DOCKER_LOG="$SCRATCH/no-sqlite-valid-docker.log" \
  STUB_FIXTURE_DB="$FIXTURE_DB" \
  STUB_CONTAINER_BACKUP="$SCRATCH/no-sqlite-valid-container-copy.db" \
  bash "$BACKUP_SCRIPT" "$NO_SQLITE_VALID_BACKUPS" > "$NO_SQLITE_VALID_OUTPUT" 2>&1; then
  fail "valid container database should succeed without host sqlite3"
fi
NO_SQLITE_VALID_BACKUP=$(single_backup "$NO_SQLITE_VALID_BACKUPS")
assert_backup "$NO_SQLITE_VALID_BACKUP"
NO_SQLITE_VALID_MESSAGE=$(<"$NO_SQLITE_VALID_OUTPUT")
[[ "$NO_SQLITE_VALID_MESSAGE" == *"Integrity check passed in the container; copied file matches its size and SHA-256 checksum"* ]] ||
  fail "no-host-sqlite3 success should report fallback verification; output: $NO_SQLITE_VALID_MESSAGE"
pass "container backup is verified without host sqlite3"

NO_SQLITE_CORRUPT_BACKUPS="$SCRATCH/no-sqlite-corrupt-backups"
NO_SQLITE_CORRUPT_OUTPUT="$SCRATCH/no-sqlite-corrupt-output.txt"
if PATH="$NO_SQLITE_BIN" \
  DATABASE_URL="$SCRATCH/no-sqlite-corrupt-host.db" \
  HOARD_CONTAINER=hoard_app \
  BACKUP_RETENTION_DAYS=0 \
  DOCKER_LOG="$SCRATCH/no-sqlite-corrupt-docker.log" \
  STUB_FIXTURE_DB="$CORRUPT_DB" \
  STUB_CONTAINER_BACKUP="$SCRATCH/no-sqlite-corrupt-container-copy.db" \
  STUB_RAW_COPY=1 \
  bash "$BACKUP_SCRIPT" "$NO_SQLITE_CORRUPT_BACKUPS" > "$NO_SQLITE_CORRUPT_OUTPUT" 2>&1; then
  fail "corrupt container database should fail in-container integrity validation without host sqlite3"
fi
assert_no_backup "$NO_SQLITE_CORRUPT_BACKUPS" "failed in-container integrity validation"
NO_SQLITE_CORRUPT_MESSAGE=$(<"$NO_SQLITE_CORRUPT_OUTPUT")
[[ "$NO_SQLITE_CORRUPT_MESSAGE" == *"Container backup verification failed:"* ]] ||
  fail "corrupt in-container backup should report verification failure; output: $NO_SQLITE_CORRUPT_MESSAGE"
pass "corrupt container backup fails closed without host sqlite3"

ALTERED_COPY_BACKUPS="$SCRATCH/altered-copy-backups"
ALTERED_COPY_OUTPUT="$SCRATCH/altered-copy-output.txt"
if PATH="$NO_SQLITE_BIN" \
  DATABASE_URL="$SCRATCH/altered-copy-host.db" \
  HOARD_CONTAINER=hoard_app \
  BACKUP_RETENTION_DAYS=0 \
  DOCKER_LOG="$SCRATCH/altered-copy-docker.log" \
  STUB_FIXTURE_DB="$FIXTURE_DB" \
  STUB_CONTAINER_BACKUP="$SCRATCH/altered-copy-container.db" \
  STUB_ALTER_COPY=1 \
  bash "$BACKUP_SCRIPT" "$ALTERED_COPY_BACKUPS" > "$ALTERED_COPY_OUTPUT" 2>&1; then
  fail "copy-out mutation should fail byte-identity validation"
fi
assert_no_backup "$ALTERED_COPY_BACKUPS" "failed byte-identity validation"
ALTERED_COPY_MESSAGE=$(<"$ALTERED_COPY_OUTPUT")
[[ "$ALTERED_COPY_MESSAGE" == *"Copied container backup does not match the verified in-container file"* ]] ||
  fail "altered copy should report a byte-identity mismatch; output: $ALTERED_COPY_MESSAGE"
pass "copy-out mutation fails size and checksum validation"

NO_CONTAINER_VERIFIER_BACKUPS="$SCRATCH/no-container-verifier-backups"
NO_CONTAINER_VERIFIER_OUTPUT="$SCRATCH/no-container-verifier-output.txt"
if PATH="$NO_SQLITE_BIN" \
  DATABASE_URL="$SCRATCH/no-container-verifier-host.db" \
  HOARD_CONTAINER=hoard_app \
  BACKUP_RETENTION_DAYS=0 \
  DOCKER_LOG="$SCRATCH/no-container-verifier-docker.log" \
  STUB_FIXTURE_DB="$FIXTURE_DB" \
  STUB_CONTAINER_BACKUP="$SCRATCH/no-container-verifier-container.db" \
  STUB_CONTAINER_VERIFIER_AVAILABLE=0 \
  bash "$BACKUP_SCRIPT" "$NO_CONTAINER_VERIFIER_BACKUPS" > "$NO_CONTAINER_VERIFIER_OUTPUT" 2>&1; then
  fail "container backup should fail when its integrity verifier is unavailable"
fi
assert_no_backup "$NO_CONTAINER_VERIFIER_BACKUPS" "missing in-container verifier failure"
NO_CONTAINER_VERIFIER_MESSAGE=$(<"$NO_CONTAINER_VERIFIER_OUTPUT")
[[ "$NO_CONTAINER_VERIFIER_MESSAGE" == *"Container backup verification failed: in-container SQLite verifier unavailable"* ]] ||
  fail "missing in-container verifier should report a clear error; output: $NO_CONTAINER_VERIFIER_MESSAGE"
pass "container backup fails closed when its integrity verifier is unavailable"

# Hiding the tools by PATH does not hide a function or builtin of the shell, and
# backup.sh would rightly use one. Stop and name the shell if that happens. A
# stub that reports "unavailable" would not help: backup.sh asks `command -v`,
# which finds the stub.
no_verifier_case() {
  local supplied
  supplied=$(PATH="$NO_CHECKSUM_BIN" bash -c '
for tool in sqlite3 sha256sum shasum; do
  if command -v "$tool" > /dev/null 2>&1; then
    printf "%s supplies %s (%s)" "$BASH $BASH_VERSION" "$tool" "$(type -t "$tool")"
    exit 0
  fi
done')
  [ -z "$supplied" ] || fail "cannot test the missing-verifier refusal in this shell: $supplied"

  NO_VERIFIER_BACKUPS="$SCRATCH/no-verifier-backups"
  NO_VERIFIER_OUTPUT="$SCRATCH/no-verifier-output.txt"
  mkdir -p "$NO_VERIFIER_BACKUPS"
  printf 'retained backup\n' > "$NO_VERIFIER_BACKUPS/hoard_retained.db"
  touch -t 202001010000 "$NO_VERIFIER_BACKUPS/hoard_retained.db"
  if PATH="$NO_CHECKSUM_BIN" \
    DATABASE_URL="$SCRATCH/no-verifier-host.db" \
    HOARD_CONTAINER=hoard_app \
    BACKUP_RETENTION_DAYS=1 \
    DOCKER_LOG="$SCRATCH/no-verifier-docker.log" \
    STUB_FIXTURE_DB="$FIXTURE_DB" \
    STUB_CONTAINER_BACKUP="$SCRATCH/no-verifier-container.db" \
    bash "$BACKUP_SCRIPT" "$NO_VERIFIER_BACKUPS" > "$NO_VERIFIER_OUTPUT" 2>&1; then
    fail "container backup should fail when no complete verification path is available"
  fi
  [ -f "$NO_VERIFIER_BACKUPS/hoard_retained.db" ] ||
    fail "retention cleanup should not run after verification-path failure"
  NO_VERIFIER_MESSAGE=$(<"$NO_VERIFIER_OUTPUT")
  [[ "$NO_VERIFIER_MESSAGE" == *"Cannot verify container backup: sqlite3, sha256sum, and shasum are unavailable on the host"* ]] ||
    fail "missing verifier should report all unavailable host tools; output: $NO_VERIFIER_MESSAGE"
}
no_verifier_case
pass "container backup fails closed without a host byte-identity verifier"

# The same case in a shell that supplies the three tools itself.
SUPPLIED_OUTPUT="$SCRATCH/supplied-output.txt"
SUPPLIED_STATUS=0
(
  export STUB_SQLITE="$BIN_DIR/sqlite3"
  sqlite3() { "$STUB_SQLITE" "$@"; }
  sha256sum() { return 0; }
  shasum() { return 0; }
  export -f sqlite3 sha256sum shasum
  no_verifier_case
) > "$SUPPLIED_OUTPUT" 2>&1 || SUPPLIED_STATUS=$?
SUPPLIED_MESSAGE=$(<"$SUPPLIED_OUTPUT")
[ "$SUPPLIED_STATUS" = "1" ] ||
  fail "a shell that supplies the tools should stop the case, got status $SUPPLIED_STATUS; output: $SUPPLIED_MESSAGE"
[[ "$SUPPLIED_MESSAGE" == *"cannot test the missing-verifier refusal in this shell: "*" supplies sqlite3 (function)"* ]] ||
  fail "a shell that supplies the tools should be named; output: $SUPPLIED_MESSAGE"
pass "a shell that supplies the tools itself is named: ${SUPPLIED_MESSAGE#*this shell: }"

RETENTION_BACKUPS="$SCRATCH/retention-backups"
RETENTION_OUTPUT="$SCRATCH/retention-output.txt"
mkdir -p "$RETENTION_BACKUPS"
for name in hoard_old.db hoard_kept.db-wal hoard_kept.db-shm hoard_orphan_old.db-wal hoard_orphan_old.db-shm notes.txt; do
  printf 'x\n' > "$RETENTION_BACKUPS/$name"
  touch -t 202001010000 "$RETENTION_BACKUPS/$name"
done
for name in hoard_old.db-wal hoard_old.db-shm hoard_kept.db hoard_orphan_young.db-wal; do
  printf 'x\n' > "$RETENTION_BACKUPS/$name"
done
if ! PATH="$BIN_DIR:$PATH" \
  DATABASE_URL="$FIXTURE_DB" \
  HOARD_CONTAINER=unused_container \
  BACKUP_RETENTION_DAYS=7 \
  DOCKER_LOG="$SCRATCH/retention-docker.log" \
  STUB_FIXTURE_DB="$FIXTURE_DB" \
  STUB_CONTAINER_BACKUP="$SCRATCH/retention-container-copy.db" \
  bash "$BACKUP_SCRIPT" "$RETENTION_BACKUPS" > "$RETENTION_OUTPUT" 2>&1; then
  fail "retention case should succeed; output: $(<"$RETENTION_OUTPUT")"
fi
RETENTION_REMAINING=$(cd "$RETENTION_BACKUPS" && find . -type f ! -name 'hoard_2*.db' -print | sed 's|^\./||' | LC_ALL=C sort | tr '\n' ' ')
[ "$RETENTION_REMAINING" = "hoard_kept.db hoard_kept.db-shm hoard_kept.db-wal hoard_orphan_young.db-wal notes.txt " ] ||
  fail "retention should delete old backups with their sidecars and old orphan sidecars only; remaining: $RETENTION_REMAINING"
[[ "$(<"$RETENTION_OUTPUT")" == *"Cleaned up 1 backup(s) older than 7 days"* ]] ||
  fail "retention should count deleted databases only; output: $(<"$RETENTION_OUTPUT")"
pass "retention deletes old backups with their sidecars and old orphan sidecars"

# A WAL-mode database as a process that has not closed it leaves it: Alpha and
# Bravo are in the main file, Charlie is committed only in the -wal.
WAL_DB="$SCRATCH/wal-host.db"
node -e '
const Database = require("better-sqlite3");
const fs = require("fs");
const [live, target] = process.argv.slice(1);
const database = new Database(live);
database.pragma("journal_mode = WAL");
database.exec("CREATE TABLE games (id INTEGER PRIMARY KEY, title TEXT NOT NULL)");
const insert = database.prepare("INSERT INTO games (title) VALUES (?)");
insert.run("Alpha");
insert.run("Bravo");
database.pragma("wal_checkpoint(TRUNCATE)");
database.pragma("wal_autocheckpoint = 0");
insert.run("Charlie");
for (const suffix of ["", "-wal", "-shm"]) fs.copyFileSync(`${live}${suffix}`, `${target}${suffix}`);
database.close();
' "$SCRATCH/wal-live.db" "$WAL_DB"
cp "$WAL_DB" "$SCRATCH/wal-main-file-only.db"
MAIN_FILE_ROWS=$(node -e '
const Database = require("better-sqlite3");
const database = new Database(process.argv[1]);
process.stdout.write(String(database.prepare("SELECT COUNT(*) FROM games").pluck().get()));
database.close();
' "$SCRATCH/wal-main-file-only.db")
[ "$MAIN_FILE_ROWS" = "2" ] || fail "fixture: the main file alone should hold 2 rows, got: $MAIN_FILE_ROWS"

REFUSED_BACKUPS="$SCRATCH/refused-backups"
REFUSED_OUTPUT="$SCRATCH/refused-output.txt"
REFUSED_STATUS=0
PATH="$NO_SQLITE_BIN" \
  DATABASE_URL="$WAL_DB" \
  BACKUP_RETENTION_DAYS=0 \
  DOCKER_LOG="$SCRATCH/refused-docker.log" \
  bash "$BACKUP_SCRIPT" "$REFUSED_BACKUPS" > "$REFUSED_OUTPUT" 2>&1 || REFUSED_STATUS=$?
REFUSED_MESSAGE=$(<"$REFUSED_OUTPUT")
[ "$REFUSED_STATUS" = "1" ] ||
  fail "host backup without sqlite3 should exit 1, got $REFUSED_STATUS; output: $REFUSED_MESSAGE"
[[ "$REFUSED_MESSAGE" == *"needs the sqlite3 command on the host, and it was not found; nothing was written"* ]] ||
  fail "host backup without sqlite3 should name the missing command; output: $REFUSED_MESSAGE"
[ ! -e "$REFUSED_BACKUPS" ] ||
  fail "host backup without sqlite3 should create no backup folder or file"
pass "host database without sqlite3 is refused with nothing written"

KEPT_BACKUPS="$SCRATCH/kept-backups"
KEPT_OUTPUT="$SCRATCH/kept-output.txt"
mkdir -p "$KEPT_BACKUPS"
printf 'old backup\n' > "$KEPT_BACKUPS/hoard_old.db"
touch -t 202001010000 "$KEPT_BACKUPS/hoard_old.db"
KEPT_STATUS=0
PATH="$NO_SQLITE_BIN" \
  DATABASE_URL="$WAL_DB" \
  BACKUP_RETENTION_DAYS=1 \
  DOCKER_LOG="$SCRATCH/kept-docker.log" \
  bash "$BACKUP_SCRIPT" "$KEPT_BACKUPS" > "$KEPT_OUTPUT" 2>&1 || KEPT_STATUS=$?
[ -f "$KEPT_BACKUPS/hoard_old.db" ] ||
  fail "a refused host backup should delete no old backup; output: $(<"$KEPT_OUTPUT")"
[ "$KEPT_STATUS" = "1" ] ||
  fail "host backup without sqlite3 and an old backup should exit 1, got $KEPT_STATUS; output: $(<"$KEPT_OUTPUT")"
pass "a refused host backup keeps an old backup past the retention time"

# The real sqlite3 takes this one, so the online backup itself is exercised.
REAL_SQLITE=$(command -v sqlite3) || fail "real sqlite3 is absent: the online backup cannot be tested"
REAL_SQLITE_BIN="$SCRATCH/real-sqlite-bin"
mkdir -p "$REAL_SQLITE_BIN"
ln -s "$REAL_SQLITE" "$REAL_SQLITE_BIN/sqlite3"
ONLINE_BACKUPS="$SCRATCH/online-backups"
ONLINE_OUTPUT="$SCRATCH/online-output.txt"
if ! PATH="$REAL_SQLITE_BIN:$PATH" \
  DATABASE_URL="$WAL_DB" \
  BACKUP_RETENTION_DAYS=0 \
  bash "$BACKUP_SCRIPT" "$ONLINE_BACKUPS" > "$ONLINE_OUTPUT" 2>&1; then
  fail "host WAL backup with sqlite3 should succeed; output: $(<"$ONLINE_OUTPUT")"
fi
ONLINE_BACKUP=$(single_backup "$ONLINE_BACKUPS")
assert_backup "$ONLINE_BACKUP"
pass "host backup holds a row committed only in the -wal"

# Host backups that fail. The stub leaves a file and all its sidecars behind.
FAILING_BIN="$SCRATCH/failing-bin"
mkdir -p "$FAILING_BIN"
cat > "$FAILING_BIN/sqlite3" <<'FAILING_SQLITE_STUB'
#!/bin/bash
set -euo pipefail

if [[ "$2" == ".backup "* ]]; then
  destination=${2#".backup '"}
  destination=${destination%"'"}
  [ "$STUB_FAILURE" != "backup-empty" ] || exit 0
  printf 'partial' > "$destination"
  for suffix in -wal -shm -journal; do printf 'x' > "$destination$suffix"; done
  if [ "$STUB_FAILURE" = "backup-error" ]; then
    printf 'Error: disk I/O error\n' >&2
    exit 1
  fi
elif [ "$STUB_FAILURE" = "check-error" ]; then
  printf 'Error: file is not a database\n' >&2
  exit 26
elif [ "$STUB_FAILURE" = "check-not-ok" ]; then
  printf 'row 1 missing from index\n'
else
  printf 'ok\n'
fi
FAILING_SQLITE_STUB
chmod +x "$FAILING_BIN/sqlite3"

folder_state() {
  (cd "$1" && for name in *; do printf '%s=%s;' "$name" "$(<"$name")"; done)
}

# Each failure is reported before the script stops, so one run shows them all.
HOST_FAILURES=0
host_failure_case() {
  local mode=$1 expected=$2
  local folder="$SCRATCH/host-failure-$mode" output="$SCRATCH/host-failure-$mode.txt"
  local before after message status=0
  mkdir -p "$folder"
  printf 'older backup' > "$folder/hoard_old.db"
  printf 'older sidecar' > "$folder/hoard_old.db-wal"
  touch -t 202001010000 "$folder/hoard_old.db" "$folder/hoard_old.db-wal"
  before=$(folder_state "$folder")
  PATH="$FAILING_BIN:$PATH" \
    DATABASE_URL="$FIXTURE_DB" \
    BACKUP_RETENTION_DAYS=1 \
    STUB_FAILURE="$mode" \
    bash "$BACKUP_SCRIPT" "$folder" > "$output" 2>&1 || status=$?
  after=$(folder_state "$folder")
  message=$(<"$output")
  if [ "$status" != "1" ]; then
    printf 'FAIL: host %s should exit 1, got %s; output: %s\n' "$mode" "$status" "$message" >&2
  elif [ "$after" != "$before" ]; then
    printf 'FAIL: host %s should leave the folder as it was: %s now: %s\n' "$mode" "$before" "$after" >&2
  elif [[ "$message" != *"$expected"* ]]; then
    printf 'FAIL: host %s should report "%s"; output: %s\n' "$mode" "$expected" "$message" >&2
  else
    pass "host $mode exits 1 and leaves only the older backup"
    return 0
  fi
  HOST_FAILURES=$((HOST_FAILURES + 1))
}
host_failure_case backup-error "Online backup FAILED: $FIXTURE_DB"
host_failure_case backup-empty "Online backup wrote no data: $FIXTURE_DB"
host_failure_case check-error "Integrity check FAILED: Error: file is not a database"
host_failure_case check-not-ok "Integrity check FAILED: row 1 missing from index"
[ "$HOST_FAILURES" -eq 0 ] || fail "$HOST_FAILURES failed host backup case(s)"

# A fixed clock gives this run the name of a file that is already there.
FIXED_DATE_BIN="$SCRATCH/fixed-date-bin"
mkdir -p "$FIXED_DATE_BIN"
printf '#!/bin/bash\necho 20200102_030405\n' > "$FIXED_DATE_BIN/date"
chmod +x "$FIXED_DATE_BIN/date"
for suffix in "" -wal -shm -journal; do
  TAKEN_BACKUPS="$SCRATCH/taken-backups$suffix"
  TAKEN_OUTPUT="$SCRATCH/taken-output$suffix.txt"
  TAKEN_NAME="hoard_20200102_030405.db$suffix"
  mkdir -p "$TAKEN_BACKUPS"
  printf 'earlier file' > "$TAKEN_BACKUPS/$TAKEN_NAME"
  TAKEN_STATUS=0
  PATH="$FIXED_DATE_BIN:$BIN_DIR:$PATH" \
    DATABASE_URL="$FIXTURE_DB" \
    BACKUP_RETENTION_DAYS=0 \
    bash "$BACKUP_SCRIPT" "$TAKEN_BACKUPS" > "$TAKEN_OUTPUT" 2>&1 || TAKEN_STATUS=$?
  [ "$(folder_state "$TAKEN_BACKUPS")" = "$TAKEN_NAME=earlier file;" ] ||
    fail "an existing $TAKEN_NAME should be unchanged and alone; output: $(<"$TAKEN_OUTPUT")"
  [ "$TAKEN_STATUS" = "1" ] || fail "an existing $TAKEN_NAME should exit 1, got $TAKEN_STATUS"
  [[ "$(<"$TAKEN_OUTPUT")" == *"nothing was written: $TAKEN_BACKUPS/$TAKEN_NAME" ]] ||
    fail "an existing $TAKEN_NAME should be named; output: $(<"$TAKEN_OUTPUT")"
done
pass "a file that already has this run's name is refused and unchanged"

# When the removal fails, the message has to name each file that is left. The
# line end keeps the -wal line from standing in for the main file.
STUCK_BIN="$SCRATCH/stuck-bin"
STUCK_BACKUPS="$SCRATCH/stuck-backups"
STUCK_OUTPUT="$SCRATCH/stuck-output.txt"
mkdir -p "$STUCK_BIN"
printf '#!/bin/bash\nexit 1\n' > "$STUCK_BIN/rm"
chmod +x "$STUCK_BIN/rm"
STUCK_STATUS=0
PATH="$STUCK_BIN:$FIXED_DATE_BIN:$FAILING_BIN:$PATH" \
  DATABASE_URL="$FIXTURE_DB" \
  BACKUP_RETENTION_DAYS=0 \
  STUB_FAILURE=backup-error \
  bash "$BACKUP_SCRIPT" "$STUCK_BACKUPS" > "$STUCK_OUTPUT" 2>&1 || STUCK_STATUS=$?
[ "$STUCK_STATUS" = "1" ] || fail "a failed removal should still exit 1, got $STUCK_STATUS"
STUCK_MESSAGE="$(<"$STUCK_OUTPUT")"$'\n'
for suffix in "" -wal -shm -journal; do
  [[ "$STUCK_MESSAGE" == *"do not restore from it: $STUCK_BACKUPS/hoard_20200102_030405.db$suffix"$'\n'* ]] ||
    fail "a failed removal should name the .db$suffix file; output: $STUCK_MESSAGE"
done
pass "a damaged file that cannot be removed is named"

pass "20 backup script cases"
