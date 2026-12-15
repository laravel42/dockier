#!/usr/bin/env bash
# Apply migrations/ to a Postgres database in numeric order.
#
# Replaces `supabase db push`. The migrations are plain SQL and the ledger is
# ours, so the Supabase CLI is no longer involved; this needs only `psql`.
#
# The ledger is `dockier_migrations.schema_migrations`, read at runtime by
# backend/src/shared/database/migration-state.ts to answer /readyz. Its `version`
# values are the four-digit filename prefixes, the same format the Supabase CLI
# used, so backend/src/shared/database/migration-manifest.ts needs no change.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

MIGRATIONS_DIR="migrations"
BASELINE_VERSION="0000"
LEDGER_SCHEMA="dockier_migrations"
LEDGER_TABLE="$LEDGER_SCHEMA.schema_migrations"
LEGACY_LEDGER="supabase_migrations.schema_migrations"

log() { printf '→ %s\n' "$*"; }
die() {
  printf '✗ %s\n' "$*" >&2
  exit 1
}

ASSUME_YES=0
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    -y | --yes) ASSUME_YES=1 ;;
    -n | --dry-run) DRY_RUN=1 ;;
    *) die "Unknown argument: $arg (supported: -y/--yes, -n/--dry-run)" ;;
  esac
done

command -v psql >/dev/null 2>&1 ||
  die "Missing psql. Install the Postgres client: brew install postgresql@18"

# Read one value from .env WITHOUT sourcing the file.
#
# `set -a; source .env` cannot be used here and the reason is not cosmetic: a
# connection URL contains `&` (Neon appends `channel_binding=require`), and the
# shell reads `VAR=a&b` as "run the assignment in a background subshell, then
# run b". The variable is then unset in this shell, the script silently falls
# back to whatever the surrounding environment already had -- a stale value
# inherited from whoever launched it -- and points at the wrong database while
# reporting success. That happened, against production.
env_value() {
  local key="$1" line
  [[ -f "$ROOT_DIR/.env" ]] || return 0
  line=$(grep -m1 -E "^[[:space:]]*${key}=" "$ROOT_DIR/.env" || true)
  [[ -n "$line" ]] || return 0
  line="${line#*=}"
  line="${line%$'\r'}"
  # Strip one matching pair of surrounding quotes, if present.
  if [[ "$line" == \"*\" || "$line" == \'*\' ]]; then
    line="${line:1:${#line}-2}"
  fi
  printf '%s' "$line"
}

# DDL needs a session-mode connection: a transaction pooler cannot hold the
# advisory state some statements need, and CREATE INDEX CONCURRENTLY fails
# outright. MIGRATE_URL is the explicit override for exactly that reason.
#
# The file wins over the environment. An operator who edits .env expects that
# edit to take effect, and the inherited-value fallback above is precisely how a
# run ends up somewhere nobody chose.
FROM_FILE=1
DB_URL="$(env_value MIGRATE_URL)"
[[ -n "$DB_URL" ]] || DB_URL="$(env_value DIRECT_URL)"
[[ -n "$DB_URL" ]] || DB_URL="$(env_value DATABASE_URL)"
if [[ -z "$DB_URL" ]]; then
  FROM_FILE=0
  DB_URL="${MIGRATE_URL:-${DIRECT_URL:-${DATABASE_URL:-}}}"
fi
[[ -n "$DB_URL" ]] ||
  die "Set MIGRATE_URL (preferred), DIRECT_URL or DATABASE_URL in .env"

# Never auto-approve a target nobody wrote down. Unattended runs must name the
# database in .env; an inherited environment variable is not a choice.
if [[ "$ASSUME_YES" -eq 1 && "$FROM_FILE" -eq 0 ]]; then
  die "--yes needs MIGRATE_URL/DIRECT_URL/DATABASE_URL in .env; refusing a target taken from the environment"
fi

# Host and database only. The prompt has to name the target -- this script is run
# by hand and can point at production -- and the password must not reach the
# terminal, the scrollback or a CI log.
TARGET=$(printf '%s' "$DB_URL" | sed -E 's#^[a-z+]+://[^@]*@##; s#\?.*$##')

psql_q() { psql "$DB_URL" -v ON_ERROR_STOP=1 -q "$@"; }

# ─── Ledger ─────────────────────────────────────────────────────────────────

psql_q \
  -c "CREATE SCHEMA IF NOT EXISTS $LEDGER_SCHEMA" \
  -c "CREATE TABLE IF NOT EXISTS $LEDGER_TABLE (
        version    TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )"

# Adopt the Supabase CLI's ledger when migrating an existing database, so a
# history that is already applied is never replayed over live data. Only when
# ours is still empty: after that, ours is the record.
ADOPTED=$(psql "$DB_URL" -At -v ON_ERROR_STOP=1 -c "
  WITH copied AS (
    INSERT INTO $LEDGER_TABLE (version, name)
    SELECT version, COALESCE(name, 'adopted')
    FROM $LEGACY_LEDGER
    WHERE to_regclass('$LEGACY_LEDGER') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM $LEDGER_TABLE)
    ON CONFLICT (version) DO NOTHING
    RETURNING 1
  )
  SELECT count(*) FROM copied;" 2>/dev/null || echo 0)
if [[ "$ADOPTED" != "0" ]]; then
  log "Adopted $ADOPTED applied versions from the legacy Supabase ledger"
fi

APPLIED=$(psql "$DB_URL" -At -v ON_ERROR_STOP=1 -c "SELECT version FROM $LEDGER_TABLE")

# ─── Baseline ───────────────────────────────────────────────────────────────
# 0000_baseline.sql IS the schema (see its header). A database with any history
# in the ledger already has that schema -- it got there through migrations/legacy
# -- so the baseline is recorded as applied WITHOUT running it: executing a
# CREATE TABLE dump over live tables would fail on the first statement.
#
# A database with an empty ledger is new and gets the baseline applied normally,
# through the loop below.
if [[ -n "$APPLIED" ]] && ! grep -qxF "$BASELINE_VERSION" <<<"$APPLIED"; then
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "Would record $BASELINE_VERSION as applied without running it (existing schema)"
  else
    log "Existing schema — recording $BASELINE_VERSION as applied without running it"
    psql_q -c "INSERT INTO $LEDGER_TABLE (version, name)
               VALUES ('$BASELINE_VERSION', 'baseline (schema predates it)')
               ON CONFLICT (version) DO NOTHING"
  fi
  # Either way the baseline is not pending: it is already recorded, or it is a
  # dry run that must report only what the apply would do.
  APPLIED="$APPLIED"$'\n'"$BASELINE_VERSION"
fi

# ─── What is pending ────────────────────────────────────────────────────────

PENDING=()
for file in "$MIGRATIONS_DIR"/[0-9]*.sql; do
  base="$(basename "$file" .sql)"
  [[ "$base" =~ ^[0-9]{4}_[A-Za-z0-9_-]+$ ]] ||
    die "Migration filename is not NNNN_name.sql: $file"
  version="${base%%_*}"
  grep -qxF "$version" <<<"$APPLIED" || PENDING+=("$file")
done

if [[ ${#PENDING[@]} -eq 0 ]]; then
  log "Up to date: $TARGET has all $(grep -c . <<<"$APPLIED") migrations applied"
  exit 0
fi

printf '→ Target:  %s\n' "$TARGET"
printf '→ Pending: %d migration(s)\n' "${#PENDING[@]}"
for file in "${PENDING[@]}"; do printf '    %s\n' "$(basename "$file")"; done

if [[ "$DRY_RUN" -eq 1 ]]; then
  log "Dry run — nothing was applied"
  exit 0
fi

if [[ "$ASSUME_YES" -ne 1 ]]; then
  read -r -p "Apply to the database above? [y/N] " reply
  [[ "$reply" == [yY] ]] || die "Aborted"
fi

# ─── Apply ──────────────────────────────────────────────────────────────────

for file in "${PENDING[@]}"; do
  base="$(basename "$file" .sql)"
  version="${base%%_*}"
  name="${base#*_}"

  # CREATE INDEX CONCURRENTLY cannot run inside a transaction block. Those
  # migrations are applied unwrapped, so a failure halfway leaves the ledger
  # unwritten and the next run replays the file -- which is why every statement
  # in them is guarded with IF NOT EXISTS.
  record="INSERT INTO $LEDGER_TABLE (version, name) VALUES ('$version', '$name')"

  if grep -qi "CONCURRENTLY" "$file"; then
    log "$base (no transaction: uses CONCURRENTLY)"
    psql "$DB_URL" -v ON_ERROR_STOP=1 -q -f "$file" -c "$record"
  else
    log "$base"
    psql "$DB_URL" -v ON_ERROR_STOP=1 -q --single-transaction -f "$file" -c "$record"
  fi
done

log "Applied ${#PENDING[@]} migration(s) to $TARGET"

# PostgREST caches the schema at boot and will not see a new table, column or
# function until it reloads. Until then the backend answers
# "Could not find the 'x' column of 'y' in the schema cache" — a 500 that looks
# like a code bug and is not one.
#
# `NOTIFY pgrst, 'reload schema'` is the documented way and does NOT work here:
# PostgREST connects through Neon's pooler, which is PgBouncer in transaction
# mode, and LISTEN/NOTIFY does not cross it. So the only reliable trigger is
# restarting the service.
#
# Locally that is this script's job, not the reader's. Printing the command and
# trusting it gets run is how `0004_dokploy_servers_instance_type` reached a
# deploy as "Could not find the 'instance_type' column ... in the schema cache"
# on a database that had the column: `docker compose up -d --build` rebuilds the
# backend and leaves an already-running postgrest container untouched, so the
# cache outlives the migration with nothing on screen to say so.
printf '\n'
if command -v docker >/dev/null 2>&1 && [[ -n "$(docker compose ps -q postgrest 2>/dev/null)" ]]; then
  log "Restarting the local postgrest container to reload its schema cache..."
  if docker compose restart postgrest >/dev/null 2>&1; then
    log "✓ Local PostgREST restarted"
  else
    log "✗ Could not restart it. Run: docker compose restart postgrest"
  fi
else
  log "PostgREST must reload its schema cache before the backend can see this change:"
  log "  local:   docker compose restart postgrest"
fi
log "Railway: restart the postgrest service there too, before deploying the backend."
log "Skip it only if no migration above added or renamed a table, column or function."
