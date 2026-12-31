# Shared helpers for the Schema V1 re-baselining rehearsal. Sourced only from inside
# `pnpm test-db run --mode schema-v1 -- ...`, so the isolated test container on 25432 is up and
# owned by that lifecycle. Every database this file touches matches sara_test_rehearsal_rb*.
set -euo pipefail

RB_CONTAINER="sara-postgres-test"
RB_HOST="127.0.0.1"
RB_PORT="25432"
RB_USER="supabase_admin"
RB_PASSWORD_FILE="/srv/sara/.sara-test-postgres/state/postgres-password"
RB_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
: "${RB_OUT:?RB_OUT (evidence directory) is required}"
mkdir -p "$RB_OUT"

rb_guard() {
  [[ "$1" =~ ^sara_test_rehearsal_rb[a-z0-9_]*$ ]] || { echo "unsafe database name $1" >&2; exit 64; }
}

rb_psql() { # rb_psql <db> [psql args...]  (inside the container, local trust as in sara-test-db)
  local db="$1"; shift; rb_guard "$db"
  docker exec -i "$RB_CONTAINER" psql -X -h "$RB_HOST" -v ON_ERROR_STOP=1 -U "$RB_USER" -d "$db" "$@"
}

rb_drop() {
  rb_guard "$1"
  docker exec "$RB_CONTAINER" dropdb -h "$RB_HOST" -U "$RB_USER" --maintenance-db=postgres --if-exists --force "$1"
}

rb_create_from() { # rb_create_from <source> <target>
  rb_guard "$2"; rb_drop "$2"
  docker exec "$RB_CONTAINER" createdb -h "$RB_HOST" -U "$RB_USER" --maintenance-db=postgres --template="$1" "$2"
}

# Same SQL as prepare_baseline_clone in scripts/test-db/sara-test-db (marker moved into
# sara_test_control, public dropped so the baseline creates it).
rb_prepare_empty() {
  local db="$1"
  rb_create_from sara_test_base "$db"
  rb_psql "$db" -q <<'SQL'
BEGIN;
CREATE SCHEMA sara_test_control AUTHORIZATION supabase_admin;
CREATE TABLE sara_test_control.server_identity (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  identity TEXT NOT NULL
);
ALTER TABLE sara_test_control.server_identity OWNER TO supabase_admin;
INSERT INTO sara_test_control.server_identity (singleton, identity)
SELECT singleton, identity FROM public.sara_test_server_identity;
REVOKE ALL ON SCHEMA sara_test_control FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE sara_test_control.server_identity FROM PUBLIC, anon, authenticated, sara_app;
DROP SCHEMA public CASCADE;
COMMIT;
SQL
}

rb_pgpass() {
  umask 077
  RB_PGPASS="$(mktemp "$RB_OUT/.pgpass.XXXXXX")"
  printf '%s:%s:*:%s:%s\n' "$RB_HOST" "$RB_PORT" "$RB_USER" "$(cat "$RB_PASSWORD_FILE")" > "$RB_PGPASS"
  trap 'rm -f "$RB_PGPASS"' EXIT
  export PGPASSFILE="$RB_PGPASS"
}

rb_cli() { # rb_cli <db> <command>   runs scripts/db-v1/cli.mjs exactly like run_schema_v1_command
  rb_env_run "$1" node "$RB_ROOT/scripts/db-v1/cli.mjs" "$2"
}

rb_env_run() { # rb_env_run <db> <cmd...>   runs a command with the disposable SARA_DB_V1_* target env
  local db="$1" identity url; shift
  rb_guard "$db"
  url="postgresql://$RB_USER@$RB_HOST:$RB_PORT/$db"
  identity="$(psql -X "$url" -At -F '|' -v ON_ERROR_STOP=1 -c \
    "SELECT current_database()::text, current_user::text, d.oid::text,
            pg_catalog.inet_server_addr()::text, pg_catalog.inet_server_port()::text,
            c.system_identifier::text
       FROM pg_catalog.pg_database d CROSS JOIN pg_catalog.pg_control_system() c
      WHERE d.datname = current_database()")"
  local o_db o_role o_oid o_addr o_port o_sys
  IFS='|' read -r o_db o_role o_oid o_addr o_port o_sys <<< "$identity"
  SARA_DB_V1_DATABASE_URL="$url" \
  SARA_DB_V1_DATABASE_PASSWORD_FILE="$RB_PASSWORD_FILE" \
  SARA_DB_V1_TARGET_CLASS='disposable' \
  SARA_DB_V1_EXPECT_DATABASE="$o_db" \
  SARA_DB_V1_EXPECT_ROLE="$o_role" \
  SARA_DB_V1_EXPECT_SERVER_ADDRESS="$o_addr" \
  SARA_DB_V1_EXPECT_SERVER_PORT="$o_port" \
  SARA_DB_V1_EXPECT_SYSTEM_IDENTIFIER="$o_sys" \
  SARA_DB_V1_EXPECT_DATABASE_OID="$o_oid" \
  SARA_DB_V1_DISPOSABLE_PROOF="disposable:$o_sys:$o_oid" \
    timeout --signal=TERM --kill-after=10 1200 "$@"
}

# pg_dump 17.6 from the pinned image (inside the test container), in the exact shape
# build-baseline-package.mjs normalizes: public plus the four dump-owned extensions.
rb_dump_schema() { # rb_dump_schema <db> <out>
  rb_guard "$1"
  docker exec "$RB_CONTAINER" pg_dump -h "$RB_HOST" -U "$RB_USER" -d "$1" --schema-only \
    --schema=public --extension=btree_gist --extension=pageinspect --extension=unaccent --extension=vector \
    --exclude-table=public.sara_v1_epoch --exclude-table=public.sara_test_server_identity \
    > "$2"
}

rb_dump_data() { # rb_dump_data <db> <out>   deterministic, data only, public only
  rb_guard "$1"
  docker exec "$RB_CONTAINER" pg_dump -h "$RB_HOST" -U "$RB_USER" -d "$1" --data-only \
    --schema=public --exclude-table=public.sara_v1_epoch --exclude-table=public.sara_test_server_identity \
    --column-inserts --rows-per-insert=1 > "$2"
}

rb_row_counts() { # rb_row_counts <db> <out>   exact row count of every public base table
  rb_guard "$1"
  rb_psql "$1" -At > "$2" <<'SQL'
SELECT format('SELECT %L || E''\t'' || count(*) FROM %I.%I;', c.relname, n.nspname, c.relname)
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND c.relname NOT IN ('sara_test_server_identity')
 ORDER BY c.relname
\gexec
SQL
}

rb_inventory() { # rb_inventory <db> <out>   semantic inventory capture (needs public.sara_test_server_identity)
  local db="$1" out="$2"
  rb_guard "$db"
  TEST_DATABASE_URL="postgresql://$RB_USER:$(cat "$RB_PASSWORD_FILE")@$RB_HOST:$RB_PORT/$db" \
    node "$RB_ROOT/scripts/test-db/schema-v1-semantic-inventory.mjs" capture --output "$out"
}

rb_history() { # rb_history <db> <out>
  rb_guard "$1"
  rb_psql "$1" -At -F '|' -c "SELECT installed_rank, version, description, type, script, checksum, installed_by, success FROM sara_migrations.flyway_schema_history ORDER BY installed_rank" > "$2"
  rb_psql "$1" -At -F '|' -c "SELECT * FROM public.sara_schema_v1_status()" >> "$2"
}
