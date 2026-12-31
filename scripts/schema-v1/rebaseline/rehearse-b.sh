#!/usr/bin/env bash
# Phase B (run from the re-baselined tree: new package, database/migrations/ holding only README):
#   rb_b    governed `cli.mjs fresh` from the NEW package alone            -> compare with rb_a
#   rb_reg  copy of phase A's rb_a (old package + 61 migrations + fixtures) re-registered in place
#           with scripts/db-v1/rebaseline-registration.sql                  -> verify, readiness
#   rb_b2   fresh from the new package plus one probe migration            -> Flyway continues
source "$(dirname "$0")/lib.sh"
rb_pgpass
IDENTITY_SQL="$RB_ROOT/scripts/test-db/init/99-sara-test-identity.sql"
FIXTURES_SQL="$RB_ROOT/scripts/test-db/fixtures.sql"
: "${PRIOR_PACKAGE_SHA256:?}" "${PRIOR_HISTORY_SHA256:?}" "${PRIOR_ROW_COUNT:?}"
NEXT_PACKAGE_SHA256="$(node -p 'require("./database/schema-v1/manifest.json").sha256')"
NEXT_HISTORY_SHA256="$(node -p 'require("./scripts/db-v1/expected-history.generated.json").flyway_history_sha256')"
step() { echo "== $*"; }
# psql runs inside the container and reads stdin, so the one \ir include is expanded here.
REGISTRATION_SQL="$RB_OUT/rebaseline-registration.expanded.sql"
sed -e '/^\\ir rebaseline-canonical-checks.sql$/{r '"$RB_ROOT"'/scripts/db-v1/rebaseline-canonical-checks.sql' -e 'd}' \
  "$RB_ROOT/scripts/db-v1/rebaseline-registration.sql" > "$REGISTRATION_SQL"
grep -q '^\\ir ' "$REGISTRATION_SQL" && { echo "include not expanded"; exit 1; }

readiness() { # what Core's DatabaseService compares, read as sara_app
  rb_psql "$1" -At -F '|' -c "SET ROLE sara_app; SELECT schema_epoch, baseline_package_sha256, flyway_history_sha256 FROM public.sara_schema_v1_status()"
}

step "rb_b: governed fresh from the new package alone"
rb_prepare_empty sara_test_rehearsal_rb_b
rb_cli sara_test_rehearsal_rb_b fresh > "$RB_OUT/b-fresh.log" 2>&1 || { tail -40 "$RB_OUT/b-fresh.log"; exit 1; }
tail -5 "$RB_OUT/b-fresh.log"
rb_history sara_test_rehearsal_rb_b "$RB_OUT/b-history.txt"; cat "$RB_OUT/b-history.txt"
echo "b readiness: $(readiness sara_test_rehearsal_rb_b)"
rb_cli sara_test_rehearsal_rb_b verify > "$RB_OUT/b-verify.log" 2>&1; echo "b cli verify exit=$?"
rb_cli sara_test_rehearsal_rb_b status > "$RB_OUT/b-status.log" 2>&1; echo "b cli status exit=$?"

step "rb_b: dumps (same strip as phase A)"
rb_create_from sara_test_rehearsal_rb_b sara_test_rehearsal_rb_b_src
rb_psql sara_test_rehearsal_rb_b_src -q <<'SQL'
BEGIN;
DROP FUNCTION public.sara_schema_v1_history_prefix_matches(integer, text);
DROP FUNCTION public.sara_schema_v1_status();
DROP FUNCTION public.sara_schema_v1_origin();
DROP TABLE public.sara_v1_epoch;
DROP SCHEMA sara_migrations CASCADE;
COMMIT;
SQL
rb_dump_schema sara_test_rehearsal_rb_b_src "$RB_OUT/b-schema.raw.sql"
rb_dump_data sara_test_rehearsal_rb_b_src "$RB_OUT/b-data.sql"
rb_row_counts sara_test_rehearsal_rb_b_src "$RB_OUT/b-rowcounts.tsv"
rb_drop sara_test_rehearsal_rb_b_src
( cd "$RB_ROOT" && node --input-type=module -e '
import { normalizeSchemaDump } from "./scripts/schema-v1/build-baseline-package.mjs"
import { readFileSync } from "node:fs"
const dumped = normalizeSchemaDump(readFileSync(process.argv[1], "utf8"))
const committed = readFileSync("database/schema-v1/schema.sql", "utf8")
console.log("fixed point: normalize(pg_dump(fresh from new package)) === schema.sql:", dumped === committed)
if (dumped !== committed) process.exitCode = 1' "$RB_OUT/b-schema.raw.sql" )
diff <(grep '^INSERT' "$RB_OUT/a-data.sql" | sort) <(grep '^INSERT' "$RB_OUT/b-data.sql" | sort) > /dev/null && echo "data: every public row of rb_a equals rb_b ($(grep -c '^INSERT' "$RB_OUT/b-data.sql") rows)"
cmp -s "$RB_OUT/a-rowcounts.tsv" "$RB_OUT/b-rowcounts.tsv" && echo "row counts: identical across $(wc -l < "$RB_OUT/b-rowcounts.tsv") public tables"
rb_create_from sara_test_rehearsal_rb_b sara_test_rehearsal_rb_b_inv
rb_psql sara_test_rehearsal_rb_b_inv -q < "$IDENTITY_SQL" > /dev/null 2>&1
rb_inventory sara_test_rehearsal_rb_b_inv "$RB_OUT/b-inventory.json"
( cd "$RB_ROOT" && node scripts/test-db/schema-v1-semantic-inventory.mjs compare --fresh database/schema-v1/semantic-inventory.generated.json --upgrade "$RB_OUT/b-inventory.json" --platform-variance exact 2>&1 | tail -n 1 | cut -c1-200 )
rb_drop sara_test_rehearsal_rb_b_inv

step "rb_reg: registered cluster (phase A build + fixtures) re-registered in place"
rb_create_from sara_test_rehearsal_rb_a sara_test_rehearsal_rb_reg
rb_psql sara_test_rehearsal_rb_reg -q < "$IDENTITY_SQL" > /dev/null 2>&1
rb_psql sara_test_rehearsal_rb_reg -q < "$FIXTURES_SQL" > "$RB_OUT/reg-fixtures.log" 2>&1 || { echo "fixtures on rb_reg failed"; tail "$RB_OUT/reg-fixtures.log"; }
rb_row_counts sara_test_rehearsal_rb_reg "$RB_OUT/reg-rowcounts-before.tsv"
echo "reg readiness before: $(readiness sara_test_rehearsal_rb_reg)"
set +e
rb_cli sara_test_rehearsal_rb_reg verify > "$RB_OUT/reg-verify-before.log" 2>&1; echo "reg cli verify BEFORE re-registration (new tree, expect refusal) exit=$?"; tail -2 "$RB_OUT/reg-verify-before.log"
set -e
rb_psql sara_test_rehearsal_rb_reg \
  -v prior_package_sha256="$PRIOR_PACKAGE_SHA256" -v prior_history_sha256="$PRIOR_HISTORY_SHA256" \
  -v prior_row_count="$PRIOR_ROW_COUNT" -v next_package_sha256="$NEXT_PACKAGE_SHA256" \
  -v next_history_sha256="$NEXT_HISTORY_SHA256" < "$REGISTRATION_SQL"
echo "reg readiness after: $(readiness sara_test_rehearsal_rb_reg)"
rb_row_counts sara_test_rehearsal_rb_reg "$RB_OUT/reg-rowcounts-after.tsv"
cmp "$RB_OUT/reg-rowcounts-before.tsv" "$RB_OUT/reg-rowcounts-after.tsv" && echo "reg row counts identical before/after ($(wc -l < "$RB_OUT/reg-rowcounts-after.tsv") tables, $(awk -F'\t' '{s+=$2} END {print s}' "$RB_OUT/reg-rowcounts-after.tsv") rows)"
rb_history sara_test_rehearsal_rb_reg "$RB_OUT/reg-history.txt"; cat "$RB_OUT/reg-history.txt"
rb_psql sara_test_rehearsal_rb_reg -At -c "SELECT count(*) FROM sara_migrations.flyway_schema_history_folded"
set +e
rb_cli sara_test_rehearsal_rb_reg verify > "$RB_OUT/reg-verify.log" 2>&1; echo "reg cli verify exit=$?"
rb_cli sara_test_rehearsal_rb_reg status > "$RB_OUT/reg-status.log" 2>&1; echo "reg cli status exit=$?"
rb_env_run sara_test_rehearsal_rb_reg node "$RB_ROOT/scripts/test-db/schema-v1-semantic-inventory.mjs" drift > "$RB_OUT/reg-db-verify.log" 2>&1; echo "reg db:verify (drift vs committed inventory) exit=$?"; tail -1 "$RB_OUT/reg-db-verify.log"
step "re-registration is refused a second time"
rb_psql sara_test_rehearsal_rb_reg \
  -v prior_package_sha256="$PRIOR_PACKAGE_SHA256" -v prior_history_sha256="$PRIOR_HISTORY_SHA256" \
  -v prior_row_count="$PRIOR_ROW_COUNT" -v next_package_sha256="$NEXT_PACKAGE_SHA256" \
  -v next_history_sha256="$NEXT_HISTORY_SHA256" < "$REGISTRATION_SQL"; echo "second run exit=$?"
set -e

step "rollback without restore, then re-register again"
rb_psql sara_test_rehearsal_rb_reg \
  -v prior_package_sha256="$PRIOR_PACKAGE_SHA256" -v prior_history_sha256="$PRIOR_HISTORY_SHA256" \
  -v prior_row_count="$PRIOR_ROW_COUNT" -v next_package_sha256="$NEXT_PACKAGE_SHA256" \
  < "$RB_ROOT/scripts/db-v1/rebaseline-rollback.sql"; echo "rollback exit=$?"
echo "reg readiness after rollback (expect prior digests): $(readiness sara_test_rehearsal_rb_reg)"
rb_row_counts sara_test_rehearsal_rb_reg "$RB_OUT/reg-rowcounts-rollback.tsv"
cmp -s "$RB_OUT/reg-rowcounts-before.tsv" "$RB_OUT/reg-rowcounts-rollback.tsv" && echo "reg row counts identical after rollback"
rb_psql sara_test_rehearsal_rb_reg \
  -v prior_package_sha256="$PRIOR_PACKAGE_SHA256" -v prior_history_sha256="$PRIOR_HISTORY_SHA256" \
  -v prior_row_count="$PRIOR_ROW_COUNT" -v next_package_sha256="$NEXT_PACKAGE_SHA256" \
  -v next_history_sha256="$NEXT_HISTORY_SHA256" < "$REGISTRATION_SQL" | tail -n 1; echo "re-registration after rollback exit=$?"
echo "reg readiness: $(readiness sara_test_rehearsal_rb_reg)"
rb_cli sara_test_rehearsal_rb_reg verify > /dev/null 2>&1; echo "reg cli verify exit=$?"

step "rb_reg vs rb_b: semantic inventory of the re-registered cluster"
rb_create_from sara_test_rehearsal_rb_reg sara_test_rehearsal_rb_reg_inv
rb_inventory sara_test_rehearsal_rb_reg_inv "$RB_OUT/reg-inventory.json"
rb_drop sara_test_rehearsal_rb_reg_inv
rb_drop sara_test_rehearsal_rb_reg

step "rb_b2: one later migration on top of the new baseline"
PROBE="$RB_ROOT/database/migrations/V20261005900000__rebaseline_probe.sql"
cp "$RB_ROOT/scripts/db-v1/expected-history.generated.json" "$RB_OUT/.expected-history.keep"
printf -- "-- rehearsal probe, never committed\nSELECT 1;\n" > "$PROBE"
node "$RB_ROOT/scripts/db-v1/generate-expected-history.mjs" --write
rb_prepare_empty sara_test_rehearsal_rb_b2
set +e
rb_cli sara_test_rehearsal_rb_b2 fresh > "$RB_OUT/b2-fresh.log" 2>&1; echo "b2 fresh exit=$?"
set -e
rb_history sara_test_rehearsal_rb_b2 "$RB_OUT/b2-history.txt"; cat "$RB_OUT/b2-history.txt"
rm -f "$PROBE"; cp "$RB_OUT/.expected-history.keep" "$RB_ROOT/scripts/db-v1/expected-history.generated.json"; rm -f "$RB_OUT/.expected-history.keep"
rb_drop sara_test_rehearsal_rb_b2
rb_drop sara_test_rehearsal_rb_b
echo "== phase B done (rb_a kept until the report is written)"
