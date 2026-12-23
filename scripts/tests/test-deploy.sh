#!/bin/bash
# Tests for scripts/deploy.sh, run from a copy in a temporary folder.
# ssh, git, curl, docker and sleep are shims: nothing is fetched, connected to
# or deployed. The page check is the real scripts/page-check.mjs, with made-up
# query scripts in place of the bundled one.

set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
TMP_ROOT="${TMPDIR:-/tmp}"
SCRATCH=$(mktemp -d "${TMP_ROOT%/}/hoard-deploy-test.XXXXXX")
BIN_DIR="$SCRATCH/bin"
mkdir -p "$BIN_DIR"
trap 'rm -r "$SCRATCH"' EXIT

CASES=0

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

pass() {
  printf 'PASS: %s\n' "$1"
  CASES=$((CASES + 1))
}

# Every shim appends its call to STUB_OUTPUT, the file that also receives the
# output of deploy.sh, so the file shows what happened in which order.
cat > "$BIN_DIR/git" <<'GIT_STUB'
#!/bin/bash
printf 'CALL git %s\n' "$*" >> "$STUB_OUTPUT"
case "$*" in
  'rev-parse --abbrev-ref HEAD') echo main ;;
  'rev-parse --short HEAD') echo 1234567 ;;
  'rev-parse HEAD' | 'rev-parse origin/main') echo 1234567890123456789012345678901234567890 ;;
  'diff --quiet HEAD' | 'fetch origin main --quiet') ;;
  *) echo "unexpected git call: $*" >&2; exit 64 ;;
esac
GIT_STUB

cat > "$BIN_DIR/ssh" <<'SSH_STUB'
#!/bin/bash
printf 'CALL ssh %s\n' "$*" >> "$STUB_OUTPUT"
if [ "$1" = "-G" ]; then
  printf 'user deployer\nhostname 192.0.2.10\n'
  exit 0
fi
[ "$2 $3" = "bash -s" ] || { echo "unexpected ssh call: $*" >&2; exit 64; }
commands=$(cat)
printf '%s\n' "$commands" >> "$STUB_SSH_COMMANDS"
# Only the page check is run, against the docker shim. The build-and-restart
# commands are read and dropped.
if [[ "$commands" == *page-check.mjs* && "$commands" != *git* ]]; then
  bash -s <<< "$commands"
fi
SSH_STUB

# Stands in for the new container: its /app is the folder STUB_APP.
cat > "$BIN_DIR/docker" <<'DOCKER_STUB'
#!/bin/bash
printf 'CALL docker %s\n' "$*" >> "$STUB_OUTPUT"
[ "$1 $2 $4 $5" = "exec -e hoard_app node" ] || { echo "unexpected docker call: $*" >&2; exit 64; }
cd "$STUB_APP" || exit 64
exec env "$3" node "$6"
DOCKER_STUB

cat > "$BIN_DIR/curl" <<'CURL_STUB'
#!/bin/bash
printf 'CALL curl %s\n' "$*" >> "$STUB_OUTPUT"
[ "${STUB_HEALTH:-up}" = up ] || exit 7
printf '{"status":"healthy"}'
CURL_STUB

# The health check waits between attempts; the tests do not need to.
cat > "$BIN_DIR/sleep" <<'SLEEP_STUB'
#!/bin/bash
exit 0
SLEEP_STUB

chmod +x "$BIN_DIR"/*

# Gives the case its own copy of deploy.sh, so no .deploy.env of this checkout is
# read, and its own container folder with a page check that passes.
setup_case() {
  CASE_DIR="$SCRATCH/$1"
  OUTPUT="$CASE_DIR/output.txt"
  SSH_COMMANDS="$CASE_DIR/ssh-commands.txt"
  APP="$CASE_DIR/app"
  mkdir -p "$CASE_DIR/repo/scripts" "$APP/scripts"
  cp "$ROOT/scripts/deploy.sh" "$CASE_DIR/repo/scripts/deploy.sh"
  cp "$ROOT/scripts/page-check.mjs" "$APP/scripts/page-check.mjs"
  set_queries "report('start dashboard.stats'); report('done dashboard.stats 1.5'); report('end');"
  : > "$OUTPUT"
  : > "$SSH_COMMANDS"
}

# Writes the .deploy.env of the case, one argument per line.
set_file() {
  printf '%s\n' "$@" > "$CASE_DIR/repo/.deploy.env"
}

# Makes $1 the code that stands in for the bundled query script.
set_queries() {
  printf '%s\n%s\n' \
    "const report = (line) => require('node:fs').writeSync(3, line + '\\n');" "$1" \
    > "$APP/scripts/page-check-worker.cjs"
}

# Runs the copy with only the given settings; returns its exit code.
run_deploy() {
  env -i PATH="$BIN_DIR:$PATH" HOME="$CASE_DIR" STUB_OUTPUT="$OUTPUT" STUB_APP="$APP" \
    STUB_SSH_COMMANDS="$SSH_COMMANDS" \
    DEPLOY_REPO_URL=https://example.invalid/hoard.git DEPLOY_DOCKER_PATH=: \
    "$@" bash "$CASE_DIR/repo/scripts/deploy.sh" >> "$OUTPUT" 2>&1 < /dev/null
}

assert_output() {
  [[ "$(<"$OUTPUT")" == *"$1"* ]] || fail "$2; output: $(<"$OUTPUT")"
}

refute_output() {
  [[ "$(<"$OUTPUT")" != *"$1"* ]] || fail "$2; output: $(<"$OUTPUT")"
}

# Checks the commands that were sent to the deploy host.
assert_sent() {
  [[ "$(<"$SSH_COMMANDS")" == *"$1"* ]] || fail "$2; sent: $(<"$SSH_COMMANDS")"
}

# Prints the number of the first output line containing $1, or nothing.
line_of() {
  grep -nF -- "$1" "$OUTPUT" | head -n 1 | cut -d: -f1 || true
}

TARGET=(DEPLOY_REMOTE=deploy.example.invalid DEPLOY_REMOTE_PATH=/srv/hoard-test)
# What deploy.sh says after the name of a target setting that differs.
DIFFERS=": the value from the command is used, not the different one in .deploy.env."

setup_case no-host
if run_deploy DEPLOY_REMOTE_PATH=/srv/hoard-test; then fail "a deploy without a host should fail"; fi
assert_output "DEPLOY_REMOTE is not set" "a missing host should be named"
refute_output "CALL " "a missing host should stop before any git, ssh or curl call"
pass "without a host the deploy stops, names the setting and calls nothing"

setup_case no-path
if run_deploy DEPLOY_REMOTE=deploy.example.invalid; then fail "a deploy without a path should fail"; fi
assert_output "DEPLOY_REMOTE_PATH is not set" "a missing path should be named"
refute_output "CALL " "a missing path should stop before any git, ssh or curl call"
pass "without a path the deploy stops, names the setting and calls nothing"

setup_case target-first
run_deploy "${TARGET[@]}" || fail "a deploy with a target should succeed; output: $(<"$OUTPUT")"
FIRST_CALL=$(line_of "CALL ")
HOST_LINE=$(line_of "Host: deploy.example.invalid")
PATH_LINE=$(line_of "Path: /srv/hoard-test")
[ -n "$HOST_LINE" ] && [ -n "$PATH_LINE" ] || fail "the target should be printed; output: $(<"$OUTPUT")"
[ "$HOST_LINE" -lt "$FIRST_CALL" ] && [ "$PATH_LINE" -lt "$FIRST_CALL" ] ||
  fail "the target should be printed before the first call; output: $(<"$OUTPUT")"
assert_output "CALL ssh deploy.example.invalid bash -s" "the deploy should connect to the configured host"
assert_output "Deployment successful!" "a healthy deploy should report success"
refute_output "$DIFFERS" "a target given only in the command should not be reported as different"
pass "the target is printed before anything happens"

setup_case target-from-file
printf 'DEPLOY_REMOTE=file.example.invalid\nDEPLOY_REMOTE_PATH=/srv/from-file\n' > "$CASE_DIR/repo/.deploy.env"
run_deploy || fail "a target from .deploy.env should be used; output: $(<"$OUTPUT")"
assert_output "Host: file.example.invalid" "the host from .deploy.env should be printed"
assert_output "CALL ssh file.example.invalid bash -s" "the deploy should connect to the host from .deploy.env"
refute_output "$DIFFERS" "a target given only in .deploy.env should not be reported as different"
pass "the target is read from .deploy.env"

setup_case command-over-file
set_file 'export DEPLOY_REMOTE="file.example.invalid"' "DEPLOY_REMOTE_PATH='/srv/from-file'"
run_deploy "${TARGET[@]}" || fail "a target from the command should be used; output: $(<"$OUTPUT")"
assert_output "Host: deploy.example.invalid" "the host from the command should win over .deploy.env"
assert_output "Path: /srv/hoard-test" "the path from the command should win over .deploy.env"
assert_output "CALL ssh deploy.example.invalid bash -s" "the deploy should connect to the host from the command"
assert_sent 'cd "/srv/hoard-test"' "the deploy should use the path from the command"
FIRST_CALL=$(line_of "CALL ")
for SETTING in DEPLOY_REMOTE DEPLOY_REMOTE_PATH; do
  DIFFERS_LINE=$(line_of "$SETTING$DIFFERS")
  [ -n "$DIFFERS_LINE" ] || fail "a different $SETTING should be reported; output: $(<"$OUTPUT")"
  [ "$DIFFERS_LINE" -lt "$FIRST_CALL" ] ||
    fail "a different $SETTING should be reported before the first call; output: $(<"$OUTPUT")"
done
[ "$(grep -cF -- "$DIFFERS" "$OUTPUT")" -eq 2 ] ||
  fail "each different setting should be reported on one line; output: $(<"$OUTPUT")"
refute_output "file.example.invalid" "the host in .deploy.env should not be printed or used"
refute_output "/srv/from-file" "the path in .deploy.env should not be printed or used"
pass "a target from the command wins over .deploy.env, and the difference is reported first"

setup_case path-from-command
set_file 'DEPLOY_REMOTE=file.example.invalid'
run_deploy DEPLOY_REMOTE_PATH=/srv/hoard-test ||
  fail "a path from the command and a host from .deploy.env should be used; output: $(<"$OUTPUT")"
assert_output "Host: file.example.invalid" "the host should come from .deploy.env when only the path is given"
assert_output "Path: /srv/hoard-test" "the path should come from the command"
refute_output "$DIFFERS" "settings given in one place each should not be reported as different"
pass "a setting that the command does not give comes from .deploy.env"

setup_case empty-in-command
set_file 'DEPLOY_REMOTE=file.example.invalid' 'DEPLOY_REMOTE_PATH=/srv/from-file'
run_deploy DEPLOY_REMOTE= DEPLOY_REMOTE_PATH= ||
  fail "an empty value in the command should not hide the one in .deploy.env; output: $(<"$OUTPUT")"
assert_output "Host: file.example.invalid" "an empty host in the command should not hide the one in .deploy.env"
assert_output "Path: /srv/from-file" "an empty path in the command should not hide the one in .deploy.env"
refute_output "$DIFFERS" "an empty value in the command should not be reported as different"
pass "an empty value in the command does not hide the one in .deploy.env"

setup_case empty-in-file
set_file 'DEPLOY_REMOTE=' 'DEPLOY_REMOTE_PATH='
run_deploy "${TARGET[@]}" || fail "an empty value in .deploy.env should not matter; output: $(<"$OUTPUT")"
assert_output "Host: deploy.example.invalid" "an empty host in .deploy.env should not replace the one in the command"
refute_output "$DIFFERS" "an empty value in .deploy.env should not be reported as different"
pass "an empty value in .deploy.env does not replace the one in the command"

setup_case same-in-both
set_file 'DEPLOY_REMOTE=deploy.example.invalid' 'DEPLOY_REMOTE_PATH=/srv/hoard-test'
run_deploy "${TARGET[@]}" || fail "the same target in both places should be used; output: $(<"$OUTPUT")"
refute_output "$DIFFERS" "equal values should not be reported as different"
pass "equal values in the command and .deploy.env are not reported"

# shellcheck disable=SC2016
FALLBACK_FILE=('DEPLOY_REMOTE=${DEPLOY_REMOTE:-file.example.invalid}'
  'export DEPLOY_REMOTE_PATH="${DEPLOY_REMOTE_PATH:-/srv/from-file}"')
setup_case fallback-in-file
set_file "${FALLBACK_FILE[@]}"
run_deploy DEPLOY_REMOTE=deploy.example.invalid ||
  fail "fallback values in .deploy.env should work; output: $(<"$OUTPUT")"
assert_output "Host: deploy.example.invalid" "the host from the command should win over a fallback in .deploy.env"
assert_output "Path: /srv/from-file" "the fallback path in .deploy.env should be used when the command gives none"
refute_output "$DIFFERS" "a fallback in .deploy.env that was not used should not be reported as different"
pass "a fallback value in .deploy.env is used only when the command gives none"

setup_case readonly-in-file
set_file 'readonly DEPLOY_REMOTE=file.example.invalid'
if run_deploy "${TARGET[@]}"; then
  fail "a readonly host in .deploy.env that differs should stop the deploy; output: $(<"$OUTPUT")"
fi
refute_output "CALL " "a readonly host in .deploy.env should stop before any git, ssh or curl call"
assert_output "DEPLOY_REMOTE from the command cannot replace the value in .deploy.env" \
  "a readonly host in .deploy.env should be named"
refute_output "file.example.invalid" "the readonly host in .deploy.env should not be printed"
pass "a readonly value in .deploy.env that differs stops the deploy before anything happens"

setup_case same-readonly-in-file
set_file 'readonly DEPLOY_REMOTE=deploy.example.invalid'
run_deploy "${TARGET[@]}" || fail "a readonly host equal to the command's should be used; output: $(<"$OUTPUT")"
assert_output "CALL ssh deploy.example.invalid bash -s" "the deploy should connect to the host from the command"
pass "a readonly value in .deploy.env equal to the command's does not stop the deploy"

# The other settings follow the same rule. The file also sets a variable that is
# not a DEPLOY_ setting, which has to keep working.
OTHER_SETTINGS_FILE=('DEPLOY_DOCKER_PATH="echo docker-path-from-file"'
  'DEPLOY_REPO_URL=https://file.example.invalid/hoard.git'
  'DEPLOY_COMPOSE_FILE=file-compose.yml'
  'export DEPLOY_APP_PORT=4001'
  'DEPLOY_PAGE_CHECK_LIMIT_MS=4000'
  'BACKUP_PATH=/srv/backups-from-file')

setup_case other-settings-from-command
set_file "${OTHER_SETTINGS_FILE[@]}"
run_deploy "${TARGET[@]}" "DEPLOY_DOCKER_PATH=echo docker-path-from-command" \
  DEPLOY_REPO_URL=https://command.example.invalid/hoard.git DEPLOY_COMPOSE_FILE=command-compose.yml \
  DEPLOY_APP_PORT=4002 DEPLOY_PAGE_CHECK_LIMIT_MS=4500 ||
  fail "settings from the command should be used; output: $(<"$OUTPUT")"
assert_sent "echo docker-path-from-command" "DEPLOY_DOCKER_PATH from the command should win"
assert_sent 'git clone "https://command.example.invalid/hoard.git"' "DEPLOY_REPO_URL from the command should win"
assert_sent 'docker-compose -f "command-compose.yml"' "DEPLOY_COMPOSE_FILE from the command should win"
assert_output "http://192.0.2.10:4002" "DEPLOY_APP_PORT from the command should win"
assert_output "PAGE_CHECK_LIMIT_MS=4500 " "DEPLOY_PAGE_CHECK_LIMIT_MS from the command should win"
assert_sent 'mkdir -p "/srv/backups-from-file"' "other variables in .deploy.env should keep working"
refute_output "$DIFFERS" "only a different target should be reported"
pass "every other setting from the command wins over .deploy.env"

setup_case other-settings-from-file
set_file "${OTHER_SETTINGS_FILE[@]}"
run_deploy "${TARGET[@]}" DEPLOY_DOCKER_PATH= DEPLOY_REPO_URL= ||
  fail "settings from .deploy.env should be used; output: $(<"$OUTPUT")"
assert_sent "echo docker-path-from-file" "DEPLOY_DOCKER_PATH should come from .deploy.env"
assert_sent 'git clone "https://file.example.invalid/hoard.git"' "DEPLOY_REPO_URL should come from .deploy.env"
assert_sent 'docker-compose -f "file-compose.yml"' "DEPLOY_COMPOSE_FILE should come from .deploy.env"
assert_output "http://192.0.2.10:4001" "DEPLOY_APP_PORT should come from .deploy.env"
assert_output "PAGE_CHECK_LIMIT_MS=4000 " "DEPLOY_PAGE_CHECK_LIMIT_MS should come from .deploy.env"
pass "every other setting that the command does not give comes from .deploy.env"

# A failed page check ends the deploy and says that the new version stays up.
assert_page_check_failed() {
  refute_output "Deployment successful!" "$1 should not be reported as a success"
  assert_output "The page check did not pass" "$1 should be reported"
  assert_output "Nothing was rolled back: the new version is still running." "$1 should say what is running"
}

setup_case page-check-passes
run_deploy "${TARGET[@]}" || fail "a passing page check should let the deploy succeed; output: $(<"$OUTPUT")"
HEALTH_LINE=$(line_of "Health check passed")
CHECK_LINE=$(line_of "CALL docker exec -e PAGE_CHECK_LIMIT_MS=5000 hoard_app node scripts/page-check.mjs")
[ -n "$HEALTH_LINE" ] && [ -n "$CHECK_LINE" ] && [ "$HEALTH_LINE" -lt "$CHECK_LINE" ] ||
  fail "the page check should run in the container after the health check; output: $(<"$OUTPUT")"
assert_output "dashboard.stats: 1.5 ms" "the timings should reach the deploy output"
assert_output "Deployment successful!" "a passing page check should end in success"
pass "a passing page check runs after the health check and ends in success"

setup_case page-check-fails
set_queries "report('start library.games'); report('fail library.games SQLITE_ERROR'); process.exit(1);"
if run_deploy "${TARGET[@]}"; then fail "a failing read should fail the deploy"; fi
assert_page_check_failed "a failing read"
assert_output "library.games: failed (SQLITE_ERROR)" "the failing read should be named"
pass "a read that fails ends the deploy with an error"

setup_case page-check-times-out
set_queries "report('start dashboard.dealsActive'); for (;;);"
if run_deploy "${TARGET[@]}" DEPLOY_PAGE_CHECK_LIMIT_MS=3000; then fail "a stuck read should fail the deploy"; fi
assert_page_check_failed "a stuck read"
assert_output "over the limit of 3000 ms during dashboard.dealsActive" "the stuck read should be named"
pass "a stuck read is stopped at the configured limit and ends the deploy with an error"

setup_case page-check-missing
rm "$APP/scripts/page-check.mjs"
if run_deploy "${TARGET[@]}"; then fail "a page check missing from the image should fail the deploy"; fi
assert_page_check_failed "a missing page check"
assert_output "Cannot find module" "the missing script should be named"
pass "a page check missing from the image ends the deploy with an error"

setup_case page-check-queries-missing
rm "$APP/scripts/page-check-worker.cjs"
if run_deploy "${TARGET[@]}"; then fail "queries missing from the image should fail the deploy"; fi
assert_page_check_failed "a missing query script"
assert_output "the query script is missing from this image" "the missing part should be named"
pass "a query script missing from the image ends the deploy with an error"

setup_case unhealthy
if run_deploy "${TARGET[@]}" STUB_HEALTH=down; then fail "a failed health check should fail the deploy"; fi
assert_output "Health check failed" "a failed health check should be reported"
refute_output "CALL docker" "the page check should not run after a failed health check"
refute_output "Deployment successful!" "a failed health check should not be reported as a success"
pass "the page check does not run when the health check fails"

for BAD_LIMIT in 0 -1 5s 05 60001 999999999999; do
  setup_case "bad-limit$BAD_LIMIT"
  if run_deploy "${TARGET[@]}" DEPLOY_PAGE_CHECK_LIMIT_MS="$BAD_LIMIT"; then
    fail "the limit '$BAD_LIMIT' should be refused"
  fi
  assert_output "DEPLOY_PAGE_CHECK_LIMIT_MS must be" "the limit '$BAD_LIMIT' should be refused by name"
  refute_output "CALL " "the limit '$BAD_LIMIT' should be refused before anything happens"
done
pass "a limit that is not a usable number stops the deploy before anything happens"

pass "$CASES deploy script cases"
