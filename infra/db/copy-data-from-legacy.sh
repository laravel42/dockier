#!/usr/bin/env bash
# Copy the data of schema `public` from the legacy Supabase database into the
# target database, which must already have the schema applied.
#
#   LEGACY_SUPABASE_DB_URL  source (read-only; nothing is written there)
#   MIGRATE_URL             target, direct connection
#
# Exists as a script rather than a one-off because the cutover is rehearsed
# before it is performed, and a rehearsal that is not the same procedure proves
# nothing.
#
# Foreign keys are dropped and re-added around the load. Neon does not allow
# `session_replication_role = replica` and `pg_restore --disable-triggers` needs
# a superuser, so without this the load fails on whichever table pg_dump happens
# to emit before its parent. Re-adding validates every row, so referential
# integrity is still checked -- just at the end instead of per statement.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

log() { printf '→ %s\n' "$*"; }
die() {
  printf '✗ %s\n' "$*" >&2
  exit 1
}

ASSUME_YES=0
for arg in "$@"; do
  case "$arg" in
    -y | --yes) ASSUME_YES=1 ;;
    *) die "Unknown argument: $arg (supported: -y/--yes)" ;;
  esac
done

for bin in psql pg_dump pg_restore; do
  command -v "$bin" >/dev/null 2>&1 || die "Missing $bin. brew install postgresql@18"
done

# Read .env without sourcing it: a connection URL contains `&`, which the shell
# reads as a background operator. See infra/setup-external-db.sh for the full story.
env_value() {
  local key="$1" line
  [[ -f "$ROOT_DIR/.env" ]] || return 0
  line=$(grep -m1 -E "^[[:space:]]*${key}=" "$ROOT_DIR/.env" || true)
  [[ -n "$line" ]] || return 0
  line="${line#*=}"
  line="${line%$'\r'}"
  if [[ "$line" == \"*\" || "$line" == \'*\' ]]; then line="${line:1:${#line}-2}"; fi
  printf '%s' "$line"
}

SRC="$(env_value LEGACY_SUPABASE_DB_URL)"
DST="$(env_value MIGRATE_URL)"
[[ -n "$SRC" ]] || die "Set LEGACY_SUPABASE_DB_URL in .env (the Supabase source)"
[[ -n "$DST" ]] || die "Set MIGRATE_URL in .env (the target)"

host_of() { printf '%s' "$1" | sed -E 's#^[a-z+]+://[^@]*@##; s#\?.*$##'; }
SRC_HOST="$(host_of "$SRC")"
DST_HOST="$(host_of "$DST")"
[[ "$SRC_HOST" != "$DST_HOST" ]] || die "Source and target are the same database: $SRC_HOST"

WORK="dumps/copy-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$WORK"

# ─── Pre-flight ─────────────────────────────────────────────────────────────

TARGET_TABLES=$(psql "$DST" -At -v ON_ERROR_STOP=1 -c \
  "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'")
[[ "$TARGET_TABLES" -gt 0 ]] ||
  die "Target has no tables in public. Run pnpm db:migrate first."

TARGET_ROWS=$(psql "$DST" -At -v ON_ERROR_STOP=1 -c \
  "SELECT coalesce(sum(n_live_tup), 0) FROM pg_stat_user_tables WHERE schemaname = 'public'")

printf '→ Source: %s (read-only)\n' "$SRC_HOST"
printf '→ Target: %s — %s tables, ~%s rows\n' "$DST_HOST" "$TARGET_TABLES" "$TARGET_ROWS"
printf '→ Every row in the target public schema will be DELETED and replaced.\n'

if [[ "$ASSUME_YES" -ne 1 ]]; then
  read -r -p "Continue? [y/N] " reply
  [[ "$reply" == [yY] ]] || die "Aborted"
fi

# ─── Dump ───────────────────────────────────────────────────────────────────

log "Dumping public data from the source"
pg_dump "$SRC" --schema=public --data-only --no-owner --no-privileges \
  -Fc -f "$WORK/public-data.dump"

# The four Supabase-era foreign keys still point at auth.users, so the stub has to
# hold the referenced ids or re-adding those constraints fails. Dropped again by the
# migration that re-points them at public.users.
log "Dumping auth.users (referenced by 4 foreign keys)"
psql "$SRC" -At -v ON_ERROR_STOP=1 -c "COPY (
  SELECT id, email, raw_user_meta_data, created_at FROM auth.users
) TO STDOUT" > "$WORK/auth-users.tsv"

psql "$SRC" -At -F'|' -v ON_ERROR_STOP=1 -c "
  SELECT relname, n_live_tup FROM pg_stat_user_tables
  WHERE schemaname = 'public' ORDER BY relname" > "$WORK/rowcounts-source.txt"

# ─── Drop foreign keys ──────────────────────────────────────────────────────

log "Saving and dropping foreign keys on the target"
psql "$DST" -At -v ON_ERROR_STOP=1 -c "
  SELECT 'ALTER TABLE ' || quote_ident(n.nspname) || '.' || quote_ident(t.relname)
      || ' ADD CONSTRAINT ' || quote_ident(c.conname) || ' ' || pg_get_constraintdef(c.oid) || ';'
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE c.contype = 'f' AND n.nspname = 'public'" > "$WORK/fk-restore.sql"

FK_COUNT=$(grep -c . "$WORK/fk-restore.sql")
[[ "$FK_COUNT" -gt 0 ]] || die "Found no foreign keys on the target; refusing to continue blind"
log "$FK_COUNT foreign keys saved to $WORK/fk-restore.sql"

psql "$DST" -At -v ON_ERROR_STOP=1 -c "
  SELECT 'ALTER TABLE ' || quote_ident(n.nspname) || '.' || quote_ident(t.relname)
      || ' DROP CONSTRAINT ' || quote_ident(c.conname) || ';'
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE c.contype = 'f' AND n.nspname = 'public'" > "$WORK/fk-drop.sql"

psql "$DST" -v ON_ERROR_STOP=1 -q --single-transaction -f "$WORK/fk-drop.sql"

# ─── Load ───────────────────────────────────────────────────────────────────

log "Truncating the target public schema"
psql "$DST" -v ON_ERROR_STOP=1 -qAt --single-transaction -c "
DO \$\$
DECLARE stmt text;
BEGIN
  SELECT 'TRUNCATE TABLE ' || string_agg(format('%I.%I', schemaname, tablename), ', ')
    INTO stmt
  FROM pg_tables WHERE schemaname = 'public';
  IF stmt IS NOT NULL THEN EXECUTE stmt; END IF;
END \$\$;"

# The trigger from migration 0027 writes a public.profiles row for every insert
# into auth.users. Left enabled it manufactures rows that then collide with the
# profiles data being restored, so the load must not fire it. (The trigger and the
# profiles table both go away in the migration that removes the auth shims.)
log "Loading auth.users stub (trigger on_auth_user_created disabled)"
psql "$DST" -v ON_ERROR_STOP=1 -q --single-transaction \
  -c "ALTER TABLE auth.users DISABLE TRIGGER on_auth_user_created" \
  -c "TRUNCATE TABLE auth.users" \
  -c "\\copy auth.users (id, email, raw_user_meta_data, created_at) FROM '$WORK/auth-users.tsv'" \
  -c "ALTER TABLE auth.users ENABLE TRIGGER on_auth_user_created"

log "Loading public data"
pg_restore --data-only -f - "$WORK/public-data.dump" |
  psql "$DST" -v ON_ERROR_STOP=1 -q --single-transaction

# ─── Re-add foreign keys ────────────────────────────────────────────────────

log "Re-adding foreign keys (this validates every row)"
psql "$DST" -v ON_ERROR_STOP=1 -q --single-transaction -f "$WORK/fk-restore.sql"

RESTORED=$(psql "$DST" -At -v ON_ERROR_STOP=1 -c "
  SELECT count(*) FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE c.contype = 'f' AND n.nspname = 'public'")
[[ "$RESTORED" -eq "$FK_COUNT" ]] ||
  die "Only $RESTORED of $FK_COUNT foreign keys are back. Re-apply $WORK/fk-restore.sql by hand."

# ─── Verify ─────────────────────────────────────────────────────────────────

psql "$DST" -v ON_ERROR_STOP=1 -q -c "ANALYZE"
psql "$DST" -At -F'|' -v ON_ERROR_STOP=1 -c "
  SELECT relname, n_live_tup FROM pg_stat_user_tables
  WHERE schemaname = 'public' ORDER BY relname" > "$WORK/rowcounts-target.txt"

if diff -u "$WORK/rowcounts-source.txt" "$WORK/rowcounts-target.txt" > "$WORK/rowcounts.diff"; then
  log "Row counts match on all $TARGET_TABLES tables"
  log "Done. Working files in $WORK"
else
  printf '✗ Row counts differ:\n' >&2
  cat "$WORK/rowcounts.diff" >&2
  die "Compare against $WORK/rowcounts-source.txt before trusting this copy"
fi
