#!/usr/bin/env bash
# An internal task slice 1 proof: sara_platform_admin as a real LOGIN role, compat phase.
# Every statement runs inside BEGIN ... ROLLBACK: nothing is written. Credentials are never embedded here
# and never printed: pass libpq conninfo WITHOUT a password and give passwords through the environment
# (or .pgpass / PGSERVICE).
#
#   PROOF_ADMIN_PASSWORD=... PROOF_APP_PASSWORD=... [PROOF_SUPER_PASSWORD=...] \
#     scripts/db-v1/platform-admin-login-role-proof.sh \
#       --admin 'host=127.0.0.1 port=55322 dbname=postgres user=sara_platform_admin' \
#       --app   'host=127.0.0.1 port=55322 dbname=postgres user=sara_app' \
#       [--super 'host=127.0.0.1 port=55322 dbname=postgres user=supabase_admin']
#
# --admin / --app are real logins. --super (optional, a superuser login) additionally seeds rows inside
# the rolled-back transaction, so the cross-tenant SELECT checks are not vacuous on an empty table and the
# strict INSERT checks reach the RLS policy itself instead of the scope triggers.
# The last section (24.3 slice 1b) needs V20261114050000__platform_admin_worker_policies_exact.sql applied: before
# it, the two worker policies still accept 1/yes/on and those checks FAIL by design.
# Exit status 0 = every check passed.
set -euo pipefail

ADMIN='' APP='' SUPER=''
while [ $# -gt 0 ]; do
  case "$1" in
    --admin) ADMIN="${2:?--admin needs a conninfo}"; shift 2 ;;
    --app) APP="${2:?--app needs a conninfo}"; shift 2 ;;
    --super) SUPER="${2:?--super needs a conninfo}"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$ADMIN" ] && [ -n "$APP" ] || { echo "usage: $0 --admin <conninfo> --app <conninfo> [--super <conninfo>]" >&2; exit 2; }

FAILS=0
pass() { echo "PASS $1"; }
fail() { echo "FAIL $1${2:+: $2}"; FAILS=$((FAILS + 1)); }

# run <conninfo> <password> <sql-file-content>; stdout+stderr merged so NOTICE lines are visible to checks.
run() {
  local conninfo="$1" password="$2" sql="$3"
  if [ -n "$password" ]; then
    PGPASSWORD="$password" psql -X -q -At -v ON_ERROR_STOP=1 "$conninfo" -c "$sql" 2>&1
  else
    psql -X -q -At -v ON_ERROR_STOP=1 "$conninfo" -c "$sql" 2>&1
  fi
}

# expect_value <name> <conninfo> <password> <sql returning one line> <expected line>
expect_value() {
  local name="$1" out
  if out="$(run "$2" "$3" "$4")" && [ "$(printf '%s' "$out" | tail -n1)" = "$5" ]; then pass "$name"
  else fail "$name" "expected '$5', got '$(printf '%s' "$out" | tail -n1)'"; fi
}

# expect_denied <name> <conninfo> <password> <setup sql> <statement>: the statement must not succeed. Accepted
# denials: 42501 (RLS policy) or, for item/event inserts, the scope triggers that run BEFORE the policy check
# ('reconciliation batch is unavailable' / 'reconciliation item is unavailable', SQLSTATE 23503). The PASS line says
# which one fired. expect_denied_rls (below) accepts 42501 only.
expect_denied() {
  local name="$1" out via
  out="$(run "$2" "$3" "BEGIN; $4
DO \$proof\$ BEGIN
  $5;
  RAISE EXCEPTION 'NOT_DENIED' USING ERRCODE = 'P0001';
EXCEPTION
  WHEN insufficient_privilege THEN RAISE NOTICE 'PROOF_DENIED_RLS';
  WHEN foreign_key_violation THEN
    IF SQLERRM IN ('reconciliation batch is unavailable', 'reconciliation item is unavailable') THEN
      RAISE NOTICE 'PROOF_DENIED_TRIGGER';
    ELSE RAISE;
    END IF;
END \$proof\$;
ROLLBACK;")" || true
  if printf '%s' "$out" | grep -q 'PROOF_DENIED_RLS'; then via=42501
  elif printf '%s' "$out" | grep -q 'PROOF_DENIED_TRIGGER'; then via='scope trigger'
  fi
  if [ -n "${via:-}" ]; then pass "$name (denied by $via)"
  else fail "$name" "statement was not denied: $(printf '%s' "$out" | tr '\n' ' ' | cut -c1-200)"; fi
}

# expect_denied_rls <name> <conninfo> <password> <setup sql> <statement>: must raise exactly 42501.
expect_denied_rls() {
  local name="$1" out
  out="$(run "$2" "$3" "BEGIN; $4
DO \$proof\$ BEGIN
  $5;
  RAISE EXCEPTION 'NOT_DENIED' USING ERRCODE = 'P0001';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'PROOF_DENIED_RLS';
END \$proof\$;
ROLLBACK;")" || true
  if printf '%s' "$out" | grep -q 'PROOF_DENIED_RLS'; then pass "$name (denied by 42501)"
  else fail "$name" "statement was not denied with 42501: $(printf '%s' "$out" | tr '\n' ' ' | cut -c1-200)"; fi
}

ADMIN_PW="${PROOF_ADMIN_PASSWORD:-}" APP_PW="${PROOF_APP_PASSWORD:-}" SUPER_PW="${PROOF_SUPER_PASSWORD:-}"
# The batch table is unique on (resolved_provider, source_digest) and on idempotency_key. Every row therefore
# gets a random digest and key; batch_insert <tenant sql literal or NULL> builds one statement, so no two seeded
# rows (per tenant, per run, per call) can collide.
batch_insert() {
  local tenant="$1" id="${2:-gen_random_uuid()}" suffix
  suffix="$(date +%s)-$RANDOM$RANDOM"
  echo "INSERT INTO public.ai_usage_reconciliation_batch (id, idempotency_key, tenant_id, resolved_provider, source_kind, source_ref, source_digest, period_from, period_until, imported_at, created_by)
  VALUES ($id, 'proof-24-3-' || gen_random_uuid()::text, $tenant, 'proof', 'invoice', 'proof-' || coalesce(($tenant)::text, 'none') || '-$suffix', md5(gen_random_uuid()::text) || md5(gen_random_uuid()::text), now() - interval '1 day', now(), now(), 'proof')"
}
BATCH_INSERT="$(batch_insert NULL)"

echo "== sara_platform_admin (real login, legacy setting forced false) =="
expect_value "admin: session_user is the role" "$ADMIN" "$ADMIN_PW" \
  "BEGIN; SET LOCAL app.is_platform_admin = 'false'; SELECT session_user::text; ROLLBACK;" "sara_platform_admin"
expect_value "admin: app_is_platform_admin() and strict helper are true from the role alone" "$ADMIN" "$ADMIN_PW" \
  "BEGIN; SET LOCAL app.is_platform_admin = 'false'; SELECT (public.app_is_platform_admin() AND public.app_is_platform_admin_role_v1())::text; ROLLBACK;" "true"
expect_value "admin: select count(*) from tenant works (> 0 rows)" "$ADMIN" "$ADMIN_PW" \
  "BEGIN; SET LOCAL app.is_platform_admin = 'false'; SELECT (count(*) > 0)::text FROM public.tenant; ROLLBACK;" "true"
expect_value "admin: INSERT into ai_usage_reconciliation_batch is allowed (rolled back)" "$ADMIN" "$ADMIN_PW" \
  "BEGIN; SET LOCAL app.is_platform_admin = 'false'; $BATCH_INSERT; SELECT 'inserted'; ROLLBACK;" "inserted"

echo "== sara_app with the legacy setting (what any compromised app session can do) =="
expect_value "app: legacy setting still makes app_is_platform_admin() true (compat) but not the strict helper" "$APP" "$APP_PW" \
  "BEGIN; SET LOCAL app.is_platform_admin = 'true'; SELECT (public.app_is_platform_admin() AND NOT public.app_is_platform_admin_role_v1())::text; ROLLBACK;" "true"
expect_denied "app + flag: INSERT into ai_usage_reconciliation_batch is denied" "$APP" "$APP_PW" \
  "SET LOCAL app.is_platform_admin = 'true';" "$BATCH_INSERT"
expect_denied "app + flag: INSERT into ai_usage_reconciliation_item is denied" "$APP" "$APP_PW" \
  "SET LOCAL app.is_platform_admin = 'true';" "INSERT INTO public.ai_usage_reconciliation_item (tenant_id) VALUES (gen_random_uuid())"
expect_denied "app + flag: INSERT into ai_usage_reconciliation_event is denied" "$APP" "$APP_PW" \
  "SET LOCAL app.is_platform_admin = 'true';" "INSERT INTO public.ai_usage_reconciliation_event (tenant_id) VALUES (gen_random_uuid())"
for table in batch item event; do
  expect_value "app + flag + foreign tenant context: ai_usage_reconciliation_$table cross-tenant SELECT returns 0 rows" "$APP" "$APP_PW" \
    "BEGIN; SET LOCAL app.is_platform_admin = 'true'; SET LOCAL app.tenant_id = '00000000-0000-4000-8000-0000000000ff'; SELECT count(*)::text FROM public.ai_usage_reconciliation_$table WHERE tenant_id IS DISTINCT FROM '00000000-0000-4000-8000-0000000000ff'::uuid; ROLLBACK;" "0"
done

if [ -n "$SUPER" ]; then
  echo "== seeded cross-tenant check (superuser switches session_authorization; all rolled back) =="
  TENANTS="$(run "$SUPER" "$SUPER_PW" "SELECT id FROM public.tenant ORDER BY id LIMIT 2" || true)"
  TENANT_A="$(printf '%s\n' "$TENANTS" | sed -n 1p)"; TENANT_B="$(printf '%s\n' "$TENANTS" | sed -n 2p)"
  if [ -z "$TENANT_B" ]; then
    echo "SKIP seeded check: fewer than two tenants"
  else
    # One batch per tenant: the digest and source_ref differ per tenant and per run (see batch_insert).
    SEEDED="BEGIN;
SET LOCAL session_authorization = 'sara_platform_admin';
$(batch_insert "'$TENANT_A'::uuid");
$(batch_insert "'$TENANT_B'::uuid");
SET LOCAL session_authorization = 'sara_app';
SET LOCAL app.is_platform_admin = 'true';
SET LOCAL app.tenant_id = '$TENANT_A';"
    expect_value "seeded: sara_app + flag + tenant A context sees only tenant A's batch, none of tenant B's" "$SUPER" "$SUPER_PW" \
      "$SEEDED SELECT (count(*) FILTER (WHERE tenant_id = '$TENANT_A') >= 1 AND count(*) FILTER (WHERE tenant_id = '$TENANT_B') = 0)::text FROM public.ai_usage_reconciliation_batch; ROLLBACK;" "true"
    expect_value "seeded: sara_platform_admin sees both tenants' batches" "$SUPER" "$SUPER_PW" \
      "$SEEDED SET LOCAL session_authorization = 'sara_platform_admin'; SELECT (count(*) FILTER (WHERE tenant_id = '$TENANT_A') >= 1 AND count(*) FILTER (WHERE tenant_id = '$TENANT_B') >= 1)::text FROM public.ai_usage_reconciliation_batch; ROLLBACK;" "true"
    # Strict INSERT checks that reach the RLS policy itself: the batch/item exist (and are visible in tenant A's
    # context), so the scope triggers pass and only the WITH CHECK policy can deny, with 42501.
    SEED_ID="$(cat /proc/sys/kernel/random/uuid)"; SEED_ITEM="$(cat /proc/sys/kernel/random/uuid)"
    STRICT_SETUP="SET LOCAL session_authorization = 'sara_platform_admin';
$(batch_insert "'$TENANT_A'::uuid" "'$SEED_ID'::uuid");
INSERT INTO public.ai_usage_reconciliation_item (id, batch_id, tenant_id, resolved_provider, provider_record_id, sku, unit, occurred_at, evidence_available_at)
  VALUES ('$SEED_ITEM', '$SEED_ID', '$TENANT_A', 'proof', 'proof-item-1', 'proof-sku', 'token', now() - interval '1 hour', now());
SET LOCAL session_authorization = 'sara_app';
SET LOCAL app.is_platform_admin = 'true';
SET LOCAL app.tenant_id = '$TENANT_A';"
    expect_denied_rls "seeded: app + flag: INSERT into ai_usage_reconciliation_item (valid batch) is denied by the policy" "$SUPER" "$SUPER_PW" \
      "$STRICT_SETUP" "INSERT INTO public.ai_usage_reconciliation_item (batch_id, tenant_id, resolved_provider, provider_record_id, sku, unit, occurred_at, evidence_available_at) VALUES ('$SEED_ID', '$TENANT_A', 'proof', 'proof-item-2', 'proof-sku', 'token', now() - interval '1 hour', now())"
    expect_denied_rls "seeded: app + flag: INSERT into ai_usage_reconciliation_event (valid item) is denied by the policy" "$SUPER" "$SUPER_PW" \
      "$STRICT_SETUP" "INSERT INTO public.ai_usage_reconciliation_event (item_id, tenant_id, idempotency_key, reconciliation_state, match_confidence_bps, reason_code, match_version, observed_at, created_by) VALUES ('$SEED_ITEM', '$TENANT_A', 'proof-24-3-' || gen_random_uuid()::text, 'unmatched', 0, 'proof', 'proof', now(), 'proof')"
  fi
else
  echo "NOTE: no --super connection: the cross-tenant SELECT checks above are vacuous when the tables are empty."
fi

echo "== 24.3 slice 1b: worker policies accept the raw setting exactly 'true' (or the login role), nothing wider =="
# Needs V20261114050000 applied. sara_app plays a platform_worker session; the flag spellings 1/yes/on/YES/On
# variants are accepted by public.app_is_platform_admin() (and so by app_can_access_tenant) but must
# NOT satisfy the platform_worker branch of the two worker read policies. Reads only, inside BEGIN..ROLLBACK.
FOREIGN_TENANT='00000000-0000-4000-8000-0000000000ff'
for table in email_index_release email_index_classification; do
  ADMIN_COUNT="$(run "$ADMIN" "$ADMIN_PW" "BEGIN; SET LOCAL app.tenant_role = 'platform_worker'; SET LOCAL app.is_platform_admin = 'false'; SELECT count(*)::text FROM public.$table; ROLLBACK;" | tail -n1)"
  expect_value "worker policy $table: sara_app + 'true' + platform_worker sees the same $ADMIN_COUNT rows as the login role (unchanged behaviour)" "$APP" "$APP_PW" \
    "BEGIN; SET LOCAL app.tenant_role = 'platform_worker'; SET LOCAL app.is_platform_admin = 'true'; SELECT count(*)::text FROM public.$table; ROLLBACK;" "$ADMIN_COUNT"
  for spelling in 1 yes on YES On; do
    expect_value "worker policy $table: sara_app + app.is_platform_admin='$spelling' + platform_worker + foreign tenant context returns 0 rows" "$APP" "$APP_PW" \
      "BEGIN; SET LOCAL app.tenant_role = 'platform_worker'; SET LOCAL app.is_platform_admin = '$spelling'; SET LOCAL app.tenant_id = '$FOREIGN_TENANT'; SELECT count(*)::text FROM public.$table; ROLLBACK;" "0"
  done
  [ "$table" != email_index_release ] || RELEASE_COUNT="$ADMIN_COUNT"
  expect_value "worker policy $table: login role alone (setting false) still passes the platform_worker branch" "$ADMIN" "$ADMIN_PW" \
    "BEGIN; SET LOCAL app.tenant_role = 'platform_worker'; SET LOCAL app.is_platform_admin = 'false'; SELECT count(*)::text FROM public.$table; ROLLBACK;" "$ADMIN_COUNT"
done
[ "$RELEASE_COUNT" != 0 ] || echo "NOTE: email_index_release is empty here, so its checks are vacuous; email_index_classification carries the evidence."

if [ "$FAILS" -eq 0 ]; then echo "RESULT: all checks passed"; else echo "RESULT: $FAILS check(s) FAILED"; exit 1; fi
