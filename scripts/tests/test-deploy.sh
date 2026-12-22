#!/bin/bash
# Tests for scripts/deploy.sh, run from a copy in a temporary folder.
# ssh, git, curl, docker and sleep are shims: nothing is fetched, connected to
# or deployed. The build-and-restart commands sent to the host are only recorded.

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
cat > /dev/null
SSH_STUB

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

# Gives the case its own copy of deploy.sh, so no .deploy.env of this checkout is read.
setup_case() {
  CASE_DIR="$SCRATCH/$1"
  OUTPUT="$CASE_DIR/output.txt"
  mkdir -p "$CASE_DIR/repo/scripts"
  cp "$ROOT/scripts/deploy.sh" "$CASE_DIR/repo/scripts/deploy.sh"
  : > "$OUTPUT"
}

# Runs the copy with only the given settings; returns its exit code.
run_deploy() {
  env -i PATH="$BIN_DIR:$PATH" HOME="$CASE_DIR" STUB_OUTPUT="$OUTPUT" \
    DEPLOY_REPO_URL=https://example.invalid/hoard.git DEPLOY_DOCKER_PATH=: \
    "$@" bash "$CASE_DIR/repo/scripts/deploy.sh" >> "$OUTPUT" 2>&1 < /dev/null
}

assert_output() {
  [[ "$(<"$OUTPUT")" == *"$1"* ]] || fail "$2; output: $(<"$OUTPUT")"
}

refute_output() {
  [[ "$(<"$OUTPUT")" != *"$1"* ]] || fail "$2; output: $(<"$OUTPUT")"
}

# Prints the number of the first output line containing $1, or nothing.
line_of() {
  grep -nF -- "$1" "$OUTPUT" | head -n 1 | cut -d: -f1 || true
}

TARGET=(DEPLOY_REMOTE=deploy.example.invalid DEPLOY_REMOTE_PATH=/srv/hoard-test)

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
pass "the target is printed before anything happens"

setup_case target-from-file
printf 'DEPLOY_REMOTE=file.example.invalid\nDEPLOY_REMOTE_PATH=/srv/from-file\n' > "$CASE_DIR/repo/.deploy.env"
run_deploy || fail "a target from .deploy.env should be used; output: $(<"$OUTPUT")"
assert_output "Host: file.example.invalid" "the host from .deploy.env should be printed"
assert_output "CALL ssh file.example.invalid bash -s" "the deploy should connect to the host from .deploy.env"
pass "the target is read from .deploy.env"

pass "$CASES deploy script cases"
