#!/usr/bin/env bash
set -euo pipefail
case "${HOARD_TEST_MODE:-}" in
    ''|false) ;;
    *) printf '%s\n' 'Deployment refuses HOARD_TEST_MODE'; exit 1 ;;
esac

# ===========================================
# Hoard - Deploy to the configured host
# ===========================================
# Usage: ./scripts/deploy.sh
#
# Deploys the current main branch to the deploy host
# via SSH. Builds the Docker image on that host and
# restarts the container.
#
# Required settings (environment or .deploy.env; the environment wins):
#   - DEPLOY_REMOTE       SSH host or alias to deploy to
#   - DEPLOY_REMOTE_PATH  project directory on that host
#
# Prerequisites:
#   - SSH key auth configured for DEPLOY_REMOTE
#   - .env.production in DEPLOY_REMOTE_PATH on the deploy host
#   - Git and Docker installed on the deploy host

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

info()  { echo -e "${GREEN}[INFO]${NC} $1"; }
warn()  { echo -e "${YELLOW}[WARN]${NC} $1"; }
error() { echo -e "${RED}[ERROR]${NC} $1"; }

# Configuration — set via environment or .deploy.env. A value given in the
# environment wins; an empty one counts as not given.
#
# This lists every DEPLOY_ setting the script reads. Add a new one here too, or
# .deploy.env will replace the value given for it in the command.
KNOWN_SETTINGS=(
    DEPLOY_REMOTE
    DEPLOY_REMOTE_PATH
    DEPLOY_DOCKER_PATH
    DEPLOY_REPO_URL
    DEPLOY_COMPOSE_FILE
    DEPLOY_APP_PORT
    DEPLOY_PAGE_CHECK_LIMIT_MS
)
COMMAND_VALUES=()
TARGET_DIFFERS=()

if [ -f "$(dirname "$0")/../.deploy.env" ]; then
    for setting in "${KNOWN_SETTINGS[@]}"; do
        COMMAND_VALUES+=("${!setting:-}")
    done

    # shellcheck disable=SC1091
    source "$(dirname "$0")/../.deploy.env"

    # The file is shell code and may have replaced any of them: put them back.
    for i in "${!KNOWN_SETTINGS[@]}"; do
        setting="${KNOWN_SETTINGS[$i]}"
        command_value="${COMMAND_VALUES[$i]}"
        if [ -z "$command_value" ] || [ "${!setting:-}" = "$command_value" ]; then
            continue
        fi
        case "$setting" in
            DEPLOY_REMOTE | DEPLOY_REMOTE_PATH)
                if [ -n "${!setting:-}" ]; then
                    TARGET_DIFFERS+=("$setting")
                fi
                ;;
        esac
        # A readonly value cannot be replaced, and trying to ends the shell. Try it
        # in a subshell first, so that this script can say why it stops.
        if ! (printf -v "$setting" '%s' "$command_value" && [ "${!setting}" = "$command_value" ]) 2>/dev/null; then
            error "$setting from the command cannot replace the value in .deploy.env. Is it readonly there? Nothing was deployed."
            exit 1
        fi
        printf -v "$setting" '%s' "$command_value"
    done
fi

# There is no default target: a guessed one could deploy to the wrong machine.
for setting in DEPLOY_REMOTE DEPLOY_REMOTE_PATH; do
    if [ -z "${!setting:-}" ]; then
        error "$setting is not set. Set it in .deploy.env or the environment; nothing was deployed."
        exit 1
    fi
done

REMOTE="$DEPLOY_REMOTE"
REMOTE_PATH="$DEPLOY_REMOTE_PATH"
REMOTE_DOCKER_PATH="${DEPLOY_DOCKER_PATH:-export PATH=/usr/local/bin:\$PATH}"
REPO_URL="${DEPLOY_REPO_URL:-$(git remote get-url origin 2>/dev/null || echo 'git@github.com:user/hoard.git')}"
COMPOSE_FILE="${DEPLOY_COMPOSE_FILE:-docker-compose.prod.yml}"
APP_PORT="${DEPLOY_APP_PORT:-3001}"

# Time allowed for all page queries together, see pagecheck(). Checked here, so
# that a bad value stops the deploy before the new version is running.
PAGE_CHECK_LIMIT_MS="${DEPLOY_PAGE_CHECK_LIMIT_MS:-5000}"
if ! [[ "$PAGE_CHECK_LIMIT_MS" =~ ^[1-9][0-9]{0,4}$ ]] || [ "$PAGE_CHECK_LIMIT_MS" -gt 60000 ]; then
    error "DEPLOY_PAGE_CHECK_LIMIT_MS must be a whole number of milliseconds from 1 to 60000; nothing was deployed."
    exit 1
fi

# ------------------------------------------
# Pre-flight checks (local)
# ------------------------------------------
preflight() {
    info "Running pre-flight checks..."

    # Check we're on main
    local branch
    branch=$(git rev-parse --abbrev-ref HEAD)
    if [[ "$branch" != "main" ]]; then
        error "Not on main branch (currently on: $branch)"
        error "Switch to main and merge your changes first."
        exit 1
    fi

    # Check for uncommitted changes
    if ! git diff --quiet HEAD 2>/dev/null; then
        error "Uncommitted changes detected. Commit or stash first."
        exit 1
    fi

    # Check remote is up to date
    git fetch origin main --quiet
    local local_hash remote_hash
    local_hash=$(git rev-parse HEAD)
    remote_hash=$(git rev-parse origin/main)
    if [[ "$local_hash" != "$remote_hash" ]]; then
        warn "Local main differs from origin/main."
        warn "Local:  $local_hash"
        warn "Remote: $remote_hash"
        read -rp "Continue anyway? [y/N] " confirm
        [[ "$confirm" =~ ^[Yy]$ ]] || exit 1
    fi

    info "Pre-flight checks passed. Deploying commit: ${local_hash:0:8}"
}

# ------------------------------------------
# Deploy to the configured host
# ------------------------------------------
deploy() {
    local commit_hash
    commit_hash=$(git rev-parse --short HEAD)

    info "Connecting to $REMOTE..."

    # Check if repo exists on the deploy host, clone or pull
    ssh "$REMOTE" bash -s <<REMOTE_SCRIPT
set -euo pipefail
$REMOTE_DOCKER_PATH

echo "--- Setting up project directory ---"
if [ ! -d "$REMOTE_PATH/.git" ]; then
    echo "Cloning repository..."
    mkdir -p "$REMOTE_PATH"
    git clone "$REPO_URL" "$REMOTE_PATH"
else
    echo "Pulling latest changes..."
    cd "$REMOTE_PATH"
    git fetch origin main
    git reset --hard origin/main
fi

cd "$REMOTE_PATH"
echo "Now at commit: \$(git rev-parse --short HEAD)"

# Check for .env.production
if [ ! -f ".env.production" ]; then
    echo ""
    echo "ERROR: .env.production not found at $REMOTE_PATH/.env.production"
    echo "Create it from .env.example and fill in production values:"
    echo "  ssh $REMOTE"
    echo "  cp $REMOTE_PATH/.env.example $REMOTE_PATH/.env.production"
    echo "  nano $REMOTE_PATH/.env.production"
    exit 1
fi

echo ""
echo "--- Creating pre-deploy backup ---"
# Back up the live DB with better-sqlite3's WAL-safe online .backup, run inside the still-running
# old container (before the rebuild below). The /api/backup endpoint is auth-gated, so an
# unauthenticated curl always 401s — this uses the same backup engine the app/scheduler use, needs
# no auth, and writes to the bind-mounted /app/data/backups. Non-fatal: a first-ever deploy has no
# running container to exec into yet.
if docker exec hoard_app node -e "
const Database = require('better-sqlite3');
const fs = require('fs'); const path = require('path');
const dbPath = process.env.DATABASE_URL || '/app/data/hoard.db';
const backupDir = path.join(path.dirname(dbPath), 'backups');
const ts = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
const out = path.join(backupDir, 'hoard_' + ts + '_pre-deploy.db');
if (!fs.existsSync(dbPath)) { console.error('DB not found: ' + dbPath); process.exit(1); }
fs.mkdirSync(backupDir, { recursive: true });
const src = new Database(dbPath, { readonly: true });
src.backup(out).then(() => {
  src.close();
  const chk = new Database(out, { readonly: true });
  const ok = chk.pragma('integrity_check')[0].integrity_check === 'ok';
  chk.close();
  if (!ok) { fs.unlinkSync(out); console.error('integrity check failed'); process.exit(1); }
  console.log('Pre-deploy backup created: ' + out + ' (' + fs.statSync(out).size + ' bytes)');
}).catch((e) => { console.error(e.message); process.exit(1); });
"; then
    echo "Pre-deploy backup created successfully"
else
    echo "WARNING: Pre-deploy backup failed (container may not be running)"
fi

echo ""
echo "--- Building Docker image ---"
docker-compose -f "$COMPOSE_FILE" --env-file .env.production build

# Ensure backup directory exists and is writable by container (UID 1001)
mkdir -p "${BACKUP_PATH:-./backups}"
chmod 777 "${BACKUP_PATH:-./backups}"

echo ""
echo "--- Starting containers ---"
docker-compose -f "$COMPOSE_FILE" --env-file .env.production up -d

echo ""
echo "--- Running database migrations ---"
# Run drizzle-kit push inside the container to apply any schema changes
# Uses the builder stage's node_modules which include drizzle-kit
docker exec hoard_app node -e "
const Database = require('better-sqlite3');
const db = new Database('/app/data/hoard.db');
const fs = require('fs');

// Read current schema columns
const tables = db.prepare(\"SELECT name FROM sqlite_master WHERE type='table'\").all().map(t => t.name);
const columnsByTable = {};
for (const table of tables) {
  columnsByTable[table] = db.pragma('table_info(' + table + ')').map(c => c.name);
}

// Schema migrations — add new columns that don't exist yet
const migrations = [
  { table: 'games', column: 'is_released', sql: 'ALTER TABLE games ADD COLUMN is_released INTEGER' },
];

let applied = 0;
for (const m of migrations) {
  if (columnsByTable[m.table] && !columnsByTable[m.table].includes(m.column)) {
    db.exec(m.sql);
    console.log('  Applied: ' + m.sql);
    applied++;
  }
}
if (applied === 0) console.log('  Schema is up to date');
db.close();
"

echo ""
echo "--- Container status ---"
docker-compose -f "$COMPOSE_FILE" ps
REMOTE_SCRIPT

    info "Deploy complete."
}

# ------------------------------------------
# Health check
# ------------------------------------------
healthcheck() {
    info "Running health check..."

    # Get the deploy host's address from SSH config
    local remote_host
    remote_host=$(ssh -G "$REMOTE" | awk '/^hostname / {print $2}')

    local url="http://${remote_host}:${APP_PORT}"
    local max_attempts=10
    local attempt=1

    while [ $attempt -le $max_attempts ]; do
        if curl -sf --max-time 5 "$url" > /dev/null 2>&1; then
            info "Health check passed: $url"

            # Verify app health endpoint
            info "Verifying app health..."
            local health_json
            health_json=$(curl -sf --max-time 10 "http://${remote_host}:${APP_PORT}/api/health" 2>/dev/null) || true
            if [ -n "$health_json" ]; then
                local app_status
                app_status=$(echo "$health_json" | python3 -c "import sys,json; print(json.loads(sys.stdin.read())['status'])" 2>/dev/null) || true
                if [ "$app_status" = "healthy" ]; then
                    info "App health: healthy (DB + scheduler OK)"
                elif [ -n "$app_status" ]; then
                    warn "App health: $app_status - check container logs"
                fi
            fi

            return 0
        fi
        warn "Attempt $attempt/$max_attempts - waiting for app to start..."
        sleep 3
        ((attempt++))
    done

    error "Health check failed after $max_attempts attempts."
    error "Check container logs: ssh $REMOTE 'cd $REMOTE_PATH && docker-compose -f $COMPOSE_FILE logs --tail 50'"
    return 1
}

# ------------------------------------------
# Page check
# ------------------------------------------
# The health check has no login, so it only ever sees the redirect to the login
# page. This times the queries behind the front page and the library inside the
# new container. The time limit is enforced in there too: ending docker exec
# from outside would leave a stuck query running.
pagecheck() {
    info "Checking the front page and library queries..."

    if ! ssh "$REMOTE" bash -s <<REMOTE_SCRIPT
set -euo pipefail
$REMOTE_DOCKER_PATH
docker exec -e PAGE_CHECK_LIMIT_MS=$PAGE_CHECK_LIMIT_MS hoard_app node scripts/page-check.mjs
REMOTE_SCRIPT
    then
        error "The page check did not pass; its output is above."
        error "Nothing was rolled back: the new version is still running."
        error "Check container logs: ssh $REMOTE 'cd $REMOTE_PATH && docker-compose -f $COMPOSE_FILE logs --tail 50'"
        return 1
    fi
}

# ------------------------------------------
# Main
# ------------------------------------------
main() {
    echo ""
    echo "========================================="
    echo "  Hoard - Deploy"
    echo "  Host: $REMOTE"
    echo "  Path: $REMOTE_PATH"
    echo "========================================="
    echo ""

    # Names the setting only, never the value in the file. The + form is needed
    # because bash 3.2 calls an empty array unbound under set -u.
    local differs
    for differs in ${TARGET_DIFFERS[@]+"${TARGET_DIFFERS[@]}"}; do
        warn "$differs: the value from the command is used, not the different one in .deploy.env."
    done

    preflight
    deploy
    healthcheck
    pagecheck

    echo ""
    info "Deployment successful!"
    local remote_host
    remote_host=$(ssh -G "$REMOTE" | awk '/^hostname / {print $2}')
    info "App available at: http://${remote_host}:${APP_PORT}"
    echo ""
}

main "$@"
