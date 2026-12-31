#!/usr/bin/env bash
# Phase A (run from a tree carrying the CURRENT baseline package + all migrations):
#   rb_pkg   = the three baseline payloads only, applied with psql (dump-format calibration)
#   rb_a     = governed `cli.mjs fresh` = current baseline + every Flyway migration (the source)
#   rb_a_src = copy of rb_a with the four governance objects removed (what the new schema.sql is cut from)
# Leaves rb_a in the isolated test container for phase B (re-registration rehearsal).
source "$(dirname "$0")/lib.sh"
rb_pgpass
IDENTITY_SQL="$RB_ROOT/scripts/test-db/init/99-sara-test-identity.sql"

echo "== rb_pkg: payloads only"
rb_prepare_empty sara_test_rehearsal_rb_pkg
for f in platform-and-roles schema reference-seeds; do
  rb_psql sara_test_rehearsal_rb_pkg -q --single-transaction < "$RB_ROOT/database/schema-v1/$f.sql" > /dev/null
done
rb_dump_schema sara_test_rehearsal_rb_pkg "$RB_OUT/a-pkg-schema.raw.sql"
rb_dump_data sara_test_rehearsal_rb_pkg "$RB_OUT/a-pkg-data.sql"

echo "== rb_a: governed fresh (baseline + all migrations)"
rb_prepare_empty sara_test_rehearsal_rb_a
rb_cli sara_test_rehearsal_rb_a fresh 2>&1 | tail -n 40 > "$RB_OUT/a-fresh.log"
rb_history sara_test_rehearsal_rb_a "$RB_OUT/a-history.txt"
wc -l < "$RB_OUT/a-history.txt"

echo "== rb_a_src: strip governance objects, dump"
rb_create_from sara_test_rehearsal_rb_a sara_test_rehearsal_rb_a_src
rb_psql sara_test_rehearsal_rb_a_src -q <<'SQL'
BEGIN;
DROP FUNCTION public.sara_schema_v1_history_prefix_matches(integer, text);
DROP FUNCTION public.sara_schema_v1_status();
DROP FUNCTION public.sara_schema_v1_origin();
DROP TABLE public.sara_v1_epoch;
DROP SCHEMA sara_migrations CASCADE;
COMMIT;
SQL
rb_dump_schema sara_test_rehearsal_rb_a_src "$RB_OUT/a-schema.raw.sql"
rb_dump_data sara_test_rehearsal_rb_a_src "$RB_OUT/a-data.sql"
rb_row_counts sara_test_rehearsal_rb_a_src "$RB_OUT/a-rowcounts.tsv"
rb_drop sara_test_rehearsal_rb_a_src

echo "== rb_a: semantic inventory (identity marker added, as the harness does)"
rb_create_from sara_test_rehearsal_rb_a sara_test_rehearsal_rb_a_inv
rb_psql sara_test_rehearsal_rb_a_inv -q < "$IDENTITY_SQL" > /dev/null
rb_inventory sara_test_rehearsal_rb_a_inv "$RB_OUT/a-inventory.json"
rb_drop sara_test_rehearsal_rb_a_inv
rb_drop sara_test_rehearsal_rb_pkg
echo "== phase A done"
