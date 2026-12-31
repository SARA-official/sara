-- Close the enrich lane's discovery/claim mismatch (starvation class).
--
-- Problem, measured live on dev 2026-08-10
-- (docs/email-inbound/findings/execution-model.md, risk 5; ledger item 23):
--
--   EmailEnrichLane.discover() admits a message when
--     ai_processing_state = 'pending'
--     OR (ai_processing_state = 'failed' AND enrich_next_retry_at <= now())
--   (apps/core/src/heartbeat/lanes/emailEnrichLane.ts).
--
--   public.heartbeat_claim_enrich_lease() claims only
--     ai_processing_state = 'pending'.
--
-- Failed-but-retry-due rows are therefore discovered on every tick and claimed
-- never. Discovery has no ORDER BY and reads a bounded `batch_size + 10`
-- window, so a standing population of unclaimable rows occupies the whole
-- window and fresh `pending` mail is never seen. Measured effect: a batch-1
-- configuration drained at roughly 1 mail per 5 minutes instead of 11 per
-- minute, and 738 stale `failed` retries had to be deferred by hand before the
-- pipeline moved at all. Same defect class as the gate-lane starvation fixed in
-- PR #71.
--
-- Fix: extend the claim predicate so it matches discovery exactly. Every other
-- predicate, the lease semantics, the signature and the returned JSONB shape are
-- byte-identical to the current definition.
--
--   before: AND ai_processing_state = 'pending'
--   after:  AND (ai_processing_state = 'pending'
--               OR (ai_processing_state = 'failed' AND enrich_next_retry_at <= v_now))
--
-- The new spelling is the one public.heartbeat_claim_feed_lease() already uses
-- for the identical pending-or-retry-due shape, including the `v_now` snapshot
-- rather than a second NOW() call, so the retry-due comparison and the computed
-- lease_until share one clock read. `enrich_next_retry_at IS NULL` stays
-- unclaimable, because NULL <= v_now is NULL — which matches discovery, where
-- the same comparison also excludes it.
--
-- Claim-level exclusivity is unchanged and is not weakened by admitting the
-- retry state. Two workers that discover the same `failed` row both reach the
-- UPDATE; the second blocks on the row lock and, under READ COMMITTED,
-- re-evaluates the predicate against the committed row, which is now
-- 'processing'. It matches nothing and returns claimed=false. That is exactly
-- the mechanism that already protects the 'pending' path.
--
-- Deparse stability
-- -----------------
-- The repository has a documented round-trip trap: `CHECK (col IN (...))` on a
-- varchar column is not deparse-stable, and it blocked v2 calibration from the
-- reviewed chain head. That trap does not apply to this change, and the reason
-- is worth stating rather than assuming: a plpgsql function body is stored
-- verbatim in pg_proc.prosrc and is never re-parsed or deparsed by the server,
-- so it cannot drift between capture and restore the way a parsed CHECK or
-- policy expression can. The deparse-sensitive surface here is only the
-- *verification*: pg_get_functiondef() and pg_get_function_identity_arguments()
-- qualify type and function names by search_path visibility. This migration
-- therefore (a) pins search_path transaction-locally, exactly as
-- 20260814000000_email_message_worker_rls_alignment_v1 does, and (b) verifies
-- against stable pg_catalog columns and a substring probe of prosrc instead of
-- comparing a deparsed definition string.
--
-- Ownership: CREATE OR REPLACE is used, never DROP + CREATE, so the function
-- keeps its OID, its owner and its existing EXECUTE grant to sara_app (the
-- name-allowlisted runtime function set in
-- database/baseline/sql/20-security-bootstrap.sql). OID and ACL preservation are
-- proved in the rehearsal, which can capture the before-state; the postcondition
-- here deliberately does not assert an absolute grant, because the grant is
-- established by the baseline security bootstrap and not by the schema snapshot,
-- so an absolute assertion would encode an environment assumption rather than a
-- property of this change.
--
-- CEREMONY PRECONDITION, measured read-only on the live cluster 2026-08-13:
-- public.heartbeat_claim_enrich_lease is owned by `postgres`, not by
-- sara_migration_admin (only 21 of 291 public functions are). CREATE OR REPLACE
-- requires ownership of the function, so a governed apply with
-- executionRole 'migration_owner' will fail unless the reviewed entry declares an
-- owner transition covering this function. sara_migration_admin does already hold
-- CREATE on schema public, so ownership is the only missing privilege. The guard
-- below names that failure instead of leaving a raw permission error mid-DDL.
--
-- Applying this over an already-fixed database is a no-op by construction.

DO $heartbeat_enrich_claim_failed_retry$
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, public', true);

  IF to_regclass('public.email_message') IS NULL THEN
    RAISE EXCEPTION 'public.email_message does not exist';
  END IF;

  IF to_regprocedure('public.heartbeat_claim_enrich_lease(uuid,uuid,text,integer)') IS NULL THEN
    RAISE EXCEPTION 'public.heartbeat_claim_enrich_lease(uuid,uuid,text,integer) does not exist';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    WHERE p.oid = to_regprocedure('public.heartbeat_claim_enrich_lease(uuid,uuid,text,integer)')
      AND pg_catalog.pg_has_role(current_user, p.proowner, 'USAGE')
  ) THEN
    RAISE EXCEPTION
      'the applying role % does not own public.heartbeat_claim_enrich_lease; CREATE OR REPLACE needs function ownership',
      current_user;
  END IF;
END
$heartbeat_enrich_claim_failed_retry$;

CREATE OR REPLACE FUNCTION public.heartbeat_claim_enrich_lease(
  p_tenant_id UUID,
  p_message_id UUID,
  p_worker_id TEXT,
  p_lease_duration_seconds INTEGER DEFAULT 300
) RETURNS JSONB AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_lease_until TIMESTAMPTZ := v_now + (p_lease_duration_seconds || ' seconds')::INTERVAL;
BEGIN
  UPDATE email_message
  SET
    ai_processing_state = 'processing',
    enrich_lease_until = v_lease_until,
    enrich_lease_owner = p_worker_id
  WHERE id = p_message_id
    AND tenant_id = p_tenant_id
    AND spam_state = 'done'
    AND (
      ai_processing_state = 'pending'
      OR (ai_processing_state = 'failed' AND enrich_next_retry_at <= v_now)
    );

  IF FOUND THEN
    RETURN jsonb_build_object(
      'claimed', TRUE,
      'lease_until', v_lease_until
    );
  END IF;

  RETURN jsonb_build_object(
    'claimed', FALSE,
    'reason', 'not_eligible_or_already_claimed'
  );
END;
$$ LANGUAGE plpgsql;

DO $heartbeat_enrich_claim_failed_retry_verify$
DECLARE
  v_oid oid;
  v_src text;
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, public', true);

  v_oid := to_regprocedure('public.heartbeat_claim_enrich_lease(uuid,uuid,text,integer)');
  IF v_oid IS NULL THEN
    RAISE EXCEPTION 'heartbeat_claim_enrich_lease lost its reviewed signature';
  END IF;

  -- Signature and return shape must be byte-compatible with the definition this
  -- replaces. These are catalog columns, not deparsed text, so they are stable
  -- across dump and restore.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_language l ON l.oid = p.prolang
    WHERE p.oid = v_oid
      AND p.prokind = 'f'
      AND p.prorettype = 'pg_catalog.jsonb'::regtype
      AND p.proretset = false
      AND p.prosecdef = false
      AND p.pronargs = 4
      AND p.pronargdefaults = 1
      AND l.lanname = 'plpgsql'
  ) THEN
    RAISE EXCEPTION 'heartbeat_claim_enrich_lease no longer matches its reviewed signature contract';
  END IF;

  SELECT p.prosrc INTO v_src FROM pg_catalog.pg_proc p WHERE p.oid = v_oid;

  -- Substring probes, not a deparsed-definition comparison.
  IF position('enrich_next_retry_at <= v_now' IN v_src) = 0 THEN
    RAISE EXCEPTION 'heartbeat_claim_enrich_lease does not admit failed retry-due messages';
  END IF;
  IF position('spam_state = ''done''' IN v_src) = 0 THEN
    RAISE EXCEPTION 'heartbeat_claim_enrich_lease lost its spam_state precondition';
  END IF;
  IF position('not_eligible_or_already_claimed' IN v_src) = 0 THEN
    RAISE EXCEPTION 'heartbeat_claim_enrich_lease lost its reviewed not-claimed reason';
  END IF;
END
$heartbeat_enrich_claim_failed_retry_verify$;
