-- Schema-V1 cutover delta (generated -- do not edit by hand).
-- Generator: scripts/schema-v1/build-cutover-delta.mjs
--
-- One transaction only. The wrapper must first prove target identity, write
-- pause, backup/restore evidence, package freshness, and apply_candidate state.
-- A post-commit crash is routed to verification/registration; this delta is
-- never blindly retried.

\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED;
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';
DO $schema_v1_cutover_caller$
BEGIN
  IF session_user <> current_user
    OR current_user <> 'supabase_admin'
    OR NOT (SELECT role_record.rolsuper
            FROM pg_catalog.pg_roles AS role_record
            WHERE role_record.rolname = current_user)
  THEN
    RAISE EXCEPTION
      'schema-v1 cutover requires a direct supabase_admin superuser session';
  END IF;
END
$schema_v1_cutover_caller$;

-- ============================================================
-- step: 20260815000000_heartbeat_enrich_claim_failed_retry_v1
-- source: database/forward/migrations/20260815000000_heartbeat_enrich_claim_failed_retry_v1.sql @ reviewed digest
-- sha256: 5d58ecff446c91dbd9d124ea4097c6d8ca9121c3552ea1a9ada9f4fdf196961b
-- source authority: role:sara_migration_admin
-- pre-state handling: database/cutover/schema-v1/sources/20260815000000_heartbeat_enrich_claim_failed_retry_v1.pre.sql (3cc9bbe6294d137bca99de7347bde3f13723a158153ec51daeab8b9ef9a7789a)
-- ============================================================
-- phase: owner-transition; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';
-- The reviewed exact-nontrigger-function-acl-tightening-batch-v2 transition is replaced by the digest-bound V1 convergence block for this measured crossed state.
-- V1 cutover convergence for the 0815 pre-state.
--
-- Replaces the historical `exact-nontrigger-function-acl-tightening-batch-v2`
-- transition for THIS cut only. Live sits at the documented crossed state
-- (owner `postgres` holding the tightened post-2026-08-14 ACL
-- {postgres,service_role,sara_app}); the historical transition deliberately
-- refused that half-applied member and demanded re-loosening live first
-- (docs/runbooks/database-v2-head-recalibration.md §4.2). The Schema-V1 plan
-- forbids that ceremony and any destructive simplification: this block
-- converges straight to the reviewed after state — owner sara_migration_admin
-- with EXECUTE {sara_app, sara_migration_admin, service_role} — without ever
-- re-loosening, and refuses every other state fail-closed.
--
-- Provenance of the after state: HEARTBEAT_ENRICH_CLAIM_FAILED_RETRY_OWNER_
-- TRANSITION in scripts/db-forward-shared/reviewed-migrations.mjs (reviewed
-- 2026-08, measured on the isolated image 2026-08-14). ALTER FUNCTION ...
-- OWNER TO rewrites grantors to the new owner and records the owner entry,
-- which is exactly the reviewed after shape.
--
-- Idempotent: an already-converged function is a measured no-op, so this block
-- is safe in rehearsal, in the fresh-path build, and in a resumed window.

DO $v1_converge_heartbeat_function_acl$
DECLARE
  fn CONSTANT regprocedure :=
    'public.heartbeat_claim_enrich_lease(uuid,uuid,text,integer)'::regprocedure;
  current_owner TEXT;
  normalized_acl TEXT;
  converged CONSTANT TEXT :=
    'sara_app:EXECUTE:false:sara_migration_admin,'
    || 'sara_migration_admin:EXECUTE:false:sara_migration_admin,'
    || 'service_role:EXECUTE:false:sara_migration_admin';
  crossed_live CONSTANT TEXT :=
    'postgres:EXECUTE:false:postgres,'
    || 'sara_app:EXECUTE:false:postgres,'
    || 'service_role:EXECUTE:false:postgres';
  reviewed_before CONSTANT TEXT :=
    'PUBLIC:EXECUTE:false:postgres,'
    || 'anon:EXECUTE:false:postgres,'
    || 'authenticated:EXECUTE:false:postgres,'
    || 'postgres:EXECUTE:false:postgres,'
    || 'sara_app:EXECUTE:false:postgres,'
    || 'service_role:EXECUTE:false:postgres';
BEGIN
  SELECT p.proowner::regrole::text
  INTO current_owner
  FROM pg_catalog.pg_proc p
  WHERE p.oid = fn;

  IF current_owner IS NULL THEN
    RAISE EXCEPTION 'heartbeat_claim_enrich_lease(uuid,uuid,text,integer) is missing';
  END IF;

  SELECT coalesce(
    string_agg(
      CASE WHEN entry.grantee = 0 THEN 'PUBLIC' ELSE entry.grantee::regrole::text END
        || ':' || entry.privilege_type
        || ':' || entry.is_grantable
        || ':' || CASE WHEN entry.grantor = 0 THEN 'PUBLIC' ELSE entry.grantor::regrole::text END,
      ','
      ORDER BY
        CASE WHEN entry.grantee = 0 THEN 'PUBLIC' ELSE entry.grantee::regrole::text END,
        entry.privilege_type,
        entry.is_grantable,
        CASE WHEN entry.grantor = 0 THEN 'PUBLIC' ELSE entry.grantor::regrole::text END
    ),
    ''
  )
  INTO normalized_acl
  FROM pg_catalog.aclexplode(
    (SELECT p.proacl FROM pg_catalog.pg_proc p WHERE p.oid = fn)
  ) AS entry;

  IF current_owner = 'sara_migration_admin' AND normalized_acl = converged THEN
    -- Already at the reviewed after state: measured no-op.
    RETURN;
  END IF;

  IF current_owner <> 'postgres' THEN
    RAISE EXCEPTION
      'heartbeat function owner % is neither the reviewed before owner nor converged; convergence refuses',
      current_owner;
  END IF;
  IF normalized_acl <> crossed_live AND normalized_acl <> reviewed_before THEN
    RAISE EXCEPTION
      'heartbeat function ACL % matches no reviewed pre-state; convergence refuses',
      normalized_acl;
  END IF;

  -- Tighten without ever widening: loose grantees lose EXECUTE, the runtime
  -- grantee and the platform service role keep it, and the owner transition
  -- rewrites grantors into the reviewed after shape. The old owner's EXECUTE
  -- entry must survive until ALTER OWNER: PostgreSQL's PL/pgSQL validator
  -- executes during CREATE OR REPLACE, so revoking the owner entry before the
  -- transfer leaves the new owner unable to validate the replacement.
  REVOKE ALL ON FUNCTION public.heartbeat_claim_enrich_lease(uuid,uuid,text,integer)
    FROM PUBLIC, anon, authenticated;
  ALTER FUNCTION public.heartbeat_claim_enrich_lease(uuid,uuid,text,integer)
    OWNER TO sara_migration_admin;

  SELECT p.proowner::regrole::text
  INTO current_owner
  FROM pg_catalog.pg_proc p
  WHERE p.oid = fn;

  SELECT coalesce(
    string_agg(
      CASE WHEN entry.grantee = 0 THEN 'PUBLIC' ELSE entry.grantee::regrole::text END
        || ':' || entry.privilege_type
        || ':' || entry.is_grantable
        || ':' || CASE WHEN entry.grantor = 0 THEN 'PUBLIC' ELSE entry.grantor::regrole::text END,
      ','
      ORDER BY
        CASE WHEN entry.grantee = 0 THEN 'PUBLIC' ELSE entry.grantee::regrole::text END,
        entry.privilege_type,
        entry.is_grantable,
        CASE WHEN entry.grantor = 0 THEN 'PUBLIC' ELSE entry.grantor::regrole::text END
    ),
    ''
  )
  INTO normalized_acl
  FROM pg_catalog.aclexplode(
    (SELECT p.proacl FROM pg_catalog.pg_proc p WHERE p.oid = fn)
  ) AS entry;

  IF current_owner IS DISTINCT FROM 'sara_migration_admin'
    OR normalized_acl IS DISTINCT FROM converged
    OR NOT pg_catalog.has_function_privilege(
      'sara_migration_admin',
      fn,
      'EXECUTE'
    )
  THEN
    RAISE EXCEPTION
      'heartbeat function owner/EXECUTE ACL did not converge before source replacement';
  END IF;
END
$v1_converge_heartbeat_function_acl$;
-- phase: source; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';
SET LOCAL ROLE sara_migration_admin;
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
-- phase: postcondition; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';
SET LOCAL ROLE sara_migration_admin;
DO $heartbeat_enrich_claim_failed_retry_postcondition$
DECLARE
  target_oid OID;
  routine_source TEXT;
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, public', true);

  target_oid := pg_catalog.to_regprocedure(
    'public.heartbeat_claim_enrich_lease(uuid,uuid,text,integer)'
  );
  IF target_oid IS NULL THEN
    RAISE EXCEPTION 'heartbeat_claim_enrich_lease lost its reviewed signature';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS routine_record
    JOIN pg_catalog.pg_language AS language_record
      ON language_record.oid = routine_record.prolang
    JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = routine_record.proowner
    WHERE routine_record.oid = target_oid
      AND routine_record.prokind = 'f'
      AND routine_record.prorettype = 'pg_catalog.jsonb'::regtype
      AND NOT routine_record.proretset
      AND NOT routine_record.prosecdef
      AND routine_record.pronargs = 4
      AND routine_record.pronargdefaults = 1
      AND routine_record.proconfig IS NULL
      AND language_record.lanname = 'plpgsql'
      AND owner_role.rolname = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION
      'heartbeat_claim_enrich_lease no longer matches its reviewed signature and ownership contract';
  END IF;

  SELECT routine_record.prosrc
  INTO routine_source
  FROM pg_catalog.pg_proc AS routine_record
  WHERE routine_record.oid = target_oid;

  IF position('enrich_next_retry_at <= v_now' IN routine_source) = 0 THEN
    RAISE EXCEPTION 'heartbeat_claim_enrich_lease does not admit failed retry-due messages';
  END IF;
  IF position('spam_state = ''done''' IN routine_source) = 0 THEN
    RAISE EXCEPTION 'heartbeat_claim_enrich_lease lost its spam_state precondition';
  END IF;
  IF position('not_eligible_or_already_claimed' IN routine_source) = 0 THEN
    RAISE EXCEPTION 'heartbeat_claim_enrich_lease lost its reviewed not-claimed reason';
  END IF;

  IF NOT pg_catalog.has_function_privilege('sara_app', target_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'heartbeat_claim_enrich_lease lost its EXECUTE grant to sara_app';
  END IF;
END
$heartbeat_enrich_claim_failed_retry_postcondition$;
-- phase: step-exit; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

-- ============================================================
-- step: 20260824000000_runtime_environment_demo_v1
-- source: database/forward/migrations/20260824000000_runtime_environment_demo_v1.sql @ reviewed digest
-- sha256: 08b50db78b34fd38bd1b74acd1600b875473d40721998dce825bd72907f5b6d6
-- source authority: role:sara_migration_admin
-- owner transition: exact-relations-owner-transition-v1 -> sara_migration_admin
-- ============================================================
-- phase: owner-transition; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
DO $sara_atomic_owner_transition_caller$
DECLARE
  caller_is_superuser BOOLEAN;
BEGIN
  IF session_user <> current_user THEN
    RAISE EXCEPTION 'atomic owner transition requires a direct session without SET ROLE';
  END IF;

  SELECT rolsuper
  INTO caller_is_superuser
  FROM pg_catalog.pg_roles
  WHERE rolname = current_user;

  IF current_user NOT IN ('postgres', 'supabase_admin')
     OR caller_is_superuser IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'atomic owner transition caller is not an exact approved direct superuser';
  END IF;
END
$sara_atomic_owner_transition_caller$;
DO $sara_exact_relations_owner_transition$
DECLARE
  observed_relation_owner TEXT;
  observed_relation_kind "char";
  observed_relation_rls_enabled BOOLEAN;
  observed_relation_rls_forced BOOLEAN;
BEGIN
  SELECT
    owner_role.rolname,
    relation_record.relkind,
    relation_record.relrowsecurity,
    relation_record.relforcerowsecurity
  INTO
    observed_relation_owner,
    observed_relation_kind,
    observed_relation_rls_enabled,
    observed_relation_rls_forced
  FROM pg_catalog.pg_class AS relation_record
  JOIN pg_catalog.pg_namespace AS namespace_record
    ON namespace_record.oid = relation_record.relnamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = relation_record.relowner
  WHERE namespace_record.nspname = 'public'
    AND relation_record.relname = 'agent_session_run';

  IF observed_relation_owner IS NULL
     OR observed_relation_kind IS DISTINCT FROM 'r'
     OR observed_relation_rls_enabled IS DISTINCT FROM TRUE
     OR observed_relation_rls_forced IS DISTINCT FROM TRUE
     OR observed_relation_owner <> ALL (ARRAY['sara_migration_admin']::TEXT[]) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation prestate differs: public.agent_session_run';
  END IF;

  IF observed_relation_owner <> 'sara_migration_admin' THEN
    ALTER TABLE public.agent_session_run OWNER TO sara_migration_admin;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation_record
    JOIN pg_catalog.pg_namespace AS namespace_record
      ON namespace_record.oid = relation_record.relnamespace
    JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = relation_record.relowner
    WHERE namespace_record.nspname = 'public'
      AND relation_record.relname = 'agent_session_run'
      AND relation_record.relkind = 'r'
      AND relation_record.relrowsecurity
      AND relation_record.relforcerowsecurity
      AND owner_role.rolname = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation postcondition differs: public.agent_session_run';
  END IF;

  SELECT
    owner_role.rolname,
    relation_record.relkind,
    relation_record.relrowsecurity,
    relation_record.relforcerowsecurity
  INTO
    observed_relation_owner,
    observed_relation_kind,
    observed_relation_rls_enabled,
    observed_relation_rls_forced
  FROM pg_catalog.pg_class AS relation_record
  JOIN pg_catalog.pg_namespace AS namespace_record
    ON namespace_record.oid = relation_record.relnamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = relation_record.relowner
  WHERE namespace_record.nspname = 'public'
    AND relation_record.relname = 'chat_turn';

  IF observed_relation_owner IS NULL
     OR observed_relation_kind IS DISTINCT FROM 'r'
     OR observed_relation_rls_enabled IS DISTINCT FROM TRUE
     OR observed_relation_rls_forced IS DISTINCT FROM TRUE
     OR observed_relation_owner <> ALL (ARRAY['sara_migration_admin']::TEXT[]) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation prestate differs: public.chat_turn';
  END IF;

  IF observed_relation_owner <> 'sara_migration_admin' THEN
    ALTER TABLE public.chat_turn OWNER TO sara_migration_admin;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation_record
    JOIN pg_catalog.pg_namespace AS namespace_record
      ON namespace_record.oid = relation_record.relnamespace
    JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = relation_record.relowner
    WHERE namespace_record.nspname = 'public'
      AND relation_record.relname = 'chat_turn'
      AND relation_record.relkind = 'r'
      AND relation_record.relrowsecurity
      AND relation_record.relforcerowsecurity
      AND owner_role.rolname = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation postcondition differs: public.chat_turn';
  END IF;

  SELECT
    owner_role.rolname,
    relation_record.relkind,
    relation_record.relrowsecurity,
    relation_record.relforcerowsecurity
  INTO
    observed_relation_owner,
    observed_relation_kind,
    observed_relation_rls_enabled,
    observed_relation_rls_forced
  FROM pg_catalog.pg_class AS relation_record
  JOIN pg_catalog.pg_namespace AS namespace_record
    ON namespace_record.oid = relation_record.relnamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = relation_record.relowner
  WHERE namespace_record.nspname = 'public'
    AND relation_record.relname = 'tool_broker_run';

  IF observed_relation_owner IS NULL
     OR observed_relation_kind IS DISTINCT FROM 'r'
     OR observed_relation_rls_enabled IS DISTINCT FROM TRUE
     OR observed_relation_rls_forced IS DISTINCT FROM TRUE
     OR observed_relation_owner <> ALL (ARRAY['sara_migration_admin']::TEXT[]) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation prestate differs: public.tool_broker_run';
  END IF;

  IF observed_relation_owner <> 'sara_migration_admin' THEN
    ALTER TABLE public.tool_broker_run OWNER TO sara_migration_admin;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation_record
    JOIN pg_catalog.pg_namespace AS namespace_record
      ON namespace_record.oid = relation_record.relnamespace
    JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = relation_record.relowner
    WHERE namespace_record.nspname = 'public'
      AND relation_record.relname = 'tool_broker_run'
      AND relation_record.relkind = 'r'
      AND relation_record.relrowsecurity
      AND relation_record.relforcerowsecurity
      AND owner_role.rolname = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation postcondition differs: public.tool_broker_run';
  END IF;

  SELECT
    owner_role.rolname,
    relation_record.relkind,
    relation_record.relrowsecurity,
    relation_record.relforcerowsecurity
  INTO
    observed_relation_owner,
    observed_relation_kind,
    observed_relation_rls_enabled,
    observed_relation_rls_forced
  FROM pg_catalog.pg_class AS relation_record
  JOIN pg_catalog.pg_namespace AS namespace_record
    ON namespace_record.oid = relation_record.relnamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = relation_record.relowner
  WHERE namespace_record.nspname = 'public'
    AND relation_record.relname = 'workplanner_run';

  IF observed_relation_owner IS NULL
     OR observed_relation_kind IS DISTINCT FROM 'r'
     OR observed_relation_rls_enabled IS DISTINCT FROM TRUE
     OR observed_relation_rls_forced IS DISTINCT FROM TRUE
     OR observed_relation_owner <> ALL (ARRAY['sara_migration_admin']::TEXT[]) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation prestate differs: public.workplanner_run';
  END IF;

  IF observed_relation_owner <> 'sara_migration_admin' THEN
    ALTER TABLE public.workplanner_run OWNER TO sara_migration_admin;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation_record
    JOIN pg_catalog.pg_namespace AS namespace_record
      ON namespace_record.oid = relation_record.relnamespace
    JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = relation_record.relowner
    WHERE namespace_record.nspname = 'public'
      AND relation_record.relname = 'workplanner_run'
      AND relation_record.relkind = 'r'
      AND relation_record.relrowsecurity
      AND relation_record.relforcerowsecurity
      AND owner_role.rolname = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation postcondition differs: public.workplanner_run';
  END IF;
END
$sara_exact_relations_owner_transition$;

-- phase: source; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL ROLE sara_migration_admin;
-- Forward migration: admit the isolated Demo runtime in durable provenance.
--
-- Each widened constraint is installed and validated under a temporary name
-- while the stricter production/dev constraint remains authoritative. The
-- final DROP/RENAME is therefore only a short catalog swap after validation.

ALTER TABLE public.agent_session_run
  ADD CONSTRAINT agent_session_run_ingress_environment_demo_v1_check
  CHECK (
    ingress_environment IS NULL
    OR ingress_environment IN ('production', 'dev', 'demo')
  ) NOT VALID;
ALTER TABLE public.agent_session_run
  VALIDATE CONSTRAINT agent_session_run_ingress_environment_demo_v1_check;
ALTER TABLE public.agent_session_run
  DROP CONSTRAINT agent_session_run_ingress_environment_check;
ALTER TABLE public.agent_session_run
  RENAME CONSTRAINT agent_session_run_ingress_environment_demo_v1_check
  TO agent_session_run_ingress_environment_check;

ALTER TABLE public.agent_session_run
  ADD CONSTRAINT agent_session_run_last_worker_environment_demo_v1_check
  CHECK (
    last_worker_environment IS NULL
    OR last_worker_environment IN ('production', 'dev', 'demo')
  ) NOT VALID;
ALTER TABLE public.agent_session_run
  VALIDATE CONSTRAINT agent_session_run_last_worker_environment_demo_v1_check;
ALTER TABLE public.agent_session_run
  DROP CONSTRAINT agent_session_run_last_worker_environment_check;
ALTER TABLE public.agent_session_run
  RENAME CONSTRAINT agent_session_run_last_worker_environment_demo_v1_check
  TO agent_session_run_last_worker_environment_check;

ALTER TABLE public.chat_turn
  ADD CONSTRAINT chat_turn_ingress_environment_demo_v1_check
  CHECK (
    ingress_environment IS NULL
    OR ingress_environment IN ('production', 'dev', 'demo')
  ) NOT VALID;
ALTER TABLE public.chat_turn
  VALIDATE CONSTRAINT chat_turn_ingress_environment_demo_v1_check;
ALTER TABLE public.chat_turn
  DROP CONSTRAINT chat_turn_ingress_environment_check;
ALTER TABLE public.chat_turn
  RENAME CONSTRAINT chat_turn_ingress_environment_demo_v1_check
  TO chat_turn_ingress_environment_check;

ALTER TABLE public.chat_turn
  ADD CONSTRAINT chat_turn_last_worker_environment_demo_v1_check
  CHECK (
    last_worker_environment IS NULL
    OR last_worker_environment IN ('production', 'dev', 'demo')
  ) NOT VALID;
ALTER TABLE public.chat_turn
  VALIDATE CONSTRAINT chat_turn_last_worker_environment_demo_v1_check;
ALTER TABLE public.chat_turn
  DROP CONSTRAINT chat_turn_last_worker_environment_check;
ALTER TABLE public.chat_turn
  RENAME CONSTRAINT chat_turn_last_worker_environment_demo_v1_check
  TO chat_turn_last_worker_environment_check;

ALTER TABLE public.tool_broker_run
  ADD CONSTRAINT tool_broker_run_ingress_environment_demo_v1_check
  CHECK (
    ingress_environment IS NULL
    OR ingress_environment IN ('production', 'dev', 'demo')
  ) NOT VALID;
ALTER TABLE public.tool_broker_run
  VALIDATE CONSTRAINT tool_broker_run_ingress_environment_demo_v1_check;
ALTER TABLE public.tool_broker_run
  DROP CONSTRAINT tool_broker_run_ingress_environment_check;
ALTER TABLE public.tool_broker_run
  RENAME CONSTRAINT tool_broker_run_ingress_environment_demo_v1_check
  TO tool_broker_run_ingress_environment_check;

ALTER TABLE public.tool_broker_run
  ADD CONSTRAINT tool_broker_run_last_worker_environment_demo_v1_check
  CHECK (
    last_worker_environment IS NULL
    OR last_worker_environment IN ('production', 'dev', 'demo')
  ) NOT VALID;
ALTER TABLE public.tool_broker_run
  VALIDATE CONSTRAINT tool_broker_run_last_worker_environment_demo_v1_check;
ALTER TABLE public.tool_broker_run
  DROP CONSTRAINT tool_broker_run_last_worker_environment_check;
ALTER TABLE public.tool_broker_run
  RENAME CONSTRAINT tool_broker_run_last_worker_environment_demo_v1_check
  TO tool_broker_run_last_worker_environment_check;

ALTER TABLE public.workplanner_run
  ADD CONSTRAINT workplanner_run_ingress_environment_demo_v1_check
  CHECK (
    ingress_environment IS NULL
    OR ingress_environment IN ('production', 'dev', 'demo')
  ) NOT VALID;
ALTER TABLE public.workplanner_run
  VALIDATE CONSTRAINT workplanner_run_ingress_environment_demo_v1_check;
ALTER TABLE public.workplanner_run
  DROP CONSTRAINT workplanner_run_ingress_environment_check;
ALTER TABLE public.workplanner_run
  RENAME CONSTRAINT workplanner_run_ingress_environment_demo_v1_check
  TO workplanner_run_ingress_environment_check;

ALTER TABLE public.workplanner_run
  ADD CONSTRAINT workplanner_run_worker_environment_demo_v1_check
  CHECK (
    last_worker_environment IS NULL
    OR last_worker_environment IN ('production', 'dev', 'demo')
  ) NOT VALID;
ALTER TABLE public.workplanner_run
  VALIDATE CONSTRAINT workplanner_run_worker_environment_demo_v1_check;
ALTER TABLE public.workplanner_run
  DROP CONSTRAINT workplanner_run_worker_environment_check;
ALTER TABLE public.workplanner_run
  RENAME CONSTRAINT workplanner_run_worker_environment_demo_v1_check
  TO workplanner_run_worker_environment_check;
-- phase: postcondition; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL ROLE sara_migration_admin;
DO $runtime_environment_demo_postcondition$
DECLARE
  expected_ingress_constraint CONSTANT TEXT :=
    'CHECK (((ingress_environment IS NULL) OR (ingress_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))';
  expected_last_worker_constraint CONSTANT TEXT :=
    'CHECK (((last_worker_environment IS NULL) OR (last_worker_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))';
  target_table TEXT;
  constraint_suffix TEXT;
  expected_constraint TEXT;
  actual_constraint TEXT;
BEGIN
  FOREACH target_table IN ARRAY ARRAY['agent_session_run', 'chat_turn', 'tool_broker_run']
  LOOP
    FOREACH constraint_suffix IN ARRAY ARRAY[
      'ingress_environment_check',
      'last_worker_environment_check'
    ]
    LOOP
      expected_constraint := CASE constraint_suffix
        WHEN 'ingress_environment_check' THEN expected_ingress_constraint
        WHEN 'last_worker_environment_check' THEN expected_last_worker_constraint
        ELSE NULL
      END;

      SELECT pg_catalog.pg_get_constraintdef(constraint_record.oid, FALSE)
      INTO actual_constraint
      FROM pg_catalog.pg_constraint AS constraint_record
      WHERE constraint_record.conrelid = pg_catalog.format('public.%I', target_table)::regclass
        AND constraint_record.conname = target_table || '_' || constraint_suffix
        AND constraint_record.contype = 'c'
        AND constraint_record.convalidated;

      IF actual_constraint IS DISTINCT FROM expected_constraint THEN
        RAISE EXCEPTION
          'runtime provenance constraint differs from the reviewed Demo runtime invariant';
      END IF;
    END LOOP;
  END LOOP;

  SELECT pg_catalog.pg_get_constraintdef(constraint_record.oid, FALSE)
  INTO actual_constraint
  FROM pg_catalog.pg_constraint AS constraint_record
  WHERE constraint_record.conrelid = 'public.workplanner_run'::regclass
    AND constraint_record.conname = 'workplanner_run_ingress_environment_check'
    AND constraint_record.contype = 'c'
    AND constraint_record.convalidated;

  IF actual_constraint IS DISTINCT FROM expected_ingress_constraint THEN
    RAISE EXCEPTION
      'runtime provenance constraint differs from the reviewed Demo runtime invariant';
  END IF;

  SELECT pg_catalog.pg_get_constraintdef(constraint_record.oid, FALSE)
  INTO actual_constraint
  FROM pg_catalog.pg_constraint AS constraint_record
  WHERE constraint_record.conrelid = 'public.workplanner_run'::regclass
    AND constraint_record.conname = 'workplanner_run_worker_environment_check'
    AND constraint_record.contype = 'c'
    AND constraint_record.convalidated;

  IF actual_constraint IS DISTINCT FROM expected_last_worker_constraint THEN
    RAISE EXCEPTION
      'runtime provenance constraint differs from the reviewed Demo runtime invariant';
  END IF;
END
$runtime_environment_demo_postcondition$;
-- phase: step-exit; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

-- ============================================================
-- step: validate-agent-session-run-tool-scope-v1
-- source: database/cutover/schema-v1/sources (close the reviewed historical NOT VALID exception)
-- sha256: fdb953e3ae1710117cc23f0fbeb79e4152a5a493e1c48f52f34ce6f1a80ebce7
-- source authority: role:sara_migration_admin
-- owner transition: none
-- ============================================================
-- phase: source; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15min';
SET LOCAL ROLE sara_migration_admin;
-- Schema-V1 closes the historical exception that left this CHECK constraint
-- NOT VALID. The exact definition and owning role are prerequisites: this
-- step may validate the reviewed constraint, but it may not replace or widen
-- it. VALIDATE CONSTRAINT scans existing rows without changing row data and
-- remains safe when the constraint is already valid.

DO $schema_v1_tool_scope_constraint_precondition$
DECLARE
  actual_definition TEXT;
  actual_owner TEXT;
  actual_type "char";
  actual_no_inherit BOOLEAN;
BEGIN
  SELECT
    pg_catalog.regexp_replace(
      pg_catalog.pg_get_constraintdef(constraint_record.oid, FALSE),
      ' NOT VALID$',
      ''
    ),
    owner_role.rolname,
    constraint_record.contype,
    constraint_record.connoinherit
  INTO actual_definition, actual_owner, actual_type, actual_no_inherit
  FROM pg_catalog.pg_constraint AS constraint_record
  JOIN pg_catalog.pg_class AS relation_record
    ON relation_record.oid = constraint_record.conrelid
  JOIN pg_catalog.pg_namespace AS relation_namespace
    ON relation_namespace.oid = relation_record.relnamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = relation_record.relowner
  WHERE relation_namespace.nspname = 'public'
    AND relation_record.relname = 'agent_session_run'
    AND constraint_record.conname = 'agent_session_run_tool_scope_snapshot_object';

  IF actual_definition IS DISTINCT FROM
      'CHECK ((jsonb_typeof(tool_scope_snapshot_json) = ''object''::text))'
    OR actual_owner IS DISTINCT FROM 'sara_migration_admin'
    OR actual_type IS DISTINCT FROM 'c'::"char"
    OR actual_no_inherit IS DISTINCT FROM FALSE
  THEN
    RAISE EXCEPTION
      'schema-v1 finalization: agent_session_run_tool_scope_snapshot_object prerequisite differs (definition %, owner %, type %, no_inherit %)',
      actual_definition,
      actual_owner,
      actual_type,
      actual_no_inherit;
  END IF;
END
$schema_v1_tool_scope_constraint_precondition$;

ALTER TABLE public.agent_session_run
  VALIDATE CONSTRAINT agent_session_run_tool_scope_snapshot_object;

DO $schema_v1_tool_scope_constraint_postcondition$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint AS constraint_record
    WHERE constraint_record.conrelid = 'public.agent_session_run'::regclass
      AND constraint_record.conname = 'agent_session_run_tool_scope_snapshot_object'
      AND constraint_record.contype = 'c'
      AND constraint_record.convalidated
      AND NOT constraint_record.connoinherit
      AND pg_catalog.pg_get_constraintdef(constraint_record.oid, FALSE) =
        'CHECK ((jsonb_typeof(tool_scope_snapshot_json) = ''object''::text))'
  ) THEN
    RAISE EXCEPTION
      'schema-v1 finalization: agent_session_run_tool_scope_snapshot_object was not validated exactly';
  END IF;
END
$schema_v1_tool_scope_constraint_postcondition$;
-- phase: step-exit; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

-- ============================================================
-- step: 20260906000000_email_qualification_autovacuum_insert_v1
-- source: database/forward/migrations/20260906000000_email_qualification_autovacuum_insert_v1.sql @ reviewed digest
-- sha256: 67118bff09ee9f34c196e87efb122ca3fe1558621bf9b540aa9565fd5834288b
-- source authority: role:sara_migration_admin
-- owner transition: exact-relations-owner-transition-v1 -> sara_migration_admin
-- ============================================================
-- phase: owner-transition; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';
DO $sara_atomic_owner_transition_caller$
DECLARE
  caller_is_superuser BOOLEAN;
BEGIN
  IF session_user <> current_user THEN
    RAISE EXCEPTION 'atomic owner transition requires a direct session without SET ROLE';
  END IF;

  SELECT rolsuper
  INTO caller_is_superuser
  FROM pg_catalog.pg_roles
  WHERE rolname = current_user;

  IF current_user NOT IN ('postgres', 'supabase_admin')
     OR caller_is_superuser IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'atomic owner transition caller is not an exact approved direct superuser';
  END IF;
END
$sara_atomic_owner_transition_caller$;
DO $sara_exact_relations_owner_transition$
DECLARE
  observed_relation_owner TEXT;
  observed_relation_kind "char";
  observed_relation_rls_enabled BOOLEAN;
  observed_relation_rls_forced BOOLEAN;
BEGIN
  SELECT
    owner_role.rolname,
    relation_record.relkind,
    relation_record.relrowsecurity,
    relation_record.relforcerowsecurity
  INTO
    observed_relation_owner,
    observed_relation_kind,
    observed_relation_rls_enabled,
    observed_relation_rls_forced
  FROM pg_catalog.pg_class AS relation_record
  JOIN pg_catalog.pg_namespace AS namespace_record
    ON namespace_record.oid = relation_record.relnamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = relation_record.relowner
  WHERE namespace_record.nspname = 'public'
    AND relation_record.relname = 'email_qualification';

  IF observed_relation_owner IS NULL
     OR observed_relation_kind IS DISTINCT FROM 'r'
     OR observed_relation_rls_enabled IS DISTINCT FROM TRUE
     OR observed_relation_rls_forced IS DISTINCT FROM TRUE
     OR observed_relation_owner <> ALL (ARRAY['postgres', 'sara_migration_admin']::TEXT[]) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation prestate differs: public.email_qualification';
  END IF;

  IF observed_relation_owner <> 'sara_migration_admin' THEN
    ALTER TABLE public.email_qualification OWNER TO sara_migration_admin;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation_record
    JOIN pg_catalog.pg_namespace AS namespace_record
      ON namespace_record.oid = relation_record.relnamespace
    JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = relation_record.relowner
    WHERE namespace_record.nspname = 'public'
      AND relation_record.relname = 'email_qualification'
      AND relation_record.relkind = 'r'
      AND relation_record.relrowsecurity
      AND relation_record.relforcerowsecurity
      AND owner_role.rolname = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation postcondition differs: public.email_qualification';
  END IF;
END
$sara_exact_relations_owner_transition$;

-- phase: source; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';
SET LOCAL ROLE sara_migration_admin;
-- Insert-driven autovacuum thresholds for public.email_qualification.
--
-- Additive and reversible. Two storage parameters and nothing else: no table,
-- column, constraint, index, policy, function, grant, role or row is touched.
--
-- WHY THIS EXISTS AS A MIGRATION
--
-- These two settings were applied directly to the shared cluster on 2026-08-30
-- to close a measured latency leg. A reloption lives in pg_class, not in this
-- repository: it survives a restart, but it does not survive a rebuild, a
-- restore from an older dump, or a fresh environment, and nothing a reader can
-- open states that it exists. This migration is the durable representation of
-- that already-applied change, so a from-baseline environment reaches the same
-- state by replay rather than by someone remembering.
--
-- WHAT WAS MEASURED
--
-- public.email_qualification grew from 9,984 to 48,883 rows between 2026-08-09
-- and 2026-08-17, including 23,288 rows in a single day, and then settled to
-- roughly 10 inserts per day. PostgreSQL's insert-driven autovacuum fires at
--   autovacuum_vacuum_insert_threshold + autovacuum_vacuum_insert_scale_factor
--     * n_live_tup
-- which on the cluster defaults (1000 + 0.2 * n_live_tup) is about 10,797
-- inserts. At ~10 inserts per day that trigger is, in practice, never reached,
-- so the visibility map stayed stale behind the backfill indefinitely.
--
-- The cost of that stale visibility map, measured on the stage: a single
-- count(*) did 9,478 heap fetches over 8,715 buffers because no index-only scan
-- could be satisfied from the visibility map. After a manual VACUUM the same
-- statement went from 6,559 ms to 2,111 ms.
--
-- With insert_threshold = 2000 and insert_scale_factor = 0 the trigger becomes a
-- flat 2,000 inserts regardless of table size, so a backfill of this shape is
-- swept promptly instead of never, and the steady ~10/day rate costs nothing
-- because the counter simply does not reach 2,000.
--
-- WHY NOT A SCHEDULED VACUUM
--
-- A cron or timer running VACUUM would treat the symptom on every table forever
-- and add an operational surface that has to be watched. This repository has no
-- scheduled-VACUUM precedent, and an unwatched scheduled job that quietly stops
-- running looks exactly like one that is working. Letting autovacuum do its own
-- job on correct thresholds needs nothing watched.
--
-- LOCKING
--
-- ALTER TABLE ... SET (storage parameter) takes SHARE UPDATE EXCLUSIVE. It does
-- not block reads or writes; it conflicts only with concurrent VACUUM, ANALYZE
-- and other DDL on the same table. The statement rewrites no heap and is
-- O(1) against a catalog row, so it completes in milliseconds. lock_timeout
-- below fails the whole transaction closed rather than queueing behind a
-- running autovacuum, and statement_timeout bounds it if that stops being true.
--
-- OWNERSHIP
--
-- public.email_qualification is owned by postgres on the live target, and
-- ALTER TABLE requires ownership. The governed executor can enter neither
-- postgres nor any role that owns it, so this migration is unrunnable at the
-- role check unless the table is first adopted by sara_migration_admin. The
-- reviewed entry therefore carries an exact-relations owner transition, the
-- same mechanism 20260813000000_chat_messages_semantic and
-- 20260808000000_prepared_object_lifecycle_definer_visibility_v1 use to adopt
-- postgres-owned relations. The table already carries FORCE ROW LEVEL SECURITY,
-- so the change of owner does not open an owner bypass of its tenant policy;
-- the postcondition asserts that forced RLS is still in place afterwards.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.email_qualification
  SET (
    autovacuum_vacuum_insert_threshold = 2000,
    autovacuum_vacuum_insert_scale_factor = 0
  );
-- phase: postcondition; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';
SET LOCAL ROLE sara_migration_admin;
DO $email_qualification_autovacuum_postcondition$
DECLARE
  observed_options TEXT[];
  observed_owner TEXT;
  observed_forced BOOLEAN;
BEGIN
  SELECT relation.reloptions, owner_role.rolname, relation.relforcerowsecurity
  INTO observed_options, observed_owner, observed_forced
  FROM pg_catalog.pg_class AS relation
  JOIN pg_catalog.pg_namespace AS relation_namespace
    ON relation_namespace.oid = relation.relnamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = relation.relowner
  WHERE relation_namespace.nspname = 'public'
    AND relation.relname = 'email_qualification'
    AND relation.relkind = 'r';

  IF observed_owner IS NULL THEN
    RAISE EXCEPTION 'public.email_qualification is absent after the reviewed change';
  END IF;
  IF observed_owner <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'public.email_qualification is owned by % rather than the migration owner', observed_owner;
  END IF;
  IF NOT observed_forced THEN
    RAISE EXCEPTION 'public.email_qualification no longer forces row level security';
  END IF;
  IF observed_options IS NULL THEN
    RAISE EXCEPTION 'public.email_qualification carries no storage parameters';
  END IF;

  -- Exactly the two reviewed insert-driven thresholds and nothing else. A third
  -- option would be an unreviewed storage change riding along on this apply.
  IF NOT (
    observed_options @> ARRAY[
      'autovacuum_vacuum_insert_threshold=2000',
      'autovacuum_vacuum_insert_scale_factor=0'
    ]::TEXT[]
  ) THEN
    RAISE EXCEPTION
      'public.email_qualification storage parameters % differ from the reviewed insert thresholds',
      array_to_string(observed_options, ',');
  END IF;
  IF array_length(observed_options, 1) <> 2 THEN
    RAISE EXCEPTION
      'public.email_qualification carries unreviewed storage parameters: %',
      array_to_string(observed_options, ',');
  END IF;
END
$email_qualification_autovacuum_postcondition$;
-- phase: step-exit; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

-- ============================================================
-- step: 20260911000000_task_due_scan_index_v1
-- source: database/forward/migrations/20260911000000_task_due_scan_index_v1.sql @ reviewed digest
-- sha256: c57e9ec56e7b427138d1f2fd7a9363fa5c4e0bc26713653195e3e76515ab7680
-- source authority: role:sara_migration_admin
-- owner transition: exact-relations-owner-transition-v1 -> sara_migration_admin
-- ============================================================
-- phase: owner-transition; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';
DO $sara_atomic_owner_transition_caller$
DECLARE
  caller_is_superuser BOOLEAN;
BEGIN
  IF session_user <> current_user THEN
    RAISE EXCEPTION 'atomic owner transition requires a direct session without SET ROLE';
  END IF;

  SELECT rolsuper
  INTO caller_is_superuser
  FROM pg_catalog.pg_roles
  WHERE rolname = current_user;

  IF current_user NOT IN ('postgres', 'supabase_admin')
     OR caller_is_superuser IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'atomic owner transition caller is not an exact approved direct superuser';
  END IF;
END
$sara_atomic_owner_transition_caller$;
DO $sara_exact_relations_owner_transition$
DECLARE
  observed_relation_owner TEXT;
  observed_relation_kind "char";
  observed_relation_rls_enabled BOOLEAN;
  observed_relation_rls_forced BOOLEAN;
BEGIN
  SELECT
    owner_role.rolname,
    relation_record.relkind,
    relation_record.relrowsecurity,
    relation_record.relforcerowsecurity
  INTO
    observed_relation_owner,
    observed_relation_kind,
    observed_relation_rls_enabled,
    observed_relation_rls_forced
  FROM pg_catalog.pg_class AS relation_record
  JOIN pg_catalog.pg_namespace AS namespace_record
    ON namespace_record.oid = relation_record.relnamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = relation_record.relowner
  WHERE namespace_record.nspname = 'public'
    AND relation_record.relname = 'task';

  IF observed_relation_owner IS NULL
     OR observed_relation_kind IS DISTINCT FROM 'r'
     OR observed_relation_rls_enabled IS DISTINCT FROM TRUE
     OR observed_relation_rls_forced IS DISTINCT FROM TRUE
     OR observed_relation_owner <> ALL (ARRAY['postgres', 'sara_migration_admin']::TEXT[]) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation prestate differs: public.task';
  END IF;

  IF observed_relation_owner <> 'sara_migration_admin' THEN
    ALTER TABLE public.task OWNER TO sara_migration_admin;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation_record
    JOIN pg_catalog.pg_namespace AS namespace_record
      ON namespace_record.oid = relation_record.relnamespace
    JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = relation_record.relowner
    WHERE namespace_record.nspname = 'public'
      AND relation_record.relname = 'task'
      AND relation_record.relkind = 'r'
      AND relation_record.relrowsecurity
      AND relation_record.relforcerowsecurity
      AND owner_role.rolname = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation postcondition differs: public.task';
  END IF;
END
$sara_exact_relations_owner_transition$;

-- phase: source; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';
SET LOCAL ROLE sara_migration_admin;
-- Governs idx_task_tenant_due, the due-date index the task.due_scan read shape matches.
--
-- THIS MIGRATION DESCRIBES STATE THAT ALREADY EXISTS. The index was applied directly to the
-- shared database on 2026-08-29 under the owner's standing index authority, so the read shape
-- has had it since then. What it has not had is governance: no forward migration, no reviewed
-- definition, nothing that reproduces it on a database provisioned from the manifest. This
-- migration is that record. It is written to be correct in both directions, because it will meet
-- both: a database that already has the index, and one that has never seen it.
--
-- IF NOT EXISTS, and that is the whole point of the shape. A plain CREATE INDEX would raise
-- 42P07 against the database this exists to describe, failing the entire transaction on the one
-- cluster where the object is already correct. IF NOT EXISTS makes the statement a no-op there
-- and a creation everywhere else.
--
-- The cost of IF NOT EXISTS is that it matches on NAME alone: an index called idx_task_tenant_due
-- over the wrong columns would satisfy it silently, and this migration would then "govern" an
-- object it never inspected. That is why the reviewed postcondition asserts the index definition
-- as TEXT rather than trusting this statement -- the same rule idx_email_message_sender_recency
-- was staged under. The CREATE is idempotent; the postcondition is what makes it verified.
--
-- Additive only. One index and nothing else: no column, constraint, policy, function, grant or
-- row is touched, and no data is read or written.
--
-- Ownership is the one thing outside that sentence, and it is not in this file. CREATE INDEX
-- requires ownership of the table, and the reviewed definition therefore declares a relations-only
-- atomicOwnerTransition scoped to public.task alone, applied by the runner in this same
-- transaction. It approves exactly two prestate owners, postgres and sara_migration_admin, and
-- refuses anything else -- so if public.task is already owned by the migration owner the
-- transition asserts that and changes nothing.
--
-- Plain CREATE INDEX, not CONCURRENTLY. The governed executor applies every forward migration
-- inside one transaction and CREATE INDEX CONCURRENTLY cannot run in a transaction block; none of
-- the existing forward migrations uses it. public.task held 193 rows on the owner tenant when
-- this was measured, so the exclusive build lock is milliseconds. statement_timeout below fails
-- the whole transaction closed rather than holding that lock open if it stops being true, and
-- lock_timeout keeps it from queueing behind a long reader.
--
-- The key order and the partial predicate mirror the shape's ORDER BY exactly:
--   WHERE tenant_id = $1 AND deleted_at IS NULL AND status = ANY($OPEN)
--         AND due_date IS NOT NULL AND due_date < / >= now()
--   ORDER BY due_date ASC|DESC, id ASC|DESC
-- The ORDER BY is the bare `due_date` column, never an expression, precisely so this index can
-- serve it. Any expression there -- a date_trunc, a timezone cast, a coalesce -- would still
-- return the right rows and would silently stop matching, which is the lesson
-- idx_email_message_sender_recency was built on.
--
-- `status` is deliberately NOT a key column. The open-status set is four of the six values the
-- check constraint admits, so it discards a third of the table at best, while a
-- (tenant_id, due_date) btree walks the scan's own order and lets the LIMIT stop it. A leading
-- status column would also make the index unusable for the caller-supplied status subsets the
-- shape accepts.
--
-- `deleted_at IS NULL` is in the predicate rather than the keys because every task read filters
-- on it unconditionally, which is exactly what a partial index is for.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

CREATE INDEX IF NOT EXISTS idx_task_tenant_due
  ON public.task USING btree (tenant_id, due_date)
  WHERE deleted_at IS NULL;
-- phase: postcondition; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';
SET LOCAL ROLE sara_migration_admin;
DO $task_due_scan_index_postcondition$
DECLARE
  index_def TEXT;
  index_usable BOOLEAN;
  security_enforced BOOLEAN;
BEGIN
  SELECT
    pg_catalog.pg_get_indexdef(index_class.oid),
    index_meta.indisvalid AND index_meta.indisready
  INTO index_def, index_usable
  FROM pg_catalog.pg_class AS index_class
  JOIN pg_catalog.pg_namespace AS index_namespace
    ON index_namespace.oid = index_class.relnamespace
  JOIN pg_catalog.pg_index AS index_meta
    ON index_meta.indexrelid = index_class.oid
  WHERE index_namespace.nspname = 'public'
    AND index_class.relname = 'idx_task_tenant_due';

  IF index_def IS NULL THEN
    RAISE EXCEPTION 'the task due-date index is missing';
  END IF;
  IF NOT index_usable THEN
    RAISE EXCEPTION 'the task due-date index is not valid and ready';
  END IF;

  -- This is the assertion that makes CREATE INDEX IF NOT EXISTS safe rather than merely quiet.
  -- IF NOT EXISTS matches on the index NAME alone, so on the database this migration was written
  -- to describe -- where the index already exists, applied ahead of any migration -- the CREATE
  -- is a no-op and inspects nothing. An index of that name over different columns, or without the
  -- partial predicate, would satisfy the statement and leave this migration "governing" an object
  -- it never looked at. Reading the definition back as text is what closes that.
  IF position('USING btree (tenant_id, due_date)' IN index_def) = 0 THEN
    RAISE EXCEPTION
      'the task due-date index does not match the reviewed key order: %', index_def;
  END IF;
  IF position('WHERE (deleted_at IS NULL)' IN index_def) = 0 THEN
    RAISE EXCEPTION
      'the task due-date index is not restricted to visible rows: %', index_def;
  END IF;

  -- This migration adds an index and nothing else, so the table's tenant isolation must be exactly
  -- as it was. Asserting it here is what makes "additive only" a checked claim rather than a
  -- sentence in a comment.
  SELECT relrowsecurity AND relforcerowsecurity
  INTO security_enforced
  FROM pg_catalog.pg_class
  WHERE oid = 'public.task'::regclass;
  IF NOT security_enforced THEN
    RAISE EXCEPTION 'public.task no longer enforces forced row level security';
  END IF;
END
$task_due_scan_index_postcondition$;
-- phase: step-exit; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

-- ============================================================
-- step: 20260912000000_brd3_01_entity_registry_v1
-- source: database/forward/migrations/20260912000000_brd3_01_entity_registry_v1.sql @ reviewed digest
-- sha256: 19c20e9110cbec8460dd05c984e267627ef89c0ec0a9c07847a72af1b9bd3cde
-- source authority: role:sara_migration_admin
-- owner transition: exact-relations-owner-transition-v1 -> sara_migration_admin
-- ============================================================
-- phase: owner-transition; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
DO $sara_atomic_owner_transition_caller$
DECLARE
  caller_is_superuser BOOLEAN;
BEGIN
  IF session_user <> current_user THEN
    RAISE EXCEPTION 'atomic owner transition requires a direct session without SET ROLE';
  END IF;

  SELECT rolsuper
  INTO caller_is_superuser
  FROM pg_catalog.pg_roles
  WHERE rolname = current_user;

  IF current_user NOT IN ('postgres', 'supabase_admin')
     OR caller_is_superuser IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'atomic owner transition caller is not an exact approved direct superuser';
  END IF;
END
$sara_atomic_owner_transition_caller$;
DO $sara_exact_relations_owner_transition$
DECLARE
  observed_relation_owner TEXT;
  observed_relation_kind "char";
  observed_relation_rls_enabled BOOLEAN;
  observed_relation_rls_forced BOOLEAN;
BEGIN
  SELECT
    owner_role.rolname,
    relation_record.relkind,
    relation_record.relrowsecurity,
    relation_record.relforcerowsecurity
  INTO
    observed_relation_owner,
    observed_relation_kind,
    observed_relation_rls_enabled,
    observed_relation_rls_forced
  FROM pg_catalog.pg_class AS relation_record
  JOIN pg_catalog.pg_namespace AS namespace_record
    ON namespace_record.oid = relation_record.relnamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = relation_record.relowner
  WHERE namespace_record.nspname = 'public'
    AND relation_record.relname = 'object_ref';

  IF observed_relation_owner IS NULL
     OR observed_relation_kind IS DISTINCT FROM 'r'
     OR observed_relation_rls_enabled IS DISTINCT FROM TRUE
     OR observed_relation_rls_forced IS DISTINCT FROM TRUE
     OR observed_relation_owner <> ALL (ARRAY['sara_migration_admin']::TEXT[]) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation prestate differs: public.object_ref';
  END IF;

  IF observed_relation_owner <> 'sara_migration_admin' THEN
    ALTER TABLE public.object_ref OWNER TO sara_migration_admin;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation_record
    JOIN pg_catalog.pg_namespace AS namespace_record
      ON namespace_record.oid = relation_record.relnamespace
    JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = relation_record.relowner
    WHERE namespace_record.nspname = 'public'
      AND relation_record.relname = 'object_ref'
      AND relation_record.relkind = 'r'
      AND relation_record.relrowsecurity
      AND relation_record.relforcerowsecurity
      AND owner_role.rolname = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation postcondition differs: public.object_ref';
  END IF;

  SELECT
    owner_role.rolname,
    relation_record.relkind,
    relation_record.relrowsecurity,
    relation_record.relforcerowsecurity
  INTO
    observed_relation_owner,
    observed_relation_kind,
    observed_relation_rls_enabled,
    observed_relation_rls_forced
  FROM pg_catalog.pg_class AS relation_record
  JOIN pg_catalog.pg_namespace AS namespace_record
    ON namespace_record.oid = relation_record.relnamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = relation_record.relowner
  WHERE namespace_record.nspname = 'public'
    AND relation_record.relname = 'tenant';

  IF observed_relation_owner IS NULL
     OR observed_relation_kind IS DISTINCT FROM 'r'
     OR observed_relation_rls_enabled IS DISTINCT FROM TRUE
     OR observed_relation_rls_forced IS DISTINCT FROM TRUE
     OR observed_relation_owner <> ALL (ARRAY['postgres', 'sara_migration_admin']::TEXT[]) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation prestate differs: public.tenant';
  END IF;

  IF observed_relation_owner <> 'sara_migration_admin' THEN
    ALTER TABLE public.tenant OWNER TO sara_migration_admin;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation_record
    JOIN pg_catalog.pg_namespace AS namespace_record
      ON namespace_record.oid = relation_record.relnamespace
    JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = relation_record.relowner
    WHERE namespace_record.nspname = 'public'
      AND relation_record.relname = 'tenant'
      AND relation_record.relkind = 'r'
      AND relation_record.relrowsecurity
      AND relation_record.relforcerowsecurity
      AND owner_role.rolname = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation postcondition differs: public.tenant';
  END IF;
END
$sara_exact_relations_owner_transition$;

-- phase: source; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL ROLE sara_migration_admin;
-- BRD3 slice 1 of 3: the tenant-owned entity registry.
--
-- Creates public.entity_type_definition and public.custom_entity_record, extends
-- public.object_ref by exactly one nullable column, seeds one entity type per
-- tenant for every native adapter registry entry whose backing table actually
-- exists, and puts forced RLS and the restricted sara_app grant on both new
-- tables. Frozen contract:
-- docs/plans/boards/BRD3-entity-and-field-contract.md#migration-contract.
--
-- What this migration deliberately does NOT touch:
--   * object_field_definition, object_schema_profile, prepared_object_field,
--     relationship_type_definition and the prepared_object_* family. Those are the
--     platform-owned Prepared/Object Intelligence catalog. object_field_definition
--     is global and keyed by a tenant-independent field_key, so it is structurally
--     unable to hold tenant-editable Board schema; BRD3 does not widen it and does
--     not rename it.
--   * task_board, task, board_scope, board_membership and every BRD1/BRD2
--     constraint. This slice reads none of them.
--   * object_relationship. Its column, its seeded relation type and its unique
--     tuple replacement are slice 3 (20260910020000), because they depend on
--     entity_field_definition, which is slice 2.
--   * every existing object_ref row. The new column is nullable and the new CHECK
--     only constrains object_type = 'custom_entity_record', an object_type that
--     cannot exist before this migration creates the table it names.
--
-- Why one nullable column on object_ref and no second bridge. object_ref is the
-- only tenant-scoped identity bridge and the milestone's binding non-goal forbids
-- a second one. A custom record is addressed as
-- (tenant_id, 'custom_entity_record', custom_entity_record.id) rather than by a
-- tenant-minted object_type, because object_type is consumed by platform catalogs
-- through applies_to_object_types arrays: a tenant-minted value would silently
-- widen a catalog the tenant does not own. SARA-Board.md previously showed a
-- canonical_ref column; it is rejected, because object_ref already carries
-- UNIQUE (tenant_id, object_type, object_id) and that IS the canonical reference.
--
-- Why the tenant seed lifts FORCE ROW LEVEL SECURITY on public.tenant, and why
-- that is the whole reason this migration is not a plain INSERT ... SELECT.
-- Measured from the committed schema, not assumed:
-- apps/core/src/migrations/20260515_db_isolation_hardening_v1.ts:194-195 sets
-- ENABLE + FORCE ROW LEVEL SECURITY on public.tenant, and lines 202-235 create
-- every one of its four policies `TO sara_app`. FORCE subjects the table owner to
-- policies, and no policy names the owner, so a per-tenant seed run by the
-- migration owner selects ZERO rows and reports success. That is the failure
-- shape that already cost this repository one migration
-- (see 20260728010000_evidence_research_workload_catalog_v2, whose reviewed entry
-- records the same silent-zero on platform_runtime_settings). A seed that
-- silently seeds nothing is worse than one that fails.
--
-- The fix is the one the contract prescribes: disable it transactionally under a
-- retained SHARE lock and restore before commit. Two deliberate narrowings
-- against the BRD2 precedent (20260713_brd2_02_board_membership_v1.ts:43-45,
-- which does NO FORCE *and* DISABLE on board_scope):
--   * only NO FORCE, never DISABLE. NO FORCE exempts the table owner alone.
--     DISABLE would suspend row security for sara_app as well, for the duration of
--     the transaction. Nothing here needs that, so it is not done.
--   * the SHARE lock is taken BEFORE the catalog change and held to commit, so no
--     concurrent session can insert a tenant that the seed would miss, and none
--     can observe an unprotected table through a window this migration opened.
-- The postcheck re-asserts relforcerowsecurity on public.tenant from the catalog
-- rather than trusting the statement that restored it.
--
-- Ownership: measured, and adopted in scope. This migration ALTERs public.object_ref and flips a
-- catalog flag on public.tenant, and both of those require ownership of the relation. Measured
-- live on the shared cluster: public.object_ref is owned by sara_migration_admin, public.tenant by
-- postgres.
--
-- postgres ownership of public.tenant is not drift and is not a defect on that table. It is the
-- pre-governance default. Ownership tracks the path a relation was created through: the legacy
-- Kysely runner executes as postgres, the governed v2 path does SET LOCAL ROLE
-- sara_migration_admin. Over public relkind='r' that split is 396 postgres, 56
-- sara_migration_admin, 12 supabase_admin, and an independent measurement three weeks earlier
-- found the same proportion. What is new is on this side of the line: a governed forward migration
-- runs as a NOLOGIN sara_migration_admin and therefore asserts a precondition most of the schema
-- was never built to satisfy.
--
-- So the reviewed entry for this migration declares an atomicOwnerTransition scoped to exactly the
-- two relations this file touches -- public.object_ref and public.tenant -- with their observed
-- owners as the approved prestates, and nothing else. Nothing is adopted in case it is needed
-- later. The transition, this SQL, the postcondition and the ledger row commit as one transaction
-- (scripts/db-forward-shared/v2-ledger.mjs), so a rejection after the ALTER OWNER rolls the
-- adoption back with everything else.
--
-- The preflight below stays, and stays the apply-time measurement: it names the actual owner in
-- the exception rather than letting an opaque "must be owner of table" surface at statement 40.
-- 20260826230000_email_sender_recency_index_v1 dropped an index rather than adopt one, for the
-- same class of reason.
--
-- Plain DDL, no CONCURRENTLY. The governed executor applies every forward
-- migration inside one transaction, CREATE INDEX CONCURRENTLY cannot run in a
-- transaction block, and none of the 23 committed forward migrations uses it.
-- Both new tables are created empty in this same transaction, so every index on
-- them is built over zero rows.
--
-- Idempotence: CREATE TABLE IF NOT EXISTS, ADD COLUMN IF NOT EXISTS, CREATE INDEX
-- IF NOT EXISTS, DO blocks that read pg_constraint before ALTER, CREATE OR REPLACE
-- FUNCTION, DROP TRIGGER IF EXISTS before CREATE TRIGGER, DROP POLICY IF EXISTS
-- before CREATE POLICY, and a seed keyed by (tenant_id, key) with ON CONFLICT DO
-- UPDATE. A second apply changes nothing and fails nothing.
--
-- Reversal: database/forward/rollbacks/20260912000000_brd3_01_entity_registry_v1.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $brd3_01_preflight$
DECLARE
  missing_relation TEXT;
  actual_owner NAME;
BEGIN
  FOREACH missing_relation IN ARRAY ARRAY[
    'public.tenant',
    'public.object_ref'
  ]
  LOOP
    IF to_regclass(missing_relation) IS NULL THEN
      RAISE EXCEPTION
        'BRD3 entity registry preflight failed: required relation % is missing', missing_relation
        USING ERRCODE = '42P01';
    END IF;
  END LOOP;

  IF to_regprocedure('public.app_can_access_tenant(uuid)') IS NULL THEN
    RAISE EXCEPTION
      'BRD3 entity registry preflight failed: the tenant security authority is missing'
      USING ERRCODE = '42883';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'sara_app') THEN
    RAISE EXCEPTION
      'BRD3 entity registry preflight failed: the restricted runtime role sara_app is absent'
      USING ERRCODE = '42704';
  END IF;

  -- Ownership, named. ALTER TABLE on object_ref and the transactional FORCE flip
  -- on tenant both require ownership; an unowned relation must say so here rather
  -- than fail opaquely mid-migration.
  FOREACH missing_relation IN ARRAY ARRAY[
    'public.tenant',
    'public.object_ref'
  ]
  LOOP
    SELECT pg_catalog.pg_get_userbyid(relation.relowner)
    INTO actual_owner
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = missing_relation::regclass;

    IF NOT pg_catalog.pg_has_role(CURRENT_USER, actual_owner, 'USAGE') THEN
      RAISE EXCEPTION
        'BRD3 entity registry preflight failed: % is owned by % and the executing role % cannot alter it',
        missing_relation, actual_owner, CURRENT_USER
        USING ERRCODE = '42501';
    END IF;
  END LOOP;

  -- object_ref(tenant_id, id) is the composite reference target every BRD3 table
  -- uses. BRD2 created it as a unique index rather than a constraint
  -- (20260713_board_core_v1.ts:27), which a foreign key may reference; assert it
  -- exists before declaring keys against it.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'object_ref'
      AND indexname = 'idx_object_ref_tenant_id_id_unique'
  ) THEN
    RAISE EXCEPTION
      'BRD3 entity registry preflight failed: idx_object_ref_tenant_id_id_unique is missing'
      USING ERRCODE = '42704';
  END IF;
END
$brd3_01_preflight$;

-- Freeze the tenant set before the catalog flip below and hold the lock to
-- commit, so the seed cannot miss a tenant created concurrently and no session
-- observes public.tenant through a window this migration opened.
LOCK TABLE public.tenant IN SHARE MODE;

CREATE TABLE IF NOT EXISTS public.entity_type_definition (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  name_singular TEXT NOT NULL,
  name_plural TEXT NOT NULL,
  description TEXT,
  icon TEXT,
  color TEXT,
  entity_kind TEXT NOT NULL,
  backing_type TEXT NOT NULL,
  backing_object_type TEXT,
  backing_table TEXT,
  title_field_id UUID,
  schema_version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Every dependent reference into this table is tenant-composite, so a
  -- cross-tenant entity type is unrepresentable rather than merely rejected.
  CONSTRAINT entity_type_definition_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT entity_type_definition_tenant_key_unique UNIQUE (tenant_id, key),
  -- custom_entity_record carries entity_kind and closes it into its foreign key,
  -- so a custom record cannot be attached to a system entity type without a
  -- trigger and without a cross-table lookup at write time.
  CONSTRAINT entity_type_definition_tenant_id_kind_unique UNIQUE (tenant_id, id, entity_kind),
  -- A manifest export stamps the type's schema_version; carrying it in a
  -- composite key lets a versioned reference be declarative.
  CONSTRAINT entity_type_definition_tenant_id_version_unique UNIQUE (tenant_id, id, schema_version),

  CONSTRAINT entity_type_definition_key_shape_check CHECK (
    btrim(key) <> ''
    AND key !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ),
  CONSTRAINT entity_type_definition_names_check CHECK (
    btrim(name_singular) <> '' AND btrim(name_plural) <> ''
  ),
  CONSTRAINT entity_type_definition_entity_kind_check CHECK (entity_kind IN ('system', 'custom')),
  CONSTRAINT entity_type_definition_backing_type_check CHECK (
    backing_type IN ('native_table', 'generic_record')
  ),
  CONSTRAINT entity_type_definition_status_check CHECK (status IN ('active', 'archived')),
  CONSTRAINT entity_type_definition_schema_version_check CHECK (schema_version > 0),
  CONSTRAINT entity_type_definition_archival_check CHECK (
    (status = 'active' AND archived_at IS NULL)
    OR (status = 'archived' AND archived_at IS NOT NULL)
  ),
  -- A system type is an adapter over a physical table and must name both halves;
  -- a custom type is backed by custom_entity_record and must name neither. One
  -- check, both directions, so neither shape can be half-stated.
  CONSTRAINT entity_type_definition_backing_shape_check CHECK (
    (
      entity_kind = 'system'
      AND backing_type = 'native_table'
      AND backing_object_type IS NOT NULL
      AND backing_table IS NOT NULL
    )
    OR (
      entity_kind = 'custom'
      AND backing_type = 'generic_record'
      AND backing_object_type IS NULL
      AND backing_table IS NULL
    )
  )
);

-- One entity type per native object type per tenant. Partial, because
-- backing_object_type is null for every custom type and those must not collide.
CREATE UNIQUE INDEX IF NOT EXISTS entity_type_definition_tenant_backing_object_type_unique
  ON public.entity_type_definition (tenant_id, backing_object_type)
  WHERE backing_object_type IS NOT NULL;

CREATE INDEX IF NOT EXISTS entity_type_definition_tenant_status_idx
  ON public.entity_type_definition (tenant_id, status, entity_kind);

CREATE TABLE IF NOT EXISTS public.custom_entity_record (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  entity_type_id UUID NOT NULL,
  -- Denormalised so that "this record's type is a custom type" is a foreign key
  -- rather than a trigger. See the composite key below.
  entity_kind TEXT NOT NULL DEFAULT 'custom',
  title TEXT NOT NULL,
  canonical_key TEXT,
  created_by_type TEXT NOT NULL,
  created_by_id UUID,
  updated_by UUID,
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT custom_entity_record_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT custom_entity_record_entity_kind_check CHECK (entity_kind = 'custom'),
  CONSTRAINT custom_entity_record_title_check CHECK (btrim(title) <> ''),
  CONSTRAINT custom_entity_record_created_by_type_check CHECK (
    created_by_type IN ('user', 'agent', 'system', 'import')
  ),
  -- Cross-tenant AND cross-kind in one declaration: the tenant must match and the
  -- referenced type must be a custom type, because entity_kind is pinned to
  -- 'custom' by the check above and travels inside the key.
  CONSTRAINT custom_entity_record_type_tenant_kind_fkey
    FOREIGN KEY (tenant_id, entity_type_id, entity_kind)
    REFERENCES public.entity_type_definition (tenant_id, id, entity_kind)
    ON DELETE CASCADE
);

-- canonical_key is a stable import/manifest key and is never a runtime id, so it
-- is unique per type where present and absent otherwise.
CREATE UNIQUE INDEX IF NOT EXISTS custom_entity_record_tenant_type_canonical_key_unique
  ON public.custom_entity_record (tenant_id, entity_type_id, canonical_key)
  WHERE canonical_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS custom_entity_record_tenant_type_live_idx
  ON public.custom_entity_record (tenant_id, entity_type_id, created_at DESC)
  WHERE archived_at IS NULL;

-- object_ref extension: exactly one nullable column, one composite foreign key,
-- one check.
ALTER TABLE public.object_ref
  ADD COLUMN IF NOT EXISTS entity_type_definition_id UUID NULL;

DO $brd3_01_object_ref_constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.object_ref'::regclass
      AND conname = 'object_ref_entity_type_definition_tenant_fkey'
  ) THEN
    -- MATCH SIMPLE (the default) is the point: a native object_ref row leaves the
    -- column null and the key is not enforced against it, so no existing row
    -- becomes invalid. A populated column must name a type in the SAME tenant.
    ALTER TABLE public.object_ref
      ADD CONSTRAINT object_ref_entity_type_definition_tenant_fkey
      FOREIGN KEY (tenant_id, entity_type_definition_id)
      REFERENCES public.entity_type_definition (tenant_id, id);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.object_ref'::regclass
      AND conname = 'object_ref_custom_entity_type_check'
  ) THEN
    -- A custom record's ref must name its type. Added validated rather than
    -- NOT VALID: object_type = 'custom_entity_record' cannot occur before this
    -- migration, so every pre-existing row satisfies it, and leaving a permanent
    -- NOT VALID entry would enlarge database/v2/baseline-contract.json's
    -- accepted_not_valid list for no gain. Splitting into NOT VALID + VALIDATE
    -- buys nothing here: the executor holds one transaction, so the ACCESS
    -- EXCLUSIVE lock taken by ADD COLUMN above is held to commit either way, and
    -- the validation scan happens in both shapes. statement_timeout bounds it.
    ALTER TABLE public.object_ref
      ADD CONSTRAINT object_ref_custom_entity_type_check
      CHECK (
        object_type <> 'custom_entity_record'
        OR entity_type_definition_id IS NOT NULL
      );
  END IF;
END
$brd3_01_object_ref_constraints$;

CREATE INDEX IF NOT EXISTS object_ref_entity_type_definition_idx
  ON public.object_ref (tenant_id, entity_type_definition_id)
  WHERE entity_type_definition_id IS NOT NULL;

-- Every custom record gets exactly one object_ref row in the same transaction as
-- the record, so fields, relations, Boards and AI tools address it through the
-- bridge they already use for a Task. Archival is archived_at, never a delete,
-- and the ref's deleted_at is projected from it rather than maintained
-- separately.
--
-- SECURITY INVOKER, matching every BRD2 Board trigger
-- (20260713_brd2_02_board_membership_v1.ts:394-417): the writer is sara_app and
-- the row it writes is in its own tenant, so no privilege needs to be crossed.
-- A SECURITY DEFINER here would be a standing cross-tenant write capability that
-- nothing in this contract requires.
CREATE OR REPLACE FUNCTION public.custom_entity_record_object_ref_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $custom_entity_record_object_ref$
BEGIN
  INSERT INTO public.object_ref (
    tenant_id,
    object_type,
    object_id,
    source_kind,
    source_hash,
    entity_type_definition_id,
    deleted_at,
    created_at,
    updated_at
  )
  VALUES (
    NEW.tenant_id,
    'custom_entity_record',
    NEW.id,
    CASE NEW.created_by_type
      WHEN 'user' THEN 'user_created'
      WHEN 'agent' THEN 'agent_created'
      WHEN 'system' THEN 'system_created'
      WHEN 'import' THEN 'imported'
      ELSE 'unknown'
    END,
    md5(NEW.id::text || ':' || NEW.entity_type_id::text || ':' || NEW.title),
    NEW.entity_type_id,
    NEW.archived_at,
    NOW(),
    NOW()
  )
  ON CONFLICT (tenant_id, object_type, object_id) DO UPDATE
  SET entity_type_definition_id = EXCLUDED.entity_type_definition_id,
      source_hash = EXCLUDED.source_hash,
      deleted_at = EXCLUDED.deleted_at,
      updated_at = NOW();

  RETURN NULL;
END;
$custom_entity_record_object_ref$;

-- A custom record's tenant and type are its identity. Changing either would
-- silently re-home a row that other tables already reference by
-- (tenant_id, object_ref_id), so it is refused rather than cascaded.
CREATE OR REPLACE FUNCTION public.custom_entity_record_identity_immutable_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $custom_entity_record_identity_immutable$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.entity_type_id IS DISTINCT FROM OLD.entity_type_id
  THEN
    RAISE EXCEPTION
      'BRD3 custom entity record identity is immutable: tenant_id and entity_type_id cannot change'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$custom_entity_record_identity_immutable$;

CREATE OR REPLACE FUNCTION public.brd3_touch_updated_at_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $brd3_touch_updated_at$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$brd3_touch_updated_at$;

REVOKE ALL ON FUNCTION public.custom_entity_record_object_ref_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.custom_entity_record_identity_immutable_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.brd3_touch_updated_at_v1() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.custom_entity_record_object_ref_v1() TO sara_app;
GRANT EXECUTE ON FUNCTION public.custom_entity_record_identity_immutable_v1() TO sara_app;
GRANT EXECUTE ON FUNCTION public.brd3_touch_updated_at_v1() TO sara_app;

DROP TRIGGER IF EXISTS custom_entity_record_identity_immutable ON public.custom_entity_record;
CREATE TRIGGER custom_entity_record_identity_immutable
  BEFORE UPDATE ON public.custom_entity_record
  FOR EACH ROW
  EXECUTE FUNCTION public.custom_entity_record_identity_immutable_v1();

DROP TRIGGER IF EXISTS custom_entity_record_touch_updated_at ON public.custom_entity_record;
CREATE TRIGGER custom_entity_record_touch_updated_at
  BEFORE UPDATE ON public.custom_entity_record
  FOR EACH ROW
  EXECUTE FUNCTION public.brd3_touch_updated_at_v1();

DROP TRIGGER IF EXISTS custom_entity_record_maintain_object_ref ON public.custom_entity_record;
CREATE TRIGGER custom_entity_record_maintain_object_ref
  AFTER INSERT OR UPDATE ON public.custom_entity_record
  FOR EACH ROW
  EXECUTE FUNCTION public.custom_entity_record_object_ref_v1();

DROP TRIGGER IF EXISTS entity_type_definition_touch_updated_at ON public.entity_type_definition;
CREATE TRIGGER entity_type_definition_touch_updated_at
  BEFORE UPDATE ON public.entity_type_definition
  FOR EACH ROW
  EXECUTE FUNCTION public.brd3_touch_updated_at_v1();

-- Native adapter seed.
--
-- The registry is committed source, not tenant data, and it is NOT restated here.
-- Every row below is a transcription of BOARD_NATIVE_ENTITY_ADAPTERS_V1 in
-- apps/core/src/services/BoardNativeEntityAdapters.ts:104-281, which already
-- landed and is already what EntitySchemaService projects native fields from.
-- Its boundary was measured there, not chosen here: it is exactly the object-type
-- vocabulary PreparedObjectRegistrationService writes into object_ref
-- (services/prepared-metadata/types.ts), minus the two entries that cannot
-- satisfy the registry shape and are recorded in
-- BOARD_NATIVE_ENTITY_ADAPTERS_DEFERRED_V1 rather than dropped:
--   * contact  -- public.contact is a security_invoker view over public.person
--                 with no single title column (first_name and last_name are
--                 separate and both NOT NULL);
--   * agent_todo -- public.agent_todos has no title or name column and carries no
--                 tenant_id, so it cannot satisfy the tenant-composite reference
--                 every BRD3 table requires.
-- Neither is seeded. That is a decision with a measurement behind it, not a gap.
--
-- The columns transcribed are entity_type_key -> key, object_type ->
-- backing_object_type, backing_table -> backing_table, name_singular and
-- name_plural verbatim. The registry's title_column and native_fields are NOT
-- consumed here: they materialise as entity_field_definition rows, which is
-- slice 2. If this list and the TypeScript ever disagree, the TypeScript is the
-- source and this seed is the defect.
--
-- Two shapes in that list are easy to get wrong and are therefore called out:
-- initiative's title column is `name`, not `title` (initiative is this product's
-- Projects concept), and the entity_type_key for Goals is `initiative_goal`, not
-- `goal`. Table names are inconsistently pluralised upstream -- `task` and
-- `company` singular, `assets` and `notes` plural -- so backing_table is
-- transcribed, never derived from the key.
--
-- A registry entry whose backing table does not exist on this target is SKIPPED
-- via to_regclass and named in a NOTICE, per the contract, rather than failing
-- the run: the registry is one committed list serving several deployments and a
-- table that has not landed yet is not an error.
--
-- Seeded rows are addressed by the stable (tenant_id, key) pair, never by an
-- environment row id, so a re-run resolves the same rows. schema_version starts
-- at 1; every field this seed's companion slice creates records
-- introduced_in_schema_version = 1.
--
-- title_field_id stays null here. The title field is a row in
-- entity_field_definition, which slice 2 creates; slice 2 seeds it and sets this
-- column, and adds the composite (tenant_id, title_field_id) foreign key that
-- makes a cross-tenant title unrepresentable. It cannot be declared before its
-- target table exists.
ALTER TABLE public.tenant NO FORCE ROW LEVEL SECURITY;

DO $brd3_01_native_seed$
DECLARE
  seeded_types BIGINT;
  seeded_tenants BIGINT;
  skipped TEXT;
BEGIN
  CREATE TEMP TABLE brd3_native_entity_registry (
    key TEXT PRIMARY KEY,
    name_singular TEXT NOT NULL,
    name_plural TEXT NOT NULL,
    backing_object_type TEXT NOT NULL,
    backing_table TEXT NOT NULL
  ) ON COMMIT DROP;

  INSERT INTO brd3_native_entity_registry
    (key, name_singular, name_plural, backing_object_type, backing_table)
  VALUES
    ('task', 'Task', 'Tasks', 'task', 'task'),
    ('note', 'Note', 'Notes', 'note', 'notes'),
    ('company', 'Company', 'Companies', 'company', 'company'),
    ('initiative', 'Initiative', 'Initiatives', 'initiative', 'initiative'),
    ('initiative_goal', 'Goal', 'Goals', 'initiative_goal', 'initiative_goal'),
    ('initiative_deliverable', 'Deliverable', 'Deliverables', 'initiative_deliverable', 'initiative_deliverable'),
    ('ai_proposal', 'Proposal', 'Proposals', 'ai_proposal', 'ai_proposal'),
    ('calendar_event', 'Calendar event', 'Calendar events', 'calendar_event', 'calendar_event'),
    ('email_message', 'Email', 'Emails', 'email_message', 'email_message'),
    ('email_thread', 'Email thread', 'Email threads', 'email_thread', 'email_thread'),
    ('asset', 'Asset', 'Assets', 'asset', 'assets');

  FOR skipped IN
    SELECT registry.key
    FROM brd3_native_entity_registry AS registry
    WHERE to_regclass(format('public.%I', registry.backing_table)) IS NULL
    ORDER BY registry.key
  LOOP
    RAISE NOTICE
      'BRD3 entity registry receipt: native entity type % skipped, backing table is absent on this target',
      skipped;
  END LOOP;

  INSERT INTO public.entity_type_definition (
    tenant_id,
    key,
    name_singular,
    name_plural,
    description,
    entity_kind,
    backing_type,
    backing_object_type,
    backing_table,
    schema_version,
    status
  )
  SELECT
    tenant_row.id,
    registry.key,
    registry.name_singular,
    registry.name_plural,
    format('Native %s entity, projected read-only from public.%s.', registry.name_singular, registry.backing_table),
    'system',
    'native_table',
    registry.backing_object_type,
    registry.backing_table,
    1,
    'active'
  FROM public.tenant AS tenant_row
  CROSS JOIN brd3_native_entity_registry AS registry
  WHERE to_regclass(format('public.%I', registry.backing_table)) IS NOT NULL
  ON CONFLICT (tenant_id, key) DO UPDATE
  SET name_singular = EXCLUDED.name_singular,
      name_plural = EXCLUDED.name_plural,
      description = EXCLUDED.description,
      backing_object_type = EXCLUDED.backing_object_type,
      backing_table = EXCLUDED.backing_table,
      updated_at = NOW()
  WHERE entity_type_definition.entity_kind = 'system';

  SELECT count(*), count(DISTINCT tenant_id)
  INTO seeded_types, seeded_tenants
  FROM public.entity_type_definition
  WHERE entity_kind = 'system';

  -- A zero-row seed is the answer that stops every further check, so it is proved
  -- rather than reported. If public.tenant holds rows and none was seeded, the
  -- NO FORCE above did not take effect and this migration would otherwise commit
  -- an empty registry that looks exactly like a correct one.
  IF EXISTS (SELECT 1 FROM public.tenant) AND seeded_types = 0 THEN
    RAISE EXCEPTION
      'BRD3 entity registry seed failed: tenants exist but no native entity type was seeded'
      USING ERRCODE = '55000';
  END IF;

  RAISE NOTICE
    'BRD3 entity registry receipt: % native entity type rows across % tenants',
    seeded_types, seeded_tenants;
END
$brd3_01_native_seed$;

ALTER TABLE public.tenant FORCE ROW LEVEL SECURITY;

-- Runtime access is the restricted sara_app role and nothing else. Applied after
-- the administrative seed, because FORCE ROW LEVEL SECURITY subjects a
-- non-BYPASSRLS table owner to its own policies.
ALTER TABLE public.entity_type_definition ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.entity_type_definition FORCE ROW LEVEL SECURITY;
ALTER TABLE public.custom_entity_record ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.custom_entity_record FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.entity_type_definition FROM PUBLIC;
REVOKE ALL ON TABLE public.custom_entity_record FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.entity_type_definition TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.custom_entity_record TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.entity_type_definition;
CREATE POLICY sara_app_tenant_isolation ON public.entity_type_definition
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.custom_entity_record;
CREATE POLICY sara_app_tenant_isolation ON public.custom_entity_record
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

COMMENT ON TABLE public.entity_type_definition IS
  'BRD3 tenant-owned entity type registry; system types are adapters over a native table, custom types are backed by custom_entity_record.';
COMMENT ON TABLE public.custom_entity_record IS
  'BRD3 generic backing store for custom entity types; native objects are never copied here.';
COMMENT ON COLUMN public.object_ref.entity_type_definition_id IS
  'BRD3 tenant-composite link to the entity type this ref is addressed as; required for object_type = custom_entity_record, otherwise adapter-populated or null.';

DO $brd3_01_postcheck$
DECLARE
  observed INTEGER;
BEGIN
  -- Both new tables must be forced-RLS with exactly the reviewed policy shape.
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_class AS relation
  JOIN pg_catalog.pg_namespace AS relation_namespace
    ON relation_namespace.oid = relation.relnamespace
  WHERE relation_namespace.nspname = 'public'
    AND relation.relname IN ('entity_type_definition', 'custom_entity_record')
    AND relation.relkind = 'r'
    AND relation.relrowsecurity
    AND relation.relforcerowsecurity;

  IF observed <> 2 THEN
    RAISE EXCEPTION
      'BRD3 entity registry postcheck failed: % of 2 new relations are forced-RLS', observed
      USING ERRCODE = '55000';
  END IF;

  -- pg_get_expr qualifies function names by visibility. Pin the deparse
  -- context before comparing the reviewed tenant policy shape.
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, public', true);

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_policy AS policy
  JOIN pg_catalog.pg_class AS relation ON relation.oid = policy.polrelid
  JOIN pg_catalog.pg_namespace AS relation_namespace
    ON relation_namespace.oid = relation.relnamespace
  WHERE relation_namespace.nspname = 'public'
    AND relation.relname IN ('entity_type_definition', 'custom_entity_record')
    AND policy.polname = 'sara_app_tenant_isolation'
    AND pg_catalog.pg_get_expr(policy.polqual, policy.polrelid, TRUE)
        = 'app_can_access_tenant(tenant_id)'
    AND pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid, TRUE)
        = 'app_can_access_tenant(tenant_id)';

  IF observed <> 2 THEN
    RAISE EXCEPTION
      'BRD3 entity registry postcheck failed: % of 2 tenant isolation policies match the reviewed shape', observed
      USING ERRCODE = '55000';
  END IF;

  -- No role other than sara_app may reach the new tables.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS relation_namespace
      ON relation_namespace.oid = relation.relnamespace
    CROSS JOIN LATERAL aclexplode(
      COALESCE(relation.relacl, acldefault('r', relation.relowner))
    ) AS privilege
    LEFT JOIN pg_catalog.pg_roles AS grantee ON grantee.oid = privilege.grantee
    WHERE relation_namespace.nspname = 'public'
      AND relation.relname IN ('entity_type_definition', 'custom_entity_record')
      AND (
        privilege.grantee = 0
        OR grantee.rolname IN ('anon', 'authenticated', 'service_role')
      )
  ) THEN
    RAISE EXCEPTION
      'BRD3 entity registry postcheck failed: a browser or platform role can reach a new BRD3 relation'
      USING ERRCODE = '55000';
  END IF;

  -- The transactional exemption taken for the seed must be gone before commit.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS relation_namespace
      ON relation_namespace.oid = relation.relnamespace
    WHERE relation_namespace.nspname = 'public'
      AND relation.relname = 'tenant'
      AND relation.relrowsecurity
      AND relation.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION
      'BRD3 entity registry postcheck failed: public.tenant did not regain FORCE ROW LEVEL SECURITY'
      USING ERRCODE = '55000';
  END IF;

  -- The object_ref extension is exactly one nullable column plus its two
  -- constraints; a NOT NULL column here would have invalidated every existing row.
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'object_ref'
      AND column_name = 'entity_type_definition_id'
      AND data_type = 'uuid'
      AND is_nullable = 'YES'
  ) THEN
    RAISE EXCEPTION
      'BRD3 entity registry postcheck failed: object_ref.entity_type_definition_id is missing or not nullable'
      USING ERRCODE = '55000';
  END IF;

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_constraint
  WHERE conrelid = 'public.object_ref'::regclass
    AND conname IN (
      'object_ref_entity_type_definition_tenant_fkey',
      'object_ref_custom_entity_type_check'
    )
    AND convalidated;

  IF observed <> 2 THEN
    RAISE EXCEPTION
      'BRD3 entity registry postcheck failed: % of 2 object_ref constraints are present and validated', observed
      USING ERRCODE = '55000';
  END IF;

  -- Every seeded type is a system type in the shape the backing check demands,
  -- at schema_version 1, with no title field claimed yet.
  IF EXISTS (
    SELECT 1
    FROM public.entity_type_definition
    WHERE entity_kind = 'system'
      AND (
        backing_type <> 'native_table'
        OR backing_object_type IS NULL
        OR backing_table IS NULL
        OR schema_version <> 1
        OR status <> 'active'
      )
  ) THEN
    RAISE EXCEPTION
      'BRD3 entity registry postcheck failed: a seeded native entity type is not in the reviewed shape'
      USING ERRCODE = '55000';
  END IF;
END
$brd3_01_postcheck$;
-- phase: postcondition; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL ROLE sara_migration_admin;
DO $brd3_entity_registry_postcondition$
DECLARE
  observed INTEGER;
BEGIN
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_class AS relation
  JOIN pg_catalog.pg_namespace AS relation_namespace
    ON relation_namespace.oid = relation.relnamespace
  WHERE relation_namespace.nspname = 'public'
    AND relation.relname IN ('entity_type_definition', 'custom_entity_record')
    AND relation.relkind = 'r'
    AND relation.relrowsecurity
    AND relation.relforcerowsecurity;
  IF observed <> 2 THEN
    RAISE EXCEPTION 'BRD3 entity registry relations are not both forced-RLS';
  END IF;

  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, public', true);

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_policy AS policy
  JOIN pg_catalog.pg_class AS relation ON relation.oid = policy.polrelid
  JOIN pg_catalog.pg_namespace AS relation_namespace
    ON relation_namespace.oid = relation.relnamespace
  WHERE relation_namespace.nspname = 'public'
    AND relation.relname IN ('entity_type_definition', 'custom_entity_record')
    AND policy.polname = 'sara_app_tenant_isolation'
    AND pg_catalog.pg_get_expr(policy.polqual, policy.polrelid, TRUE)
        = 'app_can_access_tenant(tenant_id)'
    AND pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid, TRUE)
        = 'app_can_access_tenant(tenant_id)';
  IF observed <> 2 THEN
    RAISE EXCEPTION 'BRD3 entity registry tenant isolation policies differ from the reviewed shape';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS relation_namespace
      ON relation_namespace.oid = relation.relnamespace
    WHERE relation_namespace.nspname = 'public'
      AND relation.relname = 'tenant'
      AND relation.relrowsecurity
      AND relation.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'public.tenant is no longer forced-RLS after the BRD3 entity registry seed';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'object_ref'
      AND column_name = 'entity_type_definition_id'
      AND data_type = 'uuid'
      AND is_nullable = 'YES'
  ) THEN
    RAISE EXCEPTION 'object_ref.entity_type_definition_id is missing or not nullable';
  END IF;

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_constraint
  WHERE conrelid = 'public.object_ref'::regclass
    AND convalidated
    AND conname IN (
      'object_ref_entity_type_definition_tenant_fkey',
      'object_ref_custom_entity_type_check'
    );
  IF observed <> 2 THEN
    RAISE EXCEPTION 'the BRD3 object_ref constraints are missing or not validated';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger AS guard
    JOIN pg_catalog.pg_class AS relation ON relation.oid = guard.tgrelid
    JOIN pg_catalog.pg_namespace AS relation_namespace
      ON relation_namespace.oid = relation.relnamespace
    WHERE relation_namespace.nspname = 'public'
      AND relation.relname = 'custom_entity_record'
      AND guard.tgname = 'custom_entity_record_maintain_object_ref'
      AND NOT guard.tgisinternal
  ) THEN
    RAISE EXCEPTION 'the custom entity record object_ref trigger is missing';
  END IF;
END
$brd3_entity_registry_postcondition$;
-- phase: step-exit; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

-- ============================================================
-- step: 20260912030000_atomic_unit_representation_ownership_v1
-- source: database/forward/migrations/20260912030000_atomic_unit_representation_ownership_v1.sql @ reviewed digest
-- sha256: 9218aeeebaee12318298a52f7fe4b16975413efd5037faa42dddce7de4c1c34f
-- source authority: role:sara_migration_admin
-- owner transition: exact-relations-owner-transition-v1 -> sara_migration_admin
-- ============================================================
-- phase: owner-transition; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
DO $sara_atomic_owner_transition_caller$
DECLARE
  caller_is_superuser BOOLEAN;
BEGIN
  IF session_user <> current_user THEN
    RAISE EXCEPTION 'atomic owner transition requires a direct session without SET ROLE';
  END IF;

  SELECT rolsuper
  INTO caller_is_superuser
  FROM pg_catalog.pg_roles
  WHERE rolname = current_user;

  IF current_user NOT IN ('postgres', 'supabase_admin')
     OR caller_is_superuser IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'atomic owner transition caller is not an exact approved direct superuser';
  END IF;
END
$sara_atomic_owner_transition_caller$;
DO $sara_exact_relations_owner_transition$
DECLARE
  observed_relation_owner TEXT;
  observed_relation_kind "char";
  observed_relation_rls_enabled BOOLEAN;
  observed_relation_rls_forced BOOLEAN;
BEGIN
  SELECT
    owner_role.rolname,
    relation_record.relkind,
    relation_record.relrowsecurity,
    relation_record.relforcerowsecurity
  INTO
    observed_relation_owner,
    observed_relation_kind,
    observed_relation_rls_enabled,
    observed_relation_rls_forced
  FROM pg_catalog.pg_class AS relation_record
  JOIN pg_catalog.pg_namespace AS namespace_record
    ON namespace_record.oid = relation_record.relnamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = relation_record.relowner
  WHERE namespace_record.nspname = 'public'
    AND relation_record.relname = 'rag_chunk';

  IF observed_relation_owner IS NULL
     OR observed_relation_kind IS DISTINCT FROM 'r'
     OR observed_relation_rls_enabled IS DISTINCT FROM TRUE
     OR observed_relation_rls_forced IS DISTINCT FROM TRUE
     OR observed_relation_owner <> ALL (ARRAY['postgres', 'sara_migration_admin']::TEXT[]) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation prestate differs: public.rag_chunk';
  END IF;

  IF observed_relation_owner <> 'sara_migration_admin' THEN
    ALTER TABLE public.rag_chunk OWNER TO sara_migration_admin;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation_record
    JOIN pg_catalog.pg_namespace AS namespace_record
      ON namespace_record.oid = relation_record.relnamespace
    JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = relation_record.relowner
    WHERE namespace_record.nspname = 'public'
      AND relation_record.relname = 'rag_chunk'
      AND relation_record.relkind = 'r'
      AND relation_record.relrowsecurity
      AND relation_record.relforcerowsecurity
      AND owner_role.rolname = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation postcondition differs: public.rag_chunk';
  END IF;
END
$sara_exact_relations_owner_transition$;

-- phase: source; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
SET LOCAL ROLE sara_migration_admin;
-- Atomic Unit retrieval representations (AU-M05 / Control C9 plan-item:AU5.representations).
--
-- Two additive changes, both inert until a governed AU5 cell (`au5.representations.v1`)
-- admits a writer:
--
--   1. public.rag_chunk learns who owns a chunk. Existing rows are source chunks and stay
--      exactly what they were (`owner_kind = 'source'`, every owner column NULL). A stored
--      Atomic Unit or a virtual unit may now own a chunk; the discriminating columns mirror the
--      frozen owner contract in
--      apps/core/src/services/atomic-units/AtomicUnitRetrievalRepresentationTypes.ts and the
--      database admits exactly one owner shape per row.
--
--   2. public.atomic_unit_representation_binding is the fenced binding between an owner and
--      its canonical representation artifact: exposure state, binding version, owner generation
--      hash, representation revision, embedding revision, winning operation. `active` is
--      impossible without an artifact, an embedding revision, and a winning operation.
--
-- Nothing here changes source-object readiness: representation chunks keep the lineage
-- source as object_ref_id but carry the owner generation hash as source_hash, so every
-- existing join on object_ref.source_hash = rag_chunk.source_hash stays blind to them.
-- No retrieval branch, no consumer, no runtime writer is activated by this migration.
--
-- public.rag_chunk is still owned by postgres on the shared cluster (measured 2026-09-05), so
-- the reviewed registration adopts it into sara_migration_admin first, exactly like
-- 20260813000000_chat_messages_semantic did for public.chat_messages.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.rag_chunk
  ADD COLUMN owner_kind TEXT NOT NULL DEFAULT 'source',
  ADD COLUMN owner_atomic_unit_id UUID,
  ADD COLUMN owner_head_key TEXT,
  ADD COLUMN owner_head_version INTEGER,
  ADD COLUMN owner_virtual_provider_id TEXT,
  ADD COLUMN owner_virtual_provider_version TEXT,
  ADD COLUMN owner_subject_object_ref_id UUID,
  ADD COLUMN owner_primary_scope_object_ref_id UUID,
  ADD COLUMN owner_source_object_ref_id UUID,
  ADD COLUMN owner_source_version INTEGER,
  ADD COLUMN owner_source_hash TEXT;

ALTER TABLE public.rag_chunk
  ADD CONSTRAINT rag_chunk_owner_kind_check
    CHECK (owner_kind = ANY (ARRAY['source'::text, 'stored_unit'::text, 'virtual_unit'::text]));

-- Exactly one owner shape per row: source rows carry no owner, stored-unit rows carry the
-- stored triple only, virtual-unit rows carry the virtual septuple only.
ALTER TABLE public.rag_chunk
  ADD CONSTRAINT rag_chunk_owner_shape_check
    CHECK (
      (
        owner_kind = 'source'
        AND owner_atomic_unit_id IS NULL
        AND owner_head_key IS NULL
        AND owner_head_version IS NULL
        AND owner_virtual_provider_id IS NULL
        AND owner_virtual_provider_version IS NULL
        AND owner_subject_object_ref_id IS NULL
        AND owner_primary_scope_object_ref_id IS NULL
        AND owner_source_object_ref_id IS NULL
        AND owner_source_version IS NULL
        AND owner_source_hash IS NULL
      )
      OR (
        owner_kind = 'stored_unit'
        AND owner_atomic_unit_id IS NOT NULL
        AND owner_head_key IS NOT NULL
        AND owner_head_version IS NOT NULL
        AND owner_head_version > 0
        AND owner_virtual_provider_id IS NULL
        AND owner_virtual_provider_version IS NULL
        AND owner_subject_object_ref_id IS NULL
        AND owner_primary_scope_object_ref_id IS NULL
        AND owner_source_object_ref_id IS NULL
        AND owner_source_version IS NULL
        AND owner_source_hash IS NULL
      )
      OR (
        owner_kind = 'virtual_unit'
        AND owner_atomic_unit_id IS NULL
        AND owner_head_key IS NULL
        AND owner_head_version IS NULL
        AND owner_virtual_provider_id IS NOT NULL
        AND owner_virtual_provider_version IS NOT NULL
        AND owner_subject_object_ref_id IS NOT NULL
        AND owner_primary_scope_object_ref_id IS NOT NULL
        AND owner_source_object_ref_id IS NOT NULL
        AND owner_source_version IS NOT NULL
        AND owner_source_version > 0
        AND owner_source_hash IS NOT NULL
      )
    );

CREATE INDEX idx_rag_chunk_owner_current
  ON public.rag_chunk (tenant_id, owner_kind, object_ref_id)
  WHERE owner_kind <> 'source' AND is_current = TRUE;

CREATE TABLE public.atomic_unit_representation_binding (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::UUID,
  -- Stable owner identity across generations (sha256 hex, computed by the store).
  owner_key TEXT NOT NULL,
  owner_kind TEXT NOT NULL,
  owner_atomic_unit_id UUID,
  owner_head_key TEXT,
  owner_head_version INTEGER,
  owner_virtual_provider_id TEXT,
  owner_virtual_provider_version TEXT,
  owner_subject_object_ref_id UUID,
  owner_primary_scope_object_ref_id UUID,
  owner_source_object_ref_id UUID,
  owner_source_version INTEGER,
  owner_source_hash TEXT,
  semantic_fingerprint TEXT NOT NULL,
  canonical_meaning_hash TEXT NOT NULL,
  -- Shared evidence lineage: the source object the representation chunk hangs off.
  lineage_object_ref_id UUID NOT NULL,
  representation_kind TEXT NOT NULL DEFAULT 'canonical',
  language TEXT NOT NULL,
  artifact_rag_chunk_id UUID,
  exposure_state TEXT NOT NULL DEFAULT 'pending',
  binding_version INTEGER NOT NULL DEFAULT 1,
  owner_generation_hash TEXT NOT NULL,
  representation_contract TEXT NOT NULL,
  renderer TEXT NOT NULL,
  embedding_provider TEXT,
  embedding_model TEXT,
  embedding_runtime TEXT,
  embedding_dimensions INTEGER,
  embedding_index_contract TEXT,
  winning_operation_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT atomic_unit_representation_binding_owner_kind_check
    CHECK (owner_kind = ANY (ARRAY['stored_unit'::text, 'virtual_unit'::text])),
  CONSTRAINT atomic_unit_representation_binding_kind_check
    CHECK (representation_kind = 'canonical'),
  CONSTRAINT atomic_unit_representation_binding_state_check
    CHECK (
      exposure_state = ANY (
        ARRAY['pending'::text, 'active'::text, 'stale'::text, 'blocked'::text, 'hidden'::text]
      )
    ),
  CONSTRAINT atomic_unit_representation_binding_version_check
    CHECK (binding_version > 0),
  CONSTRAINT atomic_unit_representation_binding_owner_key_check
    CHECK (owner_key ~ '^[a-f0-9]{64}$'),
  CONSTRAINT atomic_unit_representation_binding_generation_hash_check
    CHECK (owner_generation_hash ~ '^[a-f0-9]{64}$'),
  -- Exactly one owner shape per binding.
  CONSTRAINT atomic_unit_representation_binding_owner_shape_check
    CHECK (
      (
        owner_kind = 'stored_unit'
        AND owner_atomic_unit_id IS NOT NULL
        AND owner_head_key IS NOT NULL
        AND owner_head_version IS NOT NULL
        AND owner_head_version > 0
        AND owner_virtual_provider_id IS NULL
        AND owner_virtual_provider_version IS NULL
        AND owner_subject_object_ref_id IS NULL
        AND owner_primary_scope_object_ref_id IS NULL
        AND owner_source_object_ref_id IS NULL
        AND owner_source_version IS NULL
        AND owner_source_hash IS NULL
      )
      OR (
        owner_kind = 'virtual_unit'
        AND owner_atomic_unit_id IS NULL
        AND owner_head_key IS NULL
        AND owner_head_version IS NULL
        AND owner_virtual_provider_id IS NOT NULL
        AND owner_virtual_provider_version IS NOT NULL
        AND owner_subject_object_ref_id IS NOT NULL
        AND owner_primary_scope_object_ref_id IS NOT NULL
        AND owner_source_object_ref_id IS NOT NULL
        AND owner_source_version IS NOT NULL
        AND owner_source_version > 0
        AND owner_source_hash IS NOT NULL
      )
    ),
  -- The embedding revision is either absent or complete.
  CONSTRAINT atomic_unit_representation_binding_embedding_shape_check
    CHECK (
      (
        embedding_provider IS NULL
        AND embedding_model IS NULL
        AND embedding_runtime IS NULL
        AND embedding_dimensions IS NULL
        AND embedding_index_contract IS NULL
      )
      OR (
        embedding_provider IS NOT NULL
        AND embedding_model IS NOT NULL
        AND embedding_runtime IS NOT NULL
        AND embedding_dimensions IS NOT NULL
        AND embedding_dimensions > 0
        AND embedding_index_contract IS NOT NULL
      )
    ),
  -- `active` needs an artifact, a complete embedding revision, and a winning operation.
  CONSTRAINT atomic_unit_representation_binding_active_check
    CHECK (
      exposure_state <> 'active'
      OR (
        artifact_rag_chunk_id IS NOT NULL
        AND embedding_provider IS NOT NULL
        AND winning_operation_id IS NOT NULL
      )
    ),
  CONSTRAINT atomic_unit_representation_binding_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT atomic_unit_representation_binding_owner_language_unique
    UNIQUE (tenant_id, workspace_key, owner_key, representation_kind, language),
  -- object_ref and rag_chunk expose single-column primary keys only (measured live); tenant
  -- agreement is fenced by forced RLS on all three tables and re-checked by the store.
  CONSTRAINT atomic_unit_representation_binding_lineage_fkey
    FOREIGN KEY (lineage_object_ref_id)
    REFERENCES public.object_ref(id) ON DELETE CASCADE,
  -- Source erasure cascades through rag_chunk (lifecycle trigger deletes the chunk) and
  -- takes the binding with it, so a governed deletion never leaves an active binding behind.
  CONSTRAINT atomic_unit_representation_binding_artifact_fkey
    FOREIGN KEY (artifact_rag_chunk_id)
    REFERENCES public.rag_chunk(id) ON DELETE CASCADE
);

ALTER TABLE public.atomic_unit_representation_binding OWNER TO sara_migration_admin;

CREATE INDEX idx_atomic_unit_representation_binding_lineage
  ON public.atomic_unit_representation_binding (tenant_id, workspace_key, lineage_object_ref_id);

CREATE INDEX idx_atomic_unit_representation_binding_state
  ON public.atomic_unit_representation_binding (tenant_id, workspace_key, exposure_state, updated_at);

CREATE INDEX idx_atomic_unit_representation_binding_stored_owner
  ON public.atomic_unit_representation_binding (tenant_id, workspace_key, owner_atomic_unit_id)
  WHERE owner_kind = 'stored_unit';

ALTER TABLE public.atomic_unit_representation_binding ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_representation_binding FORCE ROW LEVEL SECURITY;

CREATE POLICY sara_app_tenant_isolation
  ON public.atomic_unit_representation_binding
  TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

-- Inactive storage: the runtime role receives no grant until the AU5 representation cell is
-- activated by its own reviewed migration, mirroring object_wiki_revision_v1.
REVOKE ALL ON TABLE public.atomic_unit_representation_binding
  FROM PUBLIC, anon, authenticated, sara_app;
-- phase: postcondition; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
SET LOCAL ROLE sara_migration_admin;
DO $atomic_unit_representation_ownership_postcondition$
DECLARE
  owner_column_count INTEGER;
  owner_kind_default TEXT;
  owner_kind_not_null BOOLEAN;
  binding_owner TEXT;
  security_enforced BOOLEAN;
  policy_count INTEGER;
  app_grant_count INTEGER;
  constraint_count INTEGER;
  source_row_violations BIGINT;
BEGIN
  SELECT count(*)
  INTO owner_column_count
  FROM pg_catalog.pg_attribute
  WHERE attrelid = 'public.rag_chunk'::regclass
    AND NOT attisdropped
    AND attname IN (
      'owner_kind', 'owner_atomic_unit_id', 'owner_head_key', 'owner_head_version',
      'owner_virtual_provider_id', 'owner_virtual_provider_version',
      'owner_subject_object_ref_id', 'owner_primary_scope_object_ref_id',
      'owner_source_object_ref_id', 'owner_source_version', 'owner_source_hash'
    );
  IF owner_column_count <> 11 THEN
    RAISE EXCEPTION 'rag_chunk owner columns are incomplete: % of 11', owner_column_count;
  END IF;

  SELECT
    pg_catalog.pg_get_expr(attribute_default.adbin, attribute_default.adrelid),
    attribute.attnotnull
  INTO owner_kind_default, owner_kind_not_null
  FROM pg_catalog.pg_attribute AS attribute
  LEFT JOIN pg_catalog.pg_attrdef AS attribute_default
    ON attribute_default.adrelid = attribute.attrelid
   AND attribute_default.adnum = attribute.attnum
  WHERE attribute.attrelid = 'public.rag_chunk'::regclass
    AND attribute.attname = 'owner_kind';
  IF owner_kind_default IS DISTINCT FROM $q$'source'::text$q$ OR NOT owner_kind_not_null THEN
    RAISE EXCEPTION 'rag_chunk.owner_kind must be NOT NULL with the source default, got % / %',
      owner_kind_default, owner_kind_not_null;
  END IF;

  SELECT count(*)
  INTO constraint_count
  FROM pg_catalog.pg_constraint
  WHERE conrelid = 'public.rag_chunk'::regclass
    AND contype = 'c'
    AND conname IN ('rag_chunk_owner_kind_check', 'rag_chunk_owner_shape_check')
    AND convalidated;
  IF constraint_count <> 2 THEN
    RAISE EXCEPTION 'rag_chunk owner constraints are missing or not validated: % of 2',
      constraint_count;
  END IF;

  -- Pre-existing rows are source chunks with no owner. Forced RLS fences this read for a
  -- non-BYPASSRLS owner, so it is a consistency probe rather than a tenant scan.
  SELECT count(*)
  INTO source_row_violations
  FROM public.rag_chunk
  WHERE owner_kind <> 'source' OR owner_atomic_unit_id IS NOT NULL;
  IF source_row_violations <> 0 THEN
    RAISE EXCEPTION 'rag_chunk carries % owned rows before any writer exists',
      source_row_violations;
  END IF;

  SELECT pg_catalog.pg_get_userbyid(relowner), relrowsecurity AND relforcerowsecurity
  INTO binding_owner, security_enforced
  FROM pg_catalog.pg_class
  WHERE oid = 'public.atomic_unit_representation_binding'::regclass;
  IF binding_owner IS DISTINCT FROM 'sara_migration_admin' THEN
    RAISE EXCEPTION 'atomic_unit_representation_binding owner is %', binding_owner;
  END IF;
  IF NOT security_enforced THEN
    RAISE EXCEPTION 'atomic_unit_representation_binding does not force row level security';
  END IF;

  SELECT count(*)
  INTO policy_count
  FROM pg_catalog.pg_policies
  WHERE schemaname = 'public'
    AND tablename = 'atomic_unit_representation_binding'
    AND policyname = 'sara_app_tenant_isolation'
    AND roles = ARRAY['sara_app']::name[]
    AND qual = 'app_can_access_tenant(tenant_id)'
    AND with_check = 'app_can_access_tenant(tenant_id)';
  IF policy_count <> 1 THEN
    RAISE EXCEPTION 'atomic_unit_representation_binding tenant isolation policy is not exact';
  END IF;

  SELECT count(*)
  INTO app_grant_count
  FROM information_schema.role_table_grants
  WHERE table_schema = 'public'
    AND table_name = 'atomic_unit_representation_binding'
    AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'sara_app');
  IF app_grant_count <> 0 THEN
    RAISE EXCEPTION
      'atomic_unit_representation_binding is granted to a runtime role before activation';
  END IF;

  SELECT count(*)
  INTO constraint_count
  FROM pg_catalog.pg_constraint
  WHERE conrelid = 'public.atomic_unit_representation_binding'::regclass
    AND conname IN (
      'atomic_unit_representation_binding_owner_kind_check',
      'atomic_unit_representation_binding_kind_check',
      'atomic_unit_representation_binding_state_check',
      'atomic_unit_representation_binding_version_check',
      'atomic_unit_representation_binding_owner_key_check',
      'atomic_unit_representation_binding_generation_hash_check',
      'atomic_unit_representation_binding_owner_shape_check',
      'atomic_unit_representation_binding_embedding_shape_check',
      'atomic_unit_representation_binding_active_check',
      'atomic_unit_representation_binding_owner_language_unique',
      'atomic_unit_representation_binding_lineage_fkey',
      'atomic_unit_representation_binding_artifact_fkey'
    );
  IF constraint_count <> 12 THEN
    RAISE EXCEPTION 'atomic_unit_representation_binding constraints are incomplete: % of 12',
      constraint_count;
  END IF;
END
$atomic_unit_representation_ownership_postcondition$;
-- phase: step-exit; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

-- ============================================================
-- step: 20260912040000_agent_session_step_durability_v1
-- source: database/forward/migrations/20260912040000_agent_session_step_durability_v1.sql @ reviewed digest
-- sha256: 54bf9b8cd4e1a0e8af807d22b1e621b6f00e498a3192e8ccbfce634b814e0622
-- source authority: role:sara_migration_admin
-- owner transition: exact-relations-owner-transition-v1 -> sara_migration_admin
-- ============================================================
-- phase: owner-transition; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
DO $sara_atomic_owner_transition_caller$
DECLARE
  caller_is_superuser BOOLEAN;
BEGIN
  IF session_user <> current_user THEN
    RAISE EXCEPTION 'atomic owner transition requires a direct session without SET ROLE';
  END IF;

  SELECT rolsuper
  INTO caller_is_superuser
  FROM pg_catalog.pg_roles
  WHERE rolname = current_user;

  IF current_user NOT IN ('postgres', 'supabase_admin')
     OR caller_is_superuser IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'atomic owner transition caller is not an exact approved direct superuser';
  END IF;
END
$sara_atomic_owner_transition_caller$;
DO $sara_exact_relations_owner_transition$
DECLARE
  observed_relation_owner TEXT;
  observed_relation_kind "char";
  observed_relation_rls_enabled BOOLEAN;
  observed_relation_rls_forced BOOLEAN;
BEGIN
  SELECT
    owner_role.rolname,
    relation_record.relkind,
    relation_record.relrowsecurity,
    relation_record.relforcerowsecurity
  INTO
    observed_relation_owner,
    observed_relation_kind,
    observed_relation_rls_enabled,
    observed_relation_rls_forced
  FROM pg_catalog.pg_class AS relation_record
  JOIN pg_catalog.pg_namespace AS namespace_record
    ON namespace_record.oid = relation_record.relnamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = relation_record.relowner
  WHERE namespace_record.nspname = 'public'
    AND relation_record.relname = 'agent_session_run';

  IF observed_relation_owner IS NULL
     OR observed_relation_kind IS DISTINCT FROM 'r'
     OR observed_relation_rls_enabled IS DISTINCT FROM TRUE
     OR observed_relation_rls_forced IS DISTINCT FROM TRUE
     OR observed_relation_owner <> ALL (ARRAY['sara_migration_admin']::TEXT[]) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation prestate differs: public.agent_session_run';
  END IF;

  IF observed_relation_owner <> 'sara_migration_admin' THEN
    ALTER TABLE public.agent_session_run OWNER TO sara_migration_admin;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation_record
    JOIN pg_catalog.pg_namespace AS namespace_record
      ON namespace_record.oid = relation_record.relnamespace
    JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = relation_record.relowner
    WHERE namespace_record.nspname = 'public'
      AND relation_record.relname = 'agent_session_run'
      AND relation_record.relkind = 'r'
      AND relation_record.relrowsecurity
      AND relation_record.relforcerowsecurity
      AND owner_role.rolname = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation postcondition differs: public.agent_session_run';
  END IF;

  SELECT
    owner_role.rolname,
    relation_record.relkind,
    relation_record.relrowsecurity,
    relation_record.relforcerowsecurity
  INTO
    observed_relation_owner,
    observed_relation_kind,
    observed_relation_rls_enabled,
    observed_relation_rls_forced
  FROM pg_catalog.pg_class AS relation_record
  JOIN pg_catalog.pg_namespace AS namespace_record
    ON namespace_record.oid = relation_record.relnamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = relation_record.relowner
  WHERE namespace_record.nspname = 'public'
    AND relation_record.relname = 'agent_session_step';

  IF observed_relation_owner IS NULL
     OR observed_relation_kind IS DISTINCT FROM 'r'
     OR observed_relation_rls_enabled IS DISTINCT FROM TRUE
     OR observed_relation_rls_forced IS DISTINCT FROM TRUE
     OR observed_relation_owner <> ALL (ARRAY['postgres', 'sara_migration_admin']::TEXT[]) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation prestate differs: public.agent_session_step';
  END IF;

  IF observed_relation_owner <> 'sara_migration_admin' THEN
    ALTER TABLE public.agent_session_step OWNER TO sara_migration_admin;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation_record
    JOIN pg_catalog.pg_namespace AS namespace_record
      ON namespace_record.oid = relation_record.relnamespace
    JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = relation_record.relowner
    WHERE namespace_record.nspname = 'public'
      AND relation_record.relname = 'agent_session_step'
      AND relation_record.relkind = 'r'
      AND relation_record.relrowsecurity
      AND relation_record.relforcerowsecurity
      AND owner_role.rolname = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation postcondition differs: public.agent_session_step';
  END IF;
END
$sara_exact_relations_owner_transition$;

-- phase: source; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
SET LOCAL ROLE sara_migration_admin;
-- Detached Evidence Research W1.1 foundation — unit E: durable step contract for
-- agent_session_step (spec C1, agent0826 WS2) plus the run lease columns agent_session_run needs
-- to fence recovery/subprocess mutations against it.
--
-- Additive only: every new column is nullable or carries a default, so the existing writer in
-- apps/core/src/ai-employees/canonical/runtime/loop.ts keeps working unchanged until the
-- write-ahead wiring lands. Two backfill UPDATEs correct historical agent_session_step rows to
-- the values the contract would have produced had it existed when they were written; every other
-- statement here is schema-only.
--
-- Source: derived from the Kysely `AgentSessionStepTable` / `AgentSessionRunTable` interfaces in
-- apps/core/src/config/database.ts (the "Durable step contract (spec C1, agent0826 WS2), added by
-- the agent_session_step_durability migration" comment on AgentSessionStepTable, and the lease
-- fields on AgentSessionRunTable) and from the real call sites that already read/write these
-- columns: apps/core/src/coreengine/subprocessPersistencePorts.ts (run.lease_owner,
-- run.lease_generation, run.lease_expires_at; agent_session_step.core_engine_idempotency_key) and
-- apps/core/src/ai-employees/canonical/runtime/schemaReadiness.ts
-- (AGENT_RUNTIME_DURABILITY_REQUIRED_COLUMNS), which is the code's own authoritative column/type
-- census for both tables. Column-for-column identical to the existing engineering draft at
-- supabase/migrations/DRAFT_agent_session_step_durability.sql (never applied in any environment —
-- see that file's own header), which independently arrived at the same shape; this migration
-- assigns it the real timestamped name and re-derives every column against the Kysely contract
-- rather than trusting the draft on its own.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.agent_session_step
  -- Number of actual re-executions of this logical step, starting at 1. Incremented ONLY when the
  -- tool is really run again; a recovery pass that reconciles a step and then skips it must NOT
  -- increment attempt, otherwise bounded-retry budgets are consumed by crashes that never
  -- re-executed anything.
  ADD COLUMN IF NOT EXISTS attempt INTEGER NOT NULL DEFAULT 1,

  -- Hash of normalized_input_json. Stable across attempts of the same logical step, so recovery
  -- can assert a retry is re-running the same call rather than a different one that happens to
  -- reuse the tool_call_id. NULL for pre-contract rows (see the backfill note below).
  ADD COLUMN IF NOT EXISTS input_hash TEXT NULL,

  -- Lifecycle of the step itself, distinct from result_status (which describes the tool's answer):
  --   running   — written ahead of execution; the outcome is not yet known
  --   completed — execution finished and the outcome was durably recorded
  --   failed    — execution finished with an error that was durably recorded
  --   unknown   — the process died between write-ahead and outcome, or the state cannot be trusted
  -- Intentionally NOT constrained by a CHECK (status IN (...)): such a constraint on a text column
  -- is not deparse-stable in this repository's v2 chain calibration (docs/progress/
  -- v2-calibration-constraint-roundtrip-root-cause-2026-08-12.md). The value set is enforced in
  -- the application layer (StepRecoveryService), consistent with the existing result_status column
  -- on this table, which is also unconstrained. Default 'unknown', not 'completed': a writer that
  -- has not yet been taught the contract produces the conservative value.
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'unknown',

  -- Tool-defined resumable progress. Opaque to the runtime; NULL for tools with no resumable
  -- interior.
  ADD COLUMN IF NOT EXISTS checkpoint_json JSONB NULL,

  -- Execution window. started_at is set at write-ahead time, completed_at when the outcome lands.
  -- A row with started_at set and completed_at NULL is the on-disk signature of a crash.
  ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ NULL,

  -- Exact durable correlation for the two canonical CoreEngine-routed tools, matched to
  -- action_log.idempotency_key (see subprocessPersistencePorts.ts's write-ahead correlation
  -- update). Recovery must never infer identity from tenant + intent + an approximate time window.
  ADD COLUMN IF NOT EXISTS core_engine_idempotency_key TEXT NULL;

-- Run authority is leased. Every takeover increments lease_generation, and every step/terminal
-- mutation must match both the opaque owner and that generation so a late worker cannot commit.
-- bigint, not integer: node-postgres returns bigint columns as strings by default, and every call
-- site that reads this column (subprocessPersistencePorts.ts, subprocessAuthority.ts) already
-- documents and handles that convention with Number(...).
ALTER TABLE public.agent_session_run
  ADD COLUMN IF NOT EXISTS lease_owner TEXT NULL,
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS lease_generation BIGINT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_agent_session_run_recovery_lease
  ON public.agent_session_run (finished_at, lease_expires_at)
  WHERE finished_at IS NULL;

-- Backfill of pre-contract rows.
--
-- Rule (spec C1): existing rows get status='completed' where result_json IS NOT NULL, else
-- 'unknown'.
--
-- MEASURED CAVEAT (carried over from the draft, re-checked against this repository's own
-- migration history): result_json is declared `jsonb NOT NULL DEFAULT '{}'::jsonb` in
-- supabase/migrations/20260404120000_create_agent_runtime_runs_steps.sql and no later migration
-- relaxes it, so `result_json IS NOT NULL` is TRUE for every existing row and this statement marks
-- the entire pre-contract history 'completed'; the 'unknown' branch is unreachable today. That is
-- safe for this table as it stands: every pre-contract row was written post-hoc, after its tool
-- call had already returned, so 'completed' is in fact correct for all of them, and the rule
-- reaches the right answer even though it does so vacuously. Implemented literally, as specified.
UPDATE public.agent_session_step
SET status = CASE WHEN result_json IS NOT NULL THEN 'completed' ELSE 'unknown' END
WHERE status = 'unknown';

-- Alternative, non-vacuous reading — NOT applied here, kept only as a documented alternative for
-- whoever integrates this migration to choose between. Distinguishes rows that carry an actual
-- tool result from rows whose result was never recorded:
--   UPDATE agent_session_step
--   SET status = CASE
--     WHEN result_json IS NOT NULL AND result_json <> '{}'::jsonb THEN 'completed'
--     ELSE 'unknown'
--   END
--   WHERE status = 'unknown';

-- Execution window for backfilled rows. created_at is the moment the post-hoc row was appended,
-- i.e. the completion instant; latency_ms is the measured duration of the call, so the start
-- instant is recoverable exactly rather than guessed.
UPDATE public.agent_session_step
SET
  completed_at = created_at,
  started_at = created_at - make_interval(secs => latency_ms / 1000.0)
WHERE completed_at IS NULL;

-- input_hash is deliberately left NULL for pre-contract rows: the hash is defined over the
-- application's canonical normalization of normalized_input_json, which PostgreSQL's jsonb text
-- rendering does not reproduce byte-for-byte. Recovery treats a NULL input_hash as "identity
-- unverifiable" and falls back to (run_id, tool_call_id), which is already uniquely indexed.

-- Recovery scan path: find the unfinished steps of a run without scanning the run's whole history.
CREATE INDEX IF NOT EXISTS idx_agent_session_step_run_status
  ON public.agent_session_step (run_id, status)
  WHERE status IN ('running', 'unknown');

COMMENT ON COLUMN public.agent_session_step.attempt IS
  'Actual re-execution count for this logical step, starting at 1. Not incremented by a reconcile-then-skip recovery.';
COMMENT ON COLUMN public.agent_session_step.input_hash IS
  'Hash of the canonically normalized tool input. Stable across attempts; NULL for pre-contract rows.';
COMMENT ON COLUMN public.agent_session_step.status IS
  'Step lifecycle: running | completed | failed | unknown. Distinct from result_status, which describes the tool outcome.';
COMMENT ON COLUMN public.agent_session_step.checkpoint_json IS
  'Tool-defined resumable progress. Opaque to the runtime.';
COMMENT ON COLUMN public.agent_session_step.started_at IS
  'Set when the step row is written ahead of execution.';
COMMENT ON COLUMN public.agent_session_step.completed_at IS
  'Set when the outcome is durably recorded. NULL with started_at set is the crash signature.';
COMMENT ON COLUMN public.agent_session_step.core_engine_idempotency_key IS
  'Exact CoreEngine action_log idempotency correlation, computed by the canonical executor helper.';
COMMENT ON COLUMN public.agent_session_run.lease_owner IS
  'Opaque owner of the active run lease. Mutations also fence on lease_generation.';
COMMENT ON COLUMN public.agent_session_run.lease_expires_at IS
  'Run lease deadline; recovery may claim only unfinished runs whose lease is expired.';
COMMENT ON COLUMN public.agent_session_run.lease_generation IS
  'Monotonic fencing token incremented on every recovery claim.';
-- phase: postcondition; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
SET LOCAL ROLE sara_migration_admin;
DO $agent_session_step_durability_postcondition$
DECLARE
  missing_count INTEGER;
BEGIN
  IF EXISTS (
    SELECT 1
    FROM (VALUES
      ('agent_session_step', 'attempt', 'integer', 'NO'),
      ('agent_session_step', 'input_hash', 'text', 'YES'),
      ('agent_session_step', 'status', 'text', 'NO'),
      ('agent_session_step', 'checkpoint_json', 'jsonb', 'YES'),
      ('agent_session_step', 'started_at', 'timestamp with time zone', 'YES'),
      ('agent_session_step', 'completed_at', 'timestamp with time zone', 'YES'),
      ('agent_session_step', 'core_engine_idempotency_key', 'text', 'YES'),
      ('agent_session_run', 'lease_owner', 'text', 'YES'),
      ('agent_session_run', 'lease_expires_at', 'timestamp with time zone', 'YES'),
      ('agent_session_run', 'lease_generation', 'bigint', 'NO')
    ) AS expected(table_name, column_name, data_type, is_nullable)
    WHERE NOT EXISTS (
      SELECT 1
      FROM information_schema.columns c
      WHERE c.table_schema = 'public'
        AND c.table_name = expected.table_name
        AND c.column_name = expected.column_name
        AND c.data_type = expected.data_type
        AND c.is_nullable = expected.is_nullable
    )
  ) THEN
    RAISE EXCEPTION 'agent_session_step/agent_session_run durability columns differ';
  END IF;

  SELECT count(*)
  INTO missing_count
  FROM pg_catalog.pg_class AS relation
  JOIN pg_catalog.pg_namespace AS relation_namespace
    ON relation_namespace.oid = relation.relnamespace
  JOIN pg_catalog.pg_roles AS owner ON owner.oid = relation.relowner
  WHERE relation_namespace.nspname = 'public'
    AND relation.relname IN ('agent_session_run', 'agent_session_step')
    AND relation.relkind = 'r'
    AND relation.relrowsecurity
    AND relation.relforcerowsecurity
    AND owner.rolname = 'sara_migration_admin';
  IF missing_count <> 2 THEN
    RAISE EXCEPTION 'agent_session_run/agent_session_step ownership or forced RLS differs';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'agent_session_run'
      AND indexname = 'idx_agent_session_run_recovery_lease'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'agent_session_step'
      AND indexname = 'idx_agent_session_step_run_status'
  ) THEN
    RAISE EXCEPTION 'agent_session_run/agent_session_step recovery indexes are missing';
  END IF;

  IF EXISTS (
    SELECT 1 FROM agent_session_step WHERE status = 'unknown' AND completed_at IS NULL
  ) THEN
    RAISE EXCEPTION 'agent_session_step backfill left an unresolved row';
  END IF;
END
$agent_session_step_durability_postcondition$;
-- phase: step-exit; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

-- ============================================================
-- step: finalize-agent-session-step-backfill-v1
-- source: database/cutover/schema-v1/sources (repeat the reviewed backfill above forced RLS)
-- sha256: fd97d423b30301008b5486f77971d826ac7756b582bffb7c3a7f0218bbd39089
-- source authority: direct:supabase_admin
-- owner transition: none
-- ============================================================
-- phase: source; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15min';
-- The reviewed durability source runs as the NOBYPASSRLS migration owner,
-- while agent_session_step has FORCE ROW LEVEL SECURITY and no owner policy.
-- Its historical-row UPDATE statements therefore cannot see the rows. Schema
-- V1 repeats only that reviewed backfill under the direct cutover authority.
--
-- The precondition accepts either the untouched default state or the exact
-- reviewed final state. Any live/partial lifecycle shape fails closed. Under
-- the required writer pause and preserved-projection proof, the operation is
-- idempotent and limited to the intended pre-contract rows.

DO $schema_v1_agent_step_backfill_precondition$
BEGIN
  IF session_user <> current_user
    OR current_user <> 'supabase_admin'
    OR NOT (SELECT role_record.rolsuper
            FROM pg_catalog.pg_roles AS role_record
            WHERE role_record.rolname = current_user)
  THEN
    RAISE EXCEPTION
      'schema-v1 agent_session_step finalization requires direct supabase_admin';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation_record
    JOIN pg_catalog.pg_namespace AS relation_namespace
      ON relation_namespace.oid = relation_record.relnamespace
    JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = relation_record.relowner
    WHERE relation_namespace.nspname = 'public'
      AND relation_record.relname = 'agent_session_step'
      AND relation_record.relkind = 'r'
      AND relation_record.relrowsecurity
      AND relation_record.relforcerowsecurity
      AND owner_role.rolname = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION
      'schema-v1 agent_session_step finalization requires the reviewed owner and forced RLS';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM (VALUES
      ('status', 'text', 'NO'),
      ('started_at', 'timestamp with time zone', 'YES'),
      ('completed_at', 'timestamp with time zone', 'YES'),
      ('result_json', 'jsonb', 'NO'),
      ('latency_ms', 'integer', 'NO'),
      ('created_at', 'timestamp with time zone', 'NO')
    ) AS expected(column_name, data_type, is_nullable)
    WHERE NOT EXISTS (
      SELECT 1
      FROM information_schema.columns AS column_record
      WHERE column_record.table_schema = 'public'
        AND column_record.table_name = 'agent_session_step'
        AND column_record.column_name = expected.column_name
        AND column_record.data_type = expected.data_type
        AND column_record.is_nullable = expected.is_nullable
    )
  ) THEN
    RAISE EXCEPTION
      'schema-v1 agent_session_step finalization column prerequisites differ';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.agent_session_step
    WHERE CASE
      WHEN status = 'unknown'
        AND started_at IS NULL
        AND completed_at IS NULL
        THEN FALSE
      WHEN status = 'completed'
        AND completed_at IS NOT DISTINCT FROM created_at
        AND started_at IS NOT DISTINCT FROM
          created_at - pg_catalog.make_interval(secs => latency_ms / 1000.0)
        THEN FALSE
      ELSE TRUE
    END
  ) THEN
    RAISE EXCEPTION
      'schema-v1 agent_session_step finalization found a live or partial lifecycle state';
  END IF;
END
$schema_v1_agent_step_backfill_precondition$;

UPDATE public.agent_session_step
SET status = CASE WHEN result_json IS NOT NULL THEN 'completed' ELSE 'unknown' END
WHERE status = 'unknown'
  AND started_at IS NULL
  AND completed_at IS NULL;

UPDATE public.agent_session_step
SET
  completed_at = created_at,
  started_at = created_at - pg_catalog.make_interval(secs => latency_ms / 1000.0)
WHERE status = 'completed'
  AND started_at IS NULL
  AND completed_at IS NULL;

DO $schema_v1_agent_step_backfill_postcondition$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.agent_session_step
    WHERE status <> 'completed'
      OR completed_at IS DISTINCT FROM created_at
      OR started_at IS DISTINCT FROM
        created_at - pg_catalog.make_interval(secs => latency_ms / 1000.0)
  ) THEN
    RAISE EXCEPTION
      'schema-v1 agent_session_step finalization did not reach the reviewed backfill state';
  END IF;
END
$schema_v1_agent_step_backfill_postcondition$;
-- phase: step-exit; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

-- ============================================================
-- step: 20260912050000_agent_session_wait_v1
-- source: database/forward/migrations/20260912050000_agent_session_wait_v1.sql @ reviewed digest
-- sha256: 2d43ce78548a2ff59e555466bd2e475e49af00435875cf6278ec5c2b67a9eac1
-- source authority: role:sara_migration_admin
-- owner transition: exact-relations-owner-transition-v1 -> sara_migration_admin
-- ============================================================
-- phase: owner-transition; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
DO $sara_atomic_owner_transition_caller$
DECLARE
  caller_is_superuser BOOLEAN;
BEGIN
  IF session_user <> current_user THEN
    RAISE EXCEPTION 'atomic owner transition requires a direct session without SET ROLE';
  END IF;

  SELECT rolsuper
  INTO caller_is_superuser
  FROM pg_catalog.pg_roles
  WHERE rolname = current_user;

  IF current_user NOT IN ('postgres', 'supabase_admin')
     OR caller_is_superuser IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'atomic owner transition caller is not an exact approved direct superuser';
  END IF;
END
$sara_atomic_owner_transition_caller$;
DO $sara_exact_relations_owner_transition$
DECLARE
  observed_relation_owner TEXT;
  observed_relation_kind "char";
  observed_relation_rls_enabled BOOLEAN;
  observed_relation_rls_forced BOOLEAN;
BEGIN
  SELECT
    owner_role.rolname,
    relation_record.relkind,
    relation_record.relrowsecurity,
    relation_record.relforcerowsecurity
  INTO
    observed_relation_owner,
    observed_relation_kind,
    observed_relation_rls_enabled,
    observed_relation_rls_forced
  FROM pg_catalog.pg_class AS relation_record
  JOIN pg_catalog.pg_namespace AS namespace_record
    ON namespace_record.oid = relation_record.relnamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = relation_record.relowner
  WHERE namespace_record.nspname = 'public'
    AND relation_record.relname = 'agent_session';

  IF observed_relation_owner IS NULL
     OR observed_relation_kind IS DISTINCT FROM 'r'
     OR observed_relation_rls_enabled IS DISTINCT FROM TRUE
     OR observed_relation_rls_forced IS DISTINCT FROM TRUE
     OR observed_relation_owner <> ALL (ARRAY['postgres', 'sara_migration_admin']::TEXT[]) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation prestate differs: public.agent_session';
  END IF;

  IF observed_relation_owner <> 'sara_migration_admin' THEN
    ALTER TABLE public.agent_session OWNER TO sara_migration_admin;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation_record
    JOIN pg_catalog.pg_namespace AS namespace_record
      ON namespace_record.oid = relation_record.relnamespace
    JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = relation_record.relowner
    WHERE namespace_record.nspname = 'public'
      AND relation_record.relname = 'agent_session'
      AND relation_record.relkind = 'r'
      AND relation_record.relrowsecurity
      AND relation_record.relforcerowsecurity
      AND owner_role.rolname = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation postcondition differs: public.agent_session';
  END IF;
END
$sara_exact_relations_owner_transition$;

-- phase: source; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
SET LOCAL ROLE sara_migration_admin;
-- Detached Evidence Research W1.1 foundation — unit B: generic agent wait/park record (P07).
--
-- WHAT THIS TABLE IS
-- One durable park/resume record per outstanding wait of an agent session. A parked session holds
-- no compute: the loop writes a wait row, yields, and the row is the only thing that remembers how
-- to come back. Heartbeat owns `timer` firing and deadline expiry; resume re-enters through the
-- existing `ai_employee.runtime_reentry` lane.
--
-- WHAT THIS TABLE IS NOT
-- It is not a question store. `agent_session_ask` remains the authoritative store for
-- human-question content (question text, surface, resume payload). For `kind = 'human_question'`
-- the wait row references the ask via `payload_json.ask_id` and duplicates none of its content. No
-- content migration and no change to `agent_session_ask` is part of this work.
--
-- Source: derived from the Kysely `AgentSessionWaitTable` interface in
-- apps/core/src/config/database.ts and the real call sites that already read/write this relation —
-- apps/core/src/ai-employees/canonical/runtime/WaitRequestService.ts (openWait/resolveWait/etc.,
-- including the explicit "That relation exists only in supabase/migrations/DRAFT_*.sql; it is
-- applied in no environment" fence comment), CommandInbox.ts, resultDelivery.ts, and
-- apps/core/src/ai-employees/canonical/runtime/schemaReadiness.ts
-- (AGENT_RUNTIME_DURABILITY_REQUIRED_COLUMNS.agent_session_wait), which is the code's own
-- authoritative column/type census. Column-for-column identical to the existing engineering draft
-- at supabase/migrations/DRAFT_agent_session_wait.sql (never applied in any environment — see that
-- file's own header); this migration assigns it the real timestamped name and re-derives every
-- column against the Kysely contract rather than trusting the draft on its own.
--
-- REPOSITORY TRAP AVOIDED HERE
-- No CHECK (col IN (...)) constraint on any text column. That predicate is not deparse-stable and
-- has blocked v2 chain calibration before (docs/progress/
-- v2-calibration-constraint-roundtrip-root-cause-2026-08-12.md). `kind`, `status` and `escalation`
-- are therefore plain unconstrained TEXT, matching how agent_session_step.result_status and
-- agent_session.status stay unconstrained. The allowed value sets live in the TypeScript unions in
-- apps/core/src/ai-employees/canonical/runtime/WaitRequestService.ts and are enforced there.
--
-- This migration deliberately does not GRANT the runtime role anything beyond what the required
-- policies below name; see AGENT_RUNTIME_DURABILITY_REQUIRED_POLICIES in schemaReadiness.ts, which
-- names exactly `agent_session_wait.sara_app_tenant_isolation`.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS public.agent_session_wait (
  request_id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  session_id UUID NOT NULL REFERENCES public.agent_session(id) ON DELETE CASCADE,

  -- Origin of the wait. run_id/step_id/call_id are nullable because a wait can outlive the run
  -- that opened it, and because heartbeat-originated waits (timer sweeps) have no tool call.
  run_id UUID NULL REFERENCES public.agent_session_run(id) ON DELETE SET NULL,
  step_id UUID NULL REFERENCES public.agent_session_step(id) ON DELETE SET NULL,
  call_id TEXT NULL,

  -- human_question | human_approval | oauth_authorization | timer
  -- | dependency | subprocess | message_reply | external_event | rate_limit
  kind TEXT NOT NULL,

  -- Kind-specific reference payload, never content:
  --   human_question      { ask_id }                       -> agent_session_ask
  --   human_approval      { approval_id }                  -> action_approval
  --   oauth_authorization { provider, integration_account_id }
  --   timer               { reason }                       -- the due time lives in wake_at
  --   dependency          { dependency_task_id, dependency_subtask_id, reason }
  --   subprocess          { subprocess_id, dispatch_id }
  --   message_reply       { conversation_id, message_id }
  --   external_event      { event_type, dedupe_key }
  --   rate_limit          { provider, limit_key }          -- retry time lives in wake_at
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,

  -- DELIBERATE SPEC REFINEMENT (spec C2 put the wake time inside payload_json). The heartbeat
  -- timer sweep is a hot, every-tick query over open waits. A jsonb-only wake time forces either a
  -- full scan of open waits or an expression index over a jsonb cast repeated at every call site.
  -- A first-class timestamptz column keeps the sweep a plain b-tree range scan on a partial index,
  -- stays NULL-able so non-scheduled kinds cost nothing, and lets `rate_limit` reuse the same sweep
  -- for its retry-after time. payload_json stays the place for everything not swept on.
  wake_at TIMESTAMPTZ NULL,

  -- Hard stop for the wait, independent of wake_at. Heartbeat marks the row `expired` past this.
  -- NULL means the wait never expires on its own (dependency waits typically).
  deadline_at TIMESTAMPTZ NULL,

  -- none | notify | escalate — per-kind default assigned by WaitRequestService.openWait().
  -- Approvals escalate; timers do not.
  escalation TEXT NOT NULL DEFAULT 'none',

  -- SHA-256 verifier for the opaque, single-use resume capability. The plaintext capability is
  -- returned once by Core when the wait opens and is never persisted, so a table read cannot mint
  -- a valid resume. Single use is enforced by the `status = 'open'` predicate on the resolve
  -- UPDATE; retaining the verifier lets a duplicate resume be answered `already_resolved`.
  resume_token_hash TEXT NOT NULL,

  -- OCC fence against stale resumes: the value of agent_session.session_version at park time.
  -- agent_session.session_version is bumped whenever the session is re-locked for a new run, so a
  -- mismatch at resume time means the session moved on and this continuation is stale.
  expected_session_version INTEGER NOT NULL,

  -- open | resolved | expired | cancelled
  status TEXT NOT NULL DEFAULT 'open',

  -- Terminal detail: resolution input for `resolved`, reason for `cancelled`/`expired`.
  resolution_json JSONB NULL,

  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ NULL
);

ALTER TABLE public.agent_session_wait OWNER TO sara_migration_admin;

-- Open waits for a session — the loop's "what am I parked on" read, and cancelWaits' target set.
CREATE INDEX IF NOT EXISTS idx_agent_session_wait_open_session
  ON public.agent_session_wait (session_id, created_at DESC)
  WHERE status = 'open';

-- Due-wake sweep (timer firing, rate_limit retry). Partial on status, leading on kind so the
-- heartbeat can sweep one kind at a time, ordered by wake_at within it.
CREATE INDEX IF NOT EXISTS idx_agent_session_wait_due_wake
  ON public.agent_session_wait (kind, wake_at)
  WHERE status = 'open' AND wake_at IS NOT NULL;

-- Deadline expiry sweep — kind-agnostic, every open wait with a deadline participates.
CREATE INDEX IF NOT EXISTS idx_agent_session_wait_due_deadline
  ON public.agent_session_wait (deadline_at)
  WHERE status = 'open' AND deadline_at IS NOT NULL;

-- Resume-token verifier lookup. Unique globally: two rows must never accept the same capability
-- even across tenants. Named to match AGENT_RUNTIME_DURABILITY_REQUIRED_UNIQUE_INDEXES in
-- schemaReadiness.ts.
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_session_wait_resume_token_hash
  ON public.agent_session_wait (resume_token_hash);

-- Tenant-scoped operational listing (admin/observability), and the origin lookup from a tool call.
-- Deliberately NOT unique on (run_id, call_id): a retried tool call that re-parks after its first
-- wait was cancelled must be able to open a second row. Dedupe, if wanted, is a wiring-time loop
-- decision, not a schema constraint.
CREATE INDEX IF NOT EXISTS idx_agent_session_wait_tenant_status
  ON public.agent_session_wait (tenant_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_session_wait_origin_call
  ON public.agent_session_wait (run_id, call_id)
  WHERE call_id IS NOT NULL;

-- New tenant-bearing table, so promotion brings the complete runtime security boundary with it.
-- FORCE applies the policy even to the non-BYPASSRLS migration owner.
ALTER TABLE public.agent_session_wait ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_session_wait FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.agent_session_wait;
CREATE POLICY sara_app_tenant_isolation
  ON public.agent_session_wait
  FOR ALL
  TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

-- Direct browser/database roles must never be able to read the token verifier or wait payload.
-- Core's constrained sara_app role is the only runtime principal with table privileges; RLS still
-- limits it to the active tenant/worker scope.
REVOKE ALL PRIVILEGES ON TABLE public.agent_session_wait
  FROM PUBLIC, anon, authenticated, sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.agent_session_wait TO sara_app;
-- phase: postcondition; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
SET LOCAL ROLE sara_migration_admin;
DO $agent_session_wait_postcondition$
DECLARE
  policy_count INTEGER;
  index_count INTEGER;
BEGIN
  IF to_regclass('public.agent_session_wait') IS NULL THEN
    RAISE EXCEPTION 'agent_session_wait relation is missing';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM (VALUES
      ('request_id', 'uuid', 'NO'),
      ('tenant_id', 'uuid', 'NO'),
      ('session_id', 'uuid', 'NO'),
      ('run_id', 'uuid', 'YES'),
      ('step_id', 'uuid', 'YES'),
      ('call_id', 'text', 'YES'),
      ('kind', 'text', 'NO'),
      ('payload_json', 'jsonb', 'NO'),
      ('wake_at', 'timestamp with time zone', 'YES'),
      ('deadline_at', 'timestamp with time zone', 'YES'),
      ('escalation', 'text', 'NO'),
      ('resume_token_hash', 'text', 'NO'),
      ('expected_session_version', 'integer', 'NO'),
      ('status', 'text', 'NO'),
      ('resolution_json', 'jsonb', 'YES'),
      ('created_at', 'timestamp with time zone', 'NO'),
      ('updated_at', 'timestamp with time zone', 'NO'),
      ('resolved_at', 'timestamp with time zone', 'YES')
    ) AS expected(column_name, data_type, is_nullable)
    WHERE NOT EXISTS (
      SELECT 1
      FROM information_schema.columns c
      WHERE c.table_schema = 'public'
        AND c.table_name = 'agent_session_wait'
        AND c.column_name = expected.column_name
        AND c.data_type = expected.data_type
        AND c.is_nullable = expected.is_nullable
    )
  ) OR (
    SELECT count(*)
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'agent_session_wait'
  ) <> 18 THEN
    RAISE EXCEPTION 'agent_session_wait columns differ';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS relation_namespace
      ON relation_namespace.oid = relation.relnamespace
    JOIN pg_catalog.pg_roles AS owner ON owner.oid = relation.relowner
    WHERE relation_namespace.nspname = 'public'
      AND relation.relname = 'agent_session_wait'
      AND relation.relrowsecurity
      AND relation.relforcerowsecurity
      AND owner.rolname = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'agent_session_wait ownership or forced RLS differs';
  END IF;

  SELECT count(*)
  INTO policy_count
  FROM pg_catalog.pg_policy p
  JOIN pg_catalog.pg_roles r ON r.oid = ANY (p.polroles)
  WHERE p.polrelid = 'public.agent_session_wait'::regclass
    AND p.polname = 'sara_app_tenant_isolation'
    AND p.polcmd = '*'
    AND r.rolname = 'sara_app'
    AND pg_catalog.pg_get_expr(p.polqual, p.polrelid, TRUE) = 'app_can_access_tenant(tenant_id)'
    AND pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid, TRUE)
      = 'app_can_access_tenant(tenant_id)';
  IF policy_count <> 1 THEN
    RAISE EXCEPTION 'agent_session_wait tenant isolation policy differs';
  END IF;

  SELECT count(*)
  INTO index_count
  FROM pg_catalog.pg_indexes
  WHERE schemaname = 'public'
    AND tablename = 'agent_session_wait'
    AND indexname IN (
      'idx_agent_session_wait_open_session',
      'idx_agent_session_wait_due_wake',
      'idx_agent_session_wait_due_deadline',
      'idx_agent_session_wait_resume_token_hash',
      'idx_agent_session_wait_tenant_status',
      'idx_agent_session_wait_origin_call'
    );
  IF index_count <> 6 THEN
    RAISE EXCEPTION 'agent_session_wait indexes are incomplete';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid
    WHERE n.nspname = 'public'
      AND c.relname = 'idx_agent_session_wait_resume_token_hash'
      AND i.indisunique
  ) THEN
    RAISE EXCEPTION 'agent_session_wait resume token index is not unique';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(
      COALESCE(c.relacl, acldefault('r', c.relowner))
    ) privilege
    LEFT JOIN pg_catalog.pg_roles grantee ON grantee.oid = privilege.grantee
    WHERE n.nspname = 'public'
      AND c.relname = 'agent_session_wait'
      AND (privilege.grantee = 0 OR grantee.rolname IN ('anon', 'authenticated'))
  ) THEN
    RAISE EXCEPTION 'agent_session_wait grants reach PUBLIC/anon/authenticated';
  END IF;
END
$agent_session_wait_postcondition$;
-- phase: step-exit; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

-- ============================================================
-- step: 20260912060000_agent_subprocess_dispatch_v1
-- source: database/forward/migrations/20260912060000_agent_subprocess_dispatch_v1.sql @ reviewed digest
-- sha256: 51cf48fc55e8abf9d75a22fb2eb3bfceef06e505fdd82e24a31e798b22aee9c7
-- source authority: role:sara_migration_admin
-- owner transition: exact-relations-owner-transition-v1 -> sara_migration_admin
-- ============================================================
-- phase: owner-transition; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
DO $sara_atomic_owner_transition_caller$
DECLARE
  caller_is_superuser BOOLEAN;
BEGIN
  IF session_user <> current_user THEN
    RAISE EXCEPTION 'atomic owner transition requires a direct session without SET ROLE';
  END IF;

  SELECT rolsuper
  INTO caller_is_superuser
  FROM pg_catalog.pg_roles
  WHERE rolname = current_user;

  IF current_user NOT IN ('postgres', 'supabase_admin')
     OR caller_is_superuser IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'atomic owner transition caller is not an exact approved direct superuser';
  END IF;
END
$sara_atomic_owner_transition_caller$;
DO $sara_exact_relations_owner_transition$
DECLARE
  observed_relation_owner TEXT;
  observed_relation_kind "char";
  observed_relation_rls_enabled BOOLEAN;
  observed_relation_rls_forced BOOLEAN;
BEGIN
  SELECT
    owner_role.rolname,
    relation_record.relkind,
    relation_record.relrowsecurity,
    relation_record.relforcerowsecurity
  INTO
    observed_relation_owner,
    observed_relation_kind,
    observed_relation_rls_enabled,
    observed_relation_rls_forced
  FROM pg_catalog.pg_class AS relation_record
  JOIN pg_catalog.pg_namespace AS namespace_record
    ON namespace_record.oid = relation_record.relnamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = relation_record.relowner
  WHERE namespace_record.nspname = 'public'
    AND relation_record.relname = 'agent';

  IF observed_relation_owner IS NULL
     OR observed_relation_kind IS DISTINCT FROM 'r'
     OR observed_relation_rls_enabled IS DISTINCT FROM TRUE
     OR observed_relation_rls_forced IS DISTINCT FROM TRUE
     OR observed_relation_owner <> ALL (ARRAY['postgres', 'sara_migration_admin']::TEXT[]) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation prestate differs: public.agent';
  END IF;

  IF observed_relation_owner <> 'sara_migration_admin' THEN
    ALTER TABLE public.agent OWNER TO sara_migration_admin;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation_record
    JOIN pg_catalog.pg_namespace AS namespace_record
      ON namespace_record.oid = relation_record.relnamespace
    JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = relation_record.relowner
    WHERE namespace_record.nspname = 'public'
      AND relation_record.relname = 'agent'
      AND relation_record.relkind = 'r'
      AND relation_record.relrowsecurity
      AND relation_record.relforcerowsecurity
      AND owner_role.rolname = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'reviewed atomic owner-transition relation postcondition differs: public.agent';
  END IF;
END
$sara_exact_relations_owner_transition$;

-- phase: source; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
SET LOCAL ROLE sara_migration_admin;
-- Detached Evidence Research W1.1 foundation — unit C: P10 same-employee subprocess dispatch.
--
-- This migration creates inactive, additive-only storage. Productive dispatch creation stays
-- disabled until the canonical child-session factory plus P11 result delivery and P12
-- cancellation/recovery are verified — see AgentSubprocessDispatchTable's own comment in
-- apps/core/src/config/database.ts ("Schema staging remains deferred; productive creation stays
-- disabled until P11/P12 and the canonical child-session seam land"). No route, capability, or
-- runtime writer is activated by this migration.
--
-- Source: derived from the Kysely `AgentSubprocessDispatchTable` interface in
-- apps/core/src/config/database.ts and the real call sites that already read/write this relation —
-- apps/core/src/coreengine/subprocessPersistencePorts.ts (findParentSpawnSnapshotInTransaction,
-- persistSubprocessSpawnInTransaction's `insertInto('agent_subprocess_dispatch')`,
-- loadSubprocessCancellationSnapshotInTransaction) and
-- apps/core/src/ai-employees/canonical/sources/research/context.ts (loadDispatchRow, the new
-- detached-research context source this schema gap blocks) — plus
-- apps/core/src/ai-employees/canonical/runtime/schemaReadiness.ts
-- (AGENT_RUNTIME_DURABILITY_REQUIRED_COLUMNS.agent_subprocess_dispatch and
-- AGENT_RUNTIME_DURABILITY_REQUIRED_UNIQUE_INDEXES), which is the code's own authoritative
-- column/type/index census. Column-for-column identical to the existing engineering draft at
-- docs/agent0826/draft-sql/DRAFT_agent_subprocess_dispatch_v1.sql ("INERT DRAFT ONLY. Do not
-- stage, register, calibrate, or apply this file."); this migration assigns it the real
-- timestamped name and re-derives every column against the Kysely contract rather than trusting
-- the draft on its own.
--
-- UNDETERMINED, STATED HERE (not derivable from the code): the four CREATE UNIQUE INDEX
-- statements below add composite-column uniqueness on four tables this migration does not
-- otherwise touch (agent, agent_session, agent_session_run, agent_session_step), purely so this
-- table's FOREIGN KEY constraints have a matching unique target. `public.agent` already carries
-- `uq_agent_id_tenant ON (id, tenant_id)` — the same two columns in reversed order — and whether
-- PostgreSQL would accept that existing index as the FK target instead (making
-- `agent_tenant_id_id_uq` redundant) is a decision the prior investigation left explicitly open
-- (docs/agent0826/activation/10-required-schema.md, decision D6; docs/agent0826/activation/
-- 50-risks.md, R3) and that verifying requires creating the FK — DDL outside this task's boundary.
-- This migration keeps all four indexes, matching the existing draft's own choice; it does not
-- resolve D6.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE UNIQUE INDEX IF NOT EXISTS agent_tenant_id_id_uq
  ON public.agent (tenant_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS agent_session_tenant_id_id_uq
  ON public.agent_session (tenant_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS agent_session_run_tenant_session_id_id_uq
  ON public.agent_session_run (tenant_id, session_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS agent_session_step_tenant_run_id_id_uq
  ON public.agent_session_step (tenant_id, run_id, id);

CREATE TABLE IF NOT EXISTS public.agent_subprocess_dispatch (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  owner_employee_id UUID NOT NULL,
  root_session_id UUID NOT NULL,
  parent_session_id UUID NOT NULL,
  parent_run_id UUID NOT NULL,
  parent_step_id UUID NOT NULL,
  parent_tool_call_id TEXT NOT NULL,
  child_session_id UUID NOT NULL,
  objective TEXT NOT NULL CHECK (length(btrim(objective)) BETWEEN 1 AND 8000),
  expected_output_schema_json JSONB NOT NULL
    CHECK (jsonb_typeof(expected_output_schema_json) = 'object'),
  context_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(context_refs_json) = 'array'),
  evidence_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(evidence_refs_json) = 'array'),
  allowed_tools_json JSONB NOT NULL
    CHECK (jsonb_typeof(allowed_tools_json) = 'array'),
  denied_tools_json JSONB NOT NULL
    CHECK (jsonb_typeof(denied_tools_json) = 'array'),
  -- Exact effective-authority shape. Both data and write scopes are durable; neither exists only
  -- in an in-memory policy decision.
  write_scope_json JSONB NOT NULL
    CHECK (
      jsonb_typeof(write_scope_json) = 'object'
      AND jsonb_typeof(write_scope_json -> 'data_scopes') = 'array'
      AND jsonb_typeof(write_scope_json -> 'write_scopes') = 'array'
      AND write_scope_json - 'data_scopes' - 'write_scopes' = '{}'::jsonb
    ),
  budget_reserved_json JSONB NOT NULL
    CHECK (
      jsonb_typeof(budget_reserved_json) = 'object'
      AND budget_reserved_json ?& ARRAY[
        'input_tokens',
        'output_tokens',
        'tool_calls',
        'cost_micros'
      ]
    ),
  policy_snapshot_ref TEXT NOT NULL CHECK (length(btrim(policy_snapshot_ref)) BETWEEN 1 AND 512),
  idempotency_key TEXT NOT NULL CHECK (length(btrim(idempotency_key)) BETWEEN 1 AND 256),
  deadline_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp(),
  CONSTRAINT agent_subprocess_dispatch_tenant_fk
    FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE,
  CONSTRAINT agent_subprocess_dispatch_owner_fk
    FOREIGN KEY (tenant_id, owner_employee_id)
    REFERENCES public.agent(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_subprocess_dispatch_root_session_fk
    FOREIGN KEY (tenant_id, root_session_id)
    REFERENCES public.agent_session(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_subprocess_dispatch_parent_session_fk
    FOREIGN KEY (tenant_id, parent_session_id)
    REFERENCES public.agent_session(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_subprocess_dispatch_parent_run_fk
    FOREIGN KEY (tenant_id, parent_session_id, parent_run_id)
    REFERENCES public.agent_session_run(tenant_id, session_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_subprocess_dispatch_parent_step_fk
    FOREIGN KEY (tenant_id, parent_run_id, parent_step_id)
    REFERENCES public.agent_session_step(tenant_id, run_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_subprocess_dispatch_child_session_fk
    FOREIGN KEY (tenant_id, child_session_id)
    REFERENCES public.agent_session(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_subprocess_dispatch_child_session_uq UNIQUE (tenant_id, child_session_id),
  CONSTRAINT agent_subprocess_dispatch_idempotency_uq UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT agent_subprocess_dispatch_tool_call_uq
    UNIQUE (tenant_id, parent_run_id, parent_tool_call_id)
);

ALTER TABLE public.agent_subprocess_dispatch OWNER TO sara_migration_admin;

ALTER TABLE public.agent_subprocess_dispatch ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_subprocess_dispatch FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.agent_subprocess_dispatch FROM PUBLIC, anon, authenticated, sara_app, service_role;
GRANT SELECT, INSERT ON TABLE public.agent_subprocess_dispatch TO sara_app;

CREATE POLICY agent_subprocess_dispatch_tenant_select_v1
  ON public.agent_subprocess_dispatch
  FOR SELECT
  TO sara_app
  USING (tenant_id = public.app_current_tenant_id());

CREATE POLICY agent_subprocess_dispatch_tenant_insert_v1
  ON public.agent_subprocess_dispatch
  FOR INSERT
  TO sara_app
  WITH CHECK (tenant_id = public.app_current_tenant_id());

-- P10 dispatch is immutable end to end (see the AgentSubprocessDispatchTable comment): no UPDATE
-- or DELETE grant is issued to sara_app above, and this trigger fails closed even for a role that
-- somehow acquires one later (e.g. a future GRANT ALL) or connects with owner privilege directly.
CREATE FUNCTION public.reject_agent_subprocess_dispatch_mutation_v1()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'agent_subprocess_dispatch is immutable';
END;
$$;

REVOKE ALL ON FUNCTION public.reject_agent_subprocess_dispatch_mutation_v1() FROM PUBLIC;

CREATE TRIGGER agent_subprocess_dispatch_immutable_v1
  BEFORE UPDATE OR DELETE ON public.agent_subprocess_dispatch
  FOR EACH ROW
  EXECUTE FUNCTION public.reject_agent_subprocess_dispatch_mutation_v1();
-- phase: postcondition; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
SET LOCAL ROLE sara_migration_admin;
DO $agent_subprocess_dispatch_postcondition$
DECLARE
  prerequisite_index_count INTEGER;
  policy_count INTEGER;
  constraint_count INTEGER;
BEGIN
  SELECT count(*)
  INTO prerequisite_index_count
  FROM pg_catalog.pg_indexes
  WHERE schemaname = 'public'
    AND (
      (tablename = 'agent' AND indexname = 'agent_tenant_id_id_uq')
      OR (tablename = 'agent_session' AND indexname = 'agent_session_tenant_id_id_uq')
      OR (tablename = 'agent_session_run' AND indexname = 'agent_session_run_tenant_session_id_id_uq')
      OR (tablename = 'agent_session_step' AND indexname = 'agent_session_step_tenant_run_id_id_uq')
    );
  IF prerequisite_index_count <> 4 THEN
    RAISE EXCEPTION 'agent_subprocess_dispatch prerequisite unique indexes are incomplete';
  END IF;

  IF to_regclass('public.agent_subprocess_dispatch') IS NULL THEN
    RAISE EXCEPTION 'agent_subprocess_dispatch relation is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS relation_namespace
      ON relation_namespace.oid = relation.relnamespace
    JOIN pg_catalog.pg_roles AS owner ON owner.oid = relation.relowner
    WHERE relation_namespace.nspname = 'public'
      AND relation.relname = 'agent_subprocess_dispatch'
      AND relation.relrowsecurity
      AND relation.relforcerowsecurity
      AND owner.rolname = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'agent_subprocess_dispatch ownership or forced RLS differs';
  END IF;

  SELECT count(*)
  INTO policy_count
  FROM pg_catalog.pg_policy p
  JOIN pg_catalog.pg_roles r ON r.oid = ANY (p.polroles)
  WHERE p.polrelid = 'public.agent_subprocess_dispatch'::regclass
    AND r.rolname = 'sara_app'
    AND (
      (p.polname = 'agent_subprocess_dispatch_tenant_select_v1' AND p.polcmd = 'r')
      OR (p.polname = 'agent_subprocess_dispatch_tenant_insert_v1' AND p.polcmd = 'a')
    );
  IF policy_count <> 2 THEN
    RAISE EXCEPTION 'agent_subprocess_dispatch required policies are incomplete';
  END IF;

  SELECT count(*)
  INTO constraint_count
  FROM pg_catalog.pg_constraint
  WHERE conrelid = 'public.agent_subprocess_dispatch'::regclass
    AND conname IN (
      'agent_subprocess_dispatch_child_session_uq',
      'agent_subprocess_dispatch_idempotency_uq',
      'agent_subprocess_dispatch_tool_call_uq'
    )
    AND contype = 'u';
  IF constraint_count <> 3 THEN
    RAISE EXCEPTION 'agent_subprocess_dispatch fenced unique constraints are incomplete';
  END IF;

  IF EXISTS (

    SELECT privilege.grantee::regrole::text AS grantee
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
    ) privilege
    LEFT JOIN pg_catalog.pg_roles AS grantee ON grantee.oid = privilege.grantee
    WHERE n.nspname = 'public'
      AND c.relname = 'agent_subprocess_dispatch'
      AND privilege.grantee <> 0
      AND privilege.grantee <> c.relowner
      AND grantee.rolsuper IS NOT TRUE
      AND privilege.privilege_type IN ('UPDATE', 'DELETE', 'TRUNCATE')

  ) THEN
    RAISE EXCEPTION 'agent_subprocess_dispatch has an unexpected mutation grant';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger AS guard
    JOIN pg_catalog.pg_class AS relation ON relation.oid = guard.tgrelid
    WHERE relation.relname = 'agent_subprocess_dispatch'
      AND guard.tgname = 'agent_subprocess_dispatch_immutable_v1'
      AND NOT guard.tgisinternal
  ) THEN
    RAISE EXCEPTION 'agent_subprocess_dispatch immutability trigger is missing';
  END IF;
END
$agent_subprocess_dispatch_postcondition$;
-- phase: step-exit; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

-- ============================================================
-- step: 20260912070000_agent_subprocess_result_v1
-- source: database/forward/migrations/20260912070000_agent_subprocess_result_v1.sql @ reviewed digest
-- sha256: d781afc2594c63bc3a4fa530b1e5b611db8bc7a8931b56696499e8303962fd49
-- source authority: role:sara_migration_admin
-- owner transition: none
-- ============================================================
-- phase: source; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
SET LOCAL ROLE sara_migration_admin;
-- Detached Evidence Research W1.1 foundation — unit D: P11 same-employee subprocess terminal
-- result and owner-delivery outbox.
--
-- This migration creates inactive, additive-only storage. Productive delivery stays disabled
-- until the P07 wait, P08 runtime event, and canonical parent re-entry seams land — see
-- AgentSubprocessResultTable's own comment in apps/core/src/config/database.ts ("The corresponding
-- SQL remains an inert draft and no productive delivery lane is registered"). No route,
-- capability, or runtime writer is activated by this migration.
--
-- Source: derived from the Kysely `AgentSubprocessResultTable` interface in
-- apps/core/src/config/database.ts and the real call sites that already read/write this relation —
-- apps/core/src/coreengine/subprocessPersistencePorts.ts
-- (loadSubprocessTerminalRaceStateInTransaction, persistSubprocessCancellationIfStillAuthorized
-- InTransaction's `insertInto('agent_subprocess_result')`),
-- apps/core/src/ai-employees/canonical/subprocess/resultPersistence.ts and resultDelivery.ts
-- (the P11 outbox writer/reader), and apps/core/src/ai-employees/canonical/sources/research/
-- context.ts (loadResultRow, mapDispatchStatusToTaskStatus — the new detached-research context
-- source this schema gap blocks) — plus apps/core/src/ai-employees/canonical/runtime/
-- schemaReadiness.ts (AGENT_RUNTIME_DURABILITY_REQUIRED_COLUMNS.agent_subprocess_result and
-- AGENT_RUNTIME_DURABILITY_REQUIRED_UNIQUE_INDEXES), which is the code's own authoritative
-- column/type/index census. Column-for-column identical to the existing engineering draft at
-- docs/agent0826/draft-sql/DRAFT_agent_subprocess_result_v1.sql ("INERT DRAFT ONLY. Do not stage,
-- register, calibrate, or apply this file."); this migration assigns it the real timestamped name
-- and re-derives every column against the Kysely contract rather than trusting the draft on its
-- own. subprocessPersistencePorts.ts explicitly documents that this table "carries no cancellation
-- version or idempotency columns of its own" — that state is replayed from the action_log journal
-- instead, which is why no such column appears below.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE UNIQUE INDEX IF NOT EXISTS agent_subprocess_dispatch_tenant_id_id_uq
  ON public.agent_subprocess_dispatch (tenant_id, id);

CREATE TABLE IF NOT EXISTS public.agent_subprocess_result (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  subprocess_id UUID NOT NULL UNIQUE,
  -- Core's SubprocessTerminalStatus is authoritative. The explicit equality form preserves the
  -- same closed set in SQL without PostgreSQL's non-deparse-stable text-IN scalar-array rewrite
  -- (docs/progress/v2-calibration-constraint-roundtrip-root-cause-2026-08-12.md).
  terminal_status TEXT NOT NULL
    CHECK (
      terminal_status = 'completed'
      OR terminal_status = 'failed'
      OR terminal_status = 'needs_input'
      OR terminal_status = 'budget_exhausted'
      OR terminal_status = 'deadline_exceeded'
      OR terminal_status = 'cancelled'
    ),
  result_json JSONB NOT NULL,
  evidence_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(evidence_refs_json) = 'array'),
  artifact_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(artifact_refs_json) = 'array'),
  created_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(created_refs_json) = 'array'),
  unresolved_json JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(unresolved_json) = 'array'),
  next_actions_json JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(next_actions_json) = 'array'),
  schema_valid BOOLEAN NOT NULL,
  -- Core's SubprocessResultOutboxState is authoritative. Deparse-stable scalar equalities; the
  -- structural outbox check below independently rejects unknown states.
  outbox_state TEXT NOT NULL DEFAULT 'pending'
    CHECK (
      outbox_state = 'pending'
      OR outbox_state = 'delivering'
      OR outbox_state = 'delivered'
      OR outbox_state = 'delivery_blocked'
    ),
  attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp(),
  lease_owner TEXT,
  lease_generation INTEGER NOT NULL DEFAULT 0 CHECK (lease_generation >= 0),
  lease_until TIMESTAMPTZ,
  blocked_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp(),
  delivered_at TIMESTAMPTZ,
  CONSTRAINT agent_subprocess_result_dispatch_fk
    FOREIGN KEY (tenant_id, subprocess_id)
    REFERENCES public.agent_subprocess_dispatch(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_subprocess_result_completed_schema_valid_ck
    CHECK (terminal_status <> 'completed' OR schema_valid),
  CONSTRAINT agent_subprocess_result_outbox_shape_ck
    CHECK (
      (
        outbox_state = 'pending'
        AND lease_owner IS NULL
        AND lease_until IS NULL
        AND delivered_at IS NULL
        AND blocked_reason IS NULL
      )
      OR (
        outbox_state = 'delivering'
        AND length(btrim(lease_owner)) > 0
        AND lease_until IS NOT NULL
        AND delivered_at IS NULL
        AND blocked_reason IS NULL
      )
      OR (
        outbox_state = 'delivered'
        AND lease_owner IS NULL
        AND lease_until IS NULL
        AND delivered_at IS NOT NULL
        AND blocked_reason IS NULL
      )
      OR (
        outbox_state = 'delivery_blocked'
        AND lease_owner IS NULL
        AND lease_until IS NULL
        AND delivered_at IS NULL
        AND length(btrim(blocked_reason)) > 0
      )
    )
);

CREATE INDEX IF NOT EXISTS agent_subprocess_result_pending_delivery_idx
  ON public.agent_subprocess_result (next_attempt_at, created_at, id)
  WHERE outbox_state = 'pending';

CREATE INDEX IF NOT EXISTS agent_subprocess_result_expired_delivery_idx
  ON public.agent_subprocess_result (lease_until, created_at, id)
  WHERE outbox_state = 'delivering';

CREATE INDEX IF NOT EXISTS agent_subprocess_result_blocked_visibility_idx
  ON public.agent_subprocess_result (created_at, id)
  WHERE outbox_state = 'delivery_blocked';

ALTER TABLE public.agent_subprocess_result OWNER TO sara_migration_admin;

ALTER TABLE public.agent_subprocess_result ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_subprocess_result FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.agent_subprocess_result FROM PUBLIC, anon, authenticated, sara_app, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.agent_subprocess_result TO sara_app;

CREATE POLICY agent_subprocess_result_tenant_select_v1
  ON public.agent_subprocess_result
  FOR SELECT
  TO sara_app
  USING (tenant_id = public.app_current_tenant_id());

CREATE POLICY agent_subprocess_result_tenant_insert_v1
  ON public.agent_subprocess_result
  FOR INSERT
  TO sara_app
  WITH CHECK (tenant_id = public.app_current_tenant_id());

CREATE POLICY agent_subprocess_result_tenant_update_v1
  ON public.agent_subprocess_result
  FOR UPDATE
  TO sara_app
  USING (tenant_id = public.app_current_tenant_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id());

-- The terminal payload is immutable once written; only the outbox delivery-mechanics columns may
-- move afterwards (attempt, next_attempt_at, lease_owner, lease_generation, lease_until,
-- blocked_reason, outbox_state, delivered_at). Matches AgentSubprocessResultTable's own comment:
-- "Immutable P11 terminal subprocess result plus its mutable mechanical delivery outbox fields."
CREATE FUNCTION public.reject_agent_subprocess_result_payload_mutation_v1()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.subprocess_id IS DISTINCT FROM OLD.subprocess_id
    OR NEW.terminal_status IS DISTINCT FROM OLD.terminal_status
    OR NEW.result_json IS DISTINCT FROM OLD.result_json
    OR NEW.evidence_refs_json IS DISTINCT FROM OLD.evidence_refs_json
    OR NEW.artifact_refs_json IS DISTINCT FROM OLD.artifact_refs_json
    OR NEW.created_refs_json IS DISTINCT FROM OLD.created_refs_json
    OR NEW.unresolved_json IS DISTINCT FROM OLD.unresolved_json
    OR NEW.next_actions_json IS DISTINCT FROM OLD.next_actions_json
    OR NEW.schema_valid IS DISTINCT FROM OLD.schema_valid
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'agent_subprocess_result terminal payload is immutable';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.reject_agent_subprocess_result_payload_mutation_v1() FROM PUBLIC;

CREATE TRIGGER agent_subprocess_result_payload_immutable_v1
  BEFORE UPDATE ON public.agent_subprocess_result
  FOR EACH ROW
  EXECUTE FUNCTION public.reject_agent_subprocess_result_payload_mutation_v1();
-- phase: postcondition; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
SET LOCAL ROLE sara_migration_admin;
DO $agent_subprocess_result_postcondition$
DECLARE
  policy_count INTEGER;
  constraint_count INTEGER;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'agent_subprocess_dispatch'
      AND indexname = 'agent_subprocess_dispatch_tenant_id_id_uq'
  ) THEN
    RAISE EXCEPTION 'agent_subprocess_dispatch prerequisite unique index is missing';
  END IF;

  IF to_regclass('public.agent_subprocess_result') IS NULL THEN
    RAISE EXCEPTION 'agent_subprocess_result relation is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS relation_namespace
      ON relation_namespace.oid = relation.relnamespace
    JOIN pg_catalog.pg_roles AS owner ON owner.oid = relation.relowner
    WHERE relation_namespace.nspname = 'public'
      AND relation.relname = 'agent_subprocess_result'
      AND relation.relrowsecurity
      AND relation.relforcerowsecurity
      AND owner.rolname = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'agent_subprocess_result ownership or forced RLS differs';
  END IF;

  SELECT count(*)
  INTO policy_count
  FROM pg_catalog.pg_policy p
  JOIN pg_catalog.pg_roles r ON r.oid = ANY (p.polroles)
  WHERE p.polrelid = 'public.agent_subprocess_result'::regclass
    AND r.rolname = 'sara_app'
    AND (
      (p.polname = 'agent_subprocess_result_tenant_select_v1' AND p.polcmd = 'r')
      OR (p.polname = 'agent_subprocess_result_tenant_insert_v1' AND p.polcmd = 'a')
      OR (p.polname = 'agent_subprocess_result_tenant_update_v1' AND p.polcmd = 'w')
    );
  IF policy_count <> 3 THEN
    RAISE EXCEPTION 'agent_subprocess_result required policies are incomplete';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.agent_subprocess_result'::regclass
      AND conname = 'agent_subprocess_result_subprocess_id_key'
      AND contype = 'u'
  ) THEN
    RAISE EXCEPTION 'agent_subprocess_result subprocess_id uniqueness is missing';
  END IF;

  SELECT count(*)
  INTO constraint_count
  FROM pg_catalog.pg_constraint
  WHERE conrelid = 'public.agent_subprocess_result'::regclass
    AND conname IN (
      'agent_subprocess_result_completed_schema_valid_ck',
      'agent_subprocess_result_outbox_shape_ck'
    )
    AND contype = 'c';
  IF constraint_count <> 2 THEN
    RAISE EXCEPTION 'agent_subprocess_result fenced CHECK constraints are incomplete';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger AS guard
    JOIN pg_catalog.pg_class AS relation ON relation.oid = guard.tgrelid
    WHERE relation.relname = 'agent_subprocess_result'
      AND guard.tgname = 'agent_subprocess_result_payload_immutable_v1'
      AND NOT guard.tgisinternal
  ) THEN
    RAISE EXCEPTION 'agent_subprocess_result payload immutability trigger is missing';
  END IF;
END
$agent_subprocess_result_postcondition$;
-- phase: step-exit; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

-- ============================================================
-- step: 20260912080000_logging_partition_tenant_rls_v1
-- source: archived branch feat/logging-partition-tenant-rls (PR #1039), digest-pinned copy
-- sha256: 14db130da3049590d0c1274d5e6b790ae33f5adbfe2d7134fd96cae34a77322f
-- source authority: direct:supabase_admin
-- owner transition: none
-- ============================================================
-- phase: source; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
-- Logging-partition tenant RLS (owner ruling A).
--
-- Provenance: this is the governed forward delivery of the historical
-- TypeScript draft apps/core/src/migrations/20260814_logging_partition_tenant_rls_v1.ts
-- (branch stage/logging-partition-tenant-rls-v1, pull request #863), moved into
-- the reviewed forward path per the Migrationsabschluss package 2026-09-12 §8.2.
-- The TypeScript draft was never an executable migration on this path and is
-- superseded by this file; the security contract is unchanged from ruling A.
--
-- Why this is a security repair and not a contract change:
-- PostgreSQL evaluates the row-level security of the relation *named in the
-- query*. A partition child does not inherit its parent's policies, so a query
-- that names audit_activity_y2026m08 directly is filtered by that child's own
-- policies. 20260804_logging_partition_security_repair_v1 shaped only the
-- interaction_event branch and declared that the other three families
-- "intentionally retain their existing contract"; that left their children with
-- row-level security disabled while the runtime grant (sara_app = arwd,
-- inherited from ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public)
-- stayed in place. Measured on the shared cluster 2026-08-14, as sara_app with
-- no tenant bound: public.audit_activity returned 0 rows, while
-- public.audit_activity_y2026m08 returned 28 rows across 2 tenants.
--
-- The shape applied here is the one the reviewed Database-v2 dynamic-partition
-- contract already asserts for interaction_event children
-- (scripts/db-forward-shared/v2-contract.mjs): owner and ACL equal to the
-- parent's, row-level security enabled and forced, and exactly one policy named
-- sara_app_tenant_isolation. The reviewed dynamic-partition vocabulary flips
-- the three legacy families to that template with this migration's calibration
-- event, exactly as ruling C anticipated (v2-contract.mjs family comment).
--
-- Owner is not touched: it is already parent-equal on every measured child, and
-- re-owning would change which role future children belong to. The repair block
-- deliberately stays RLS-and-policy only, because the relations it targets were
-- measured ACL-correct and a blocking-window transaction should issue the
-- minimum DDL that fixes what is actually broken.

CREATE OR REPLACE FUNCTION public.create_monthly_partition(target_table TEXT, partition_month DATE)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  start_ts TIMESTAMPTZ;
  end_ts TIMESTAMPTZ;
  partition_name TEXT;
  partition_rls_enabled BOOLEAN;
  partition_rls_forced BOOLEAN;
  tenant_policy_matches BOOLEAN;
  parent_acl ACLITEM[];
  partition_acl ACLITEM[];
  acl_entry RECORD;
BEGIN
  IF target_table NOT IN (
    'audit_activity',
    'audit_revisions',
    'interaction_event',
    'interaction_debug'
  ) THEN
    RAISE EXCEPTION 'Unsupported partitioned log table: %', target_table
      USING ERRCODE = '22023';
  END IF;

  start_ts := date_trunc('month', partition_month)::timestamptz;
  end_ts := (date_trunc('month', partition_month) + interval '1 month')::timestamptz;
  partition_name := format('%s_y%sm%s', target_table, to_char(start_ts, 'YYYY'), to_char(start_ts, 'MM'));

  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS %I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
    partition_name,
    target_table,
    start_ts,
    end_ts
  );

  -- Align the child's ACL with its parent's. The reviewed dynamic-partition
  -- shape asserts relacl IS NOT DISTINCT FROM the parent's, and until now that
  -- held only incidentally: ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA
  -- public happens to grant the same set, and the definer happens to be postgres.
  -- Neither is a property of this function. If the definer changes, or default
  -- privileges are edited (which the Schema-Head v2 ACL work will do), new
  -- children silently acquire a different ACL and apply-block the chain. Making
  -- the grant explicit costs nothing when it already matches: the guard below
  -- makes this a measured no-op on every relation that exists today.
  SELECT relation_record.relacl INTO parent_acl
  FROM pg_catalog.pg_class AS relation_record
  WHERE relation_record.oid = format('public.%I', target_table)::regclass;

  SELECT relation_record.relacl INTO partition_acl
  FROM pg_catalog.pg_class AS relation_record
  WHERE relation_record.oid = format('public.%I', partition_name)::regclass;

  IF partition_acl IS DISTINCT FROM parent_acl THEN
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', partition_name);
    FOR acl_entry IN
      SELECT DISTINCT exploded.grantee
      FROM pg_catalog.aclexplode(COALESCE(partition_acl, '{}'::aclitem[])) AS exploded
      WHERE exploded.grantee <> 0
    LOOP
      EXECUTE format(
        'REVOKE ALL ON TABLE public.%I FROM %s',
        partition_name,
        acl_entry.grantee::regrole::text
      );
    END LOOP;

    FOR acl_entry IN
      SELECT exploded.grantee, exploded.privilege_type, exploded.is_grantable
      FROM pg_catalog.aclexplode(COALESCE(parent_acl, '{}'::aclitem[])) AS exploded
    LOOP
      EXECUTE format(
        'GRANT %s ON TABLE public.%I TO %s%s',
        acl_entry.privilege_type,
        partition_name,
        CASE WHEN acl_entry.grantee = 0 THEN 'PUBLIC' ELSE acl_entry.grantee::regrole::text END,
        CASE WHEN acl_entry.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
      );
    END LOOP;
  END IF;

  -- Every supported family is shaped. The previous definition guarded this block
  -- with IF target_table = 'interaction_event', which is the defect being repaired.
  SELECT relation_record.relrowsecurity, relation_record.relforcerowsecurity
  INTO partition_rls_enabled, partition_rls_forced
  FROM pg_catalog.pg_class AS relation_record
  WHERE relation_record.oid = format('public.%I', partition_name)::regclass;

  IF NOT partition_rls_enabled THEN
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', partition_name);
  END IF;
  IF NOT partition_rls_forced THEN
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', partition_name);
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_policy AS policy_record
    WHERE policy_record.polrelid = format('public.%I', partition_name)::regclass
      AND policy_record.polname = 'sara_app_tenant_isolation'
      AND policy_record.polcmd = '*'
      AND policy_record.polpermissive
      AND policy_record.polroles = ARRAY[
        (SELECT role_record.oid FROM pg_catalog.pg_roles AS role_record
         WHERE role_record.rolname = 'sara_app')
      ]::oid[]
      AND pg_catalog.pg_get_expr(
        policy_record.polqual,
        policy_record.polrelid,
        TRUE
      ) = 'app_can_access_tenant(tenant_id)'
      AND pg_catalog.pg_get_expr(
        policy_record.polwithcheck,
        policy_record.polrelid,
        TRUE
      ) = 'app_can_access_tenant(tenant_id)'
  ) INTO tenant_policy_matches;

  IF NOT tenant_policy_matches THEN
    EXECUTE format(
      'DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.%I',
      partition_name
    );
    EXECUTE format(
      'CREATE POLICY sara_app_tenant_isolation ON public.%I FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id)) WITH CHECK (public.app_can_access_tenant(tenant_id))',
      partition_name
    );
  END IF;
END
$function$;

DO $repair_log_partition_children$
DECLARE
  child_record RECORD;
  tenant_policy_matches BOOLEAN;
BEGIN
  FOR child_record IN
    SELECT
      child_relation.oid::REGCLASS AS relation,
      child_relation.relrowsecurity AS rls_enabled,
      child_relation.relforcerowsecurity AS rls_forced
    FROM pg_catalog.pg_inherits AS inheritance
    JOIN pg_catalog.pg_class AS parent_relation
      ON parent_relation.oid = inheritance.inhparent
    JOIN pg_catalog.pg_namespace AS parent_namespace
      ON parent_namespace.oid = parent_relation.relnamespace
    JOIN pg_catalog.pg_class AS child_relation
      ON child_relation.oid = inheritance.inhrelid
    JOIN pg_catalog.pg_namespace AS child_namespace
      ON child_namespace.oid = child_relation.relnamespace
    WHERE parent_namespace.nspname = 'public'
      AND child_namespace.nspname = 'public'
      AND parent_relation.relname IN (
        'audit_activity',
        'audit_revisions',
        'interaction_debug',
        'interaction_event'
      )
      AND child_relation.relkind = 'r'
      AND child_relation.relname ~ ('^' || parent_relation.relname || '_y[0-9]{4}m(0[1-9]|1[0-2])$')
    ORDER BY child_relation.relname
  LOOP
    IF NOT child_record.rls_enabled THEN
      EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', child_record.relation);
    END IF;
    IF NOT child_record.rls_forced THEN
      EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', child_record.relation);
    END IF;

    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policy AS policy_record
      WHERE policy_record.polrelid = child_record.relation
        AND policy_record.polname = 'sara_app_tenant_isolation'
        AND policy_record.polcmd = '*'
        AND policy_record.polpermissive
        AND policy_record.polroles = ARRAY[
          (SELECT role_record.oid FROM pg_catalog.pg_roles AS role_record
           WHERE role_record.rolname = 'sara_app')
        ]::oid[]
        AND pg_catalog.pg_get_expr(
          policy_record.polqual,
          policy_record.polrelid,
          TRUE
        ) = 'app_can_access_tenant(tenant_id)'
        AND pg_catalog.pg_get_expr(
          policy_record.polwithcheck,
          policy_record.polrelid,
          TRUE
        ) = 'app_can_access_tenant(tenant_id)'
    ) INTO tenant_policy_matches;

    IF NOT tenant_policy_matches THEN
      EXECUTE format(
        'DROP POLICY IF EXISTS sara_app_tenant_isolation ON %s',
        child_record.relation
      );
      EXECUTE format(
        'CREATE POLICY sara_app_tenant_isolation ON %s FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id)) WITH CHECK (public.app_can_access_tenant(tenant_id))',
        child_record.relation
      );
    END IF;
  END LOOP;
END
$repair_log_partition_children$;
-- phase: postcondition; authority: role:sara_migration_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL ROLE sara_migration_admin;
DO $logging_partition_tenant_rls_postcondition$
DECLARE
  bare_child TEXT;
  creator_def TEXT;
  creator_security_definer BOOLEAN;
BEGIN
  SELECT string_agg(bare.relname, ', ' ORDER BY bare.relname)
  INTO bare_child
  FROM pg_catalog.pg_class AS bare
  JOIN pg_catalog.pg_namespace AS bare_namespace
    ON bare_namespace.oid = bare.relnamespace
  JOIN pg_catalog.pg_inherits AS inheritance
    ON inheritance.inhrelid = bare.oid
  JOIN pg_catalog.pg_class AS parent_relation
    ON parent_relation.oid = inheritance.inhparent
  WHERE bare_namespace.nspname = 'public'
    AND bare.relkind = 'r'
    AND parent_relation.relname IN (
      'audit_activity',
      'audit_revisions',
      'interaction_debug',
      'interaction_event'
    )
    AND bare.relname ~ ('^' || parent_relation.relname || '_y[0-9]{4}m(0[1-9]|1[0-2])$')
    AND (
      NOT bare.relrowsecurity
      OR NOT bare.relforcerowsecurity
      -- The reviewed contract is forced RLS plus the exact tenant policy. Early
      -- bootstrap months additionally carry a legacy tenant_rls policy that the
      -- recorded heads pin; the repair must not drop pinned history, so extra
      -- policies are not a violation here (the inventory digest pins them).
      OR NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_policy AS policy_record
        WHERE policy_record.polrelid = bare.oid
          AND policy_record.polname = 'sara_app_tenant_isolation'
          AND policy_record.polcmd = '*'
          AND policy_record.polpermissive
          AND policy_record.polroles = ARRAY[
            (SELECT role_record.oid FROM pg_catalog.pg_roles AS role_record
             WHERE role_record.rolname = 'sara_app')
          ]::oid[]
          AND pg_catalog.pg_get_expr(
            policy_record.polqual,
            policy_record.polrelid,
            TRUE
          ) = 'app_can_access_tenant(tenant_id)'
          AND pg_catalog.pg_get_expr(
            policy_record.polwithcheck,
            policy_record.polrelid,
            TRUE
          ) = 'app_can_access_tenant(tenant_id)'
      )
    );

  IF bare_child IS NOT NULL THEN
    RAISE EXCEPTION 'log partition children without the exact reviewed tenant RLS shape: %', bare_child;
  END IF;

  SELECT
    pg_catalog.pg_get_functiondef(creator.oid),
    creator.prosecdef
  INTO creator_def, creator_security_definer
  FROM pg_catalog.pg_proc AS creator
  JOIN pg_catalog.pg_namespace AS creator_namespace
    ON creator_namespace.oid = creator.pronamespace
  WHERE creator_namespace.nspname = 'public'
    AND creator.proname = 'create_monthly_partition';

  IF creator_def IS NULL THEN
    RAISE EXCEPTION 'public.create_monthly_partition is missing';
  END IF;
  IF NOT creator_security_definer THEN
    RAISE EXCEPTION 'public.create_monthly_partition is not SECURITY DEFINER';
  END IF;
  -- Match the actual guard syntax, not prose: the creator body legitimately
  -- documents the historical defect in a comment.
  IF creator_def LIKE '%IF target_table = ''interaction_event'' THEN%' THEN
    RAISE EXCEPTION 'create_monthly_partition still guards tenant shaping to interaction_event only';
  END IF;
  IF creator_def NOT LIKE '%ENABLE ROW LEVEL SECURITY%'
    OR creator_def NOT LIKE '%FORCE ROW LEVEL SECURITY%'
    OR creator_def NOT LIKE '%sara_app_tenant_isolation%' THEN
    RAISE EXCEPTION 'create_monthly_partition does not emit the reviewed tenant RLS shape';
  END IF;
END
$logging_partition_tenant_rls_postcondition$;
-- phase: step-exit; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

-- ============================================================
-- step: security-boards-acl-v1
-- source: database/cutover/schema-v1/sources (explicit section 6 security delta)
-- sha256: 91282dfe7c03093d494c33e38a0f433cde613765f877814ac038c4c24899c5fe
-- source authority: direct:supabase_admin
-- owner transition: none
-- ============================================================
-- phase: source; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
-- Schema-V1 cutover — explicit security delta: boards foundation ACL convergence.
--
-- Authority: SARA-Schema-V1-Plan-2026-09-12, 02_REGELN_UND_ENVIRONMENT.md §6.
-- Target contract: runtime role sara_app keeps its exact grants; the existing
-- operational access via postgres stays untouched; unnecessary direct grants
-- for PUBLIC, anon, authenticated and service_role are removed from the five
-- board foundation tables and their ten functions.
--
-- Measured justification (read-only, 2026-09-12): the extra grants are Supabase
-- default-privilege artifacts, not part of the reviewed BRD1/BRD2 contract.
-- service_role holds BYPASSRLS, so its direct grants are the only board access
-- path that RLS does not neutralize; no Core board service uses service_role,
-- anon or authenticated (BoardService/BoardMembershipService/TaskBoardService
-- all run through the sara_app tenant pool). anon/authenticated are already
-- default-deny via FORCE RLS with no policies for them.
--
-- Scope guard: exactly the board objects below. No schema-wide REVOKE action,
-- no platform objects, no other product tables. Standardrichtung: übernehmen
-- statt löschen — this delta removes only grants that were measured unnecessary.
-- Idempotent: REVOKE of a non-existent grant is a no-op in PostgreSQL.

DO $boards_acl_convergence_v1$
DECLARE
  table_target TEXT;
  function_target TEXT;
  current_acl_count INTEGER;
  board_tables CONSTANT TEXT[] := ARRAY[
    'board_scope',
    'board_membership',
    'board_membership_origin',
    'board_view',
    'board_view_item_position'
  ];
  board_functions CONSTANT TEXT[] := ARRAY[
    'public.board_scope_validate_object_type_v1()',
    'public.board_scope_touch_updated_at_v1()',
    'public.board_identity_keys_immutable_v1()',
    'public.board_membership_validate_object_ref_v1()',
    'public.board_membership_origin_validate_v1()',
    'public.board_view_item_position_validate_v1()',
    'public.board_membership_touch_updated_at_v1()',
    'public.board_view_ensure_legacy_kanban_v1()',
    'public.board_membership_resolve_v1(uuid, uuid)',
    'public.board_membership_origin_resolve_v1()'
  ];
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, public', TRUE);

  -- These objects are owned by supabase_admin on the measured cutover target.
  -- sara_migration_admin has neither ownership nor grant options, so entering
  -- that role would make the first REVOKE fail. Keep the owners unchanged and
  -- require the direct, explicitly authorized cutover administrator instead.
  IF session_user <> current_user
    OR current_user <> 'supabase_admin'
    OR NOT (SELECT role_record.rolsuper
            FROM pg_catalog.pg_roles AS role_record
            WHERE role_record.rolname = current_user)
  THEN
    RAISE EXCEPTION
      'boards ACL convergence requires a direct supabase_admin superuser session';
  END IF;

  -- Preflight: every named object must exist; a renamed or missing object is a
  -- hard stop, never a silently skipped revoke. The measured pre-state and the
  -- converged state are the only accepted ACL members; this prevents a scoped
  -- REVOKE from laundering an unrelated grant drift.
  FOREACH table_target IN ARRAY board_tables LOOP
    IF to_regclass('public.' || table_target) IS NULL THEN
      RAISE EXCEPTION 'boards ACL convergence: table public.% is missing', table_target;
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class AS relation_record
      JOIN pg_catalog.pg_namespace AS relation_namespace
        ON relation_namespace.oid = relation_record.relnamespace
      JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = relation_record.relowner
      WHERE relation_namespace.nspname = 'public'
        AND relation_record.relname = table_target
        AND relation_record.relkind = 'r'
        AND owner_role.rolname = 'supabase_admin'
        AND relation_record.relrowsecurity
        AND relation_record.relforcerowsecurity
    ) THEN
      RAISE EXCEPTION
        'boards ACL convergence: table public.% does not match the measured owner/RLS authority',
        table_target;
    END IF;

    SELECT count(*)
    INTO current_acl_count
    FROM pg_catalog.pg_class AS relation_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(relation_record.relacl, pg_catalog.acldefault('r', relation_record.relowner))
    ) AS privilege
    LEFT JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
    LEFT JOIN pg_catalog.pg_roles AS grantor_role ON grantor_role.oid = privilege.grantor
    WHERE relation_record.oid = pg_catalog.to_regclass('public.' || table_target)
      AND (
        privilege.grantee = 0
        OR grantee_role.rolname NOT IN (
          'supabase_admin', 'postgres', 'sara_app',
          'anon', 'authenticated', 'service_role'
        )
        OR privilege.is_grantable
        OR grantor_role.rolname <> 'supabase_admin'
        OR (
          grantee_role.rolname IN ('supabase_admin', 'postgres', 'anon', 'authenticated', 'service_role')
          AND privilege.privilege_type NOT IN (
            'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'
          )
        )
        OR (
          grantee_role.rolname = 'sara_app'
          AND privilege.privilege_type NOT IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')
        )
      );
    IF current_acl_count <> 0 THEN
      RAISE EXCEPTION
        'boards ACL convergence: table public.% has an unreviewed ACL member, grant option, or grantor',
        table_target;
    END IF;

    SELECT count(*)
    INTO current_acl_count
    FROM pg_catalog.pg_class AS relation_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(relation_record.relacl, pg_catalog.acldefault('r', relation_record.relowner))
    ) AS privilege
    JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
    WHERE relation_record.oid = pg_catalog.to_regclass('public.' || table_target);
    IF current_acl_count NOT IN (20, 44) THEN
      RAISE EXCEPTION
        'boards ACL convergence: table public.% is neither the measured 44-entry pre-state nor the exact 20-entry target (got %)',
        table_target,
        current_acl_count;
    END IF;
  END LOOP;
  FOREACH function_target IN ARRAY board_functions LOOP
    IF to_regprocedure(function_target) IS NULL THEN
      RAISE EXCEPTION 'boards ACL convergence: function % is missing', function_target;
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc AS routine_record
      JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = routine_record.proowner
      WHERE routine_record.oid = pg_catalog.to_regprocedure(function_target)
        AND owner_role.rolname = 'supabase_admin'
        AND NOT routine_record.prosecdef
    ) THEN
      RAISE EXCEPTION
        'boards ACL convergence: function % does not match the measured owner/security authority',
        function_target;
    END IF;

    SELECT count(*)
    INTO current_acl_count
    FROM pg_catalog.pg_proc AS routine_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(routine_record.proacl, pg_catalog.acldefault('f', routine_record.proowner))
    ) AS privilege
    LEFT JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
    LEFT JOIN pg_catalog.pg_roles AS grantor_role ON grantor_role.oid = privilege.grantor
    WHERE routine_record.oid = pg_catalog.to_regprocedure(function_target)
      AND (
        privilege.grantee = 0
        OR grantee_role.rolname NOT IN (
          'supabase_admin', 'postgres', 'sara_app',
          'anon', 'authenticated', 'service_role'
        )
        OR privilege.privilege_type <> 'EXECUTE'
        OR privilege.is_grantable
        OR grantor_role.rolname <> 'supabase_admin'
      );
    IF current_acl_count <> 0 THEN
      RAISE EXCEPTION
        'boards ACL convergence: function % has an unreviewed ACL member, grant option, or grantor',
        function_target;
    END IF;

    SELECT count(*)
    INTO current_acl_count
    FROM pg_catalog.pg_proc AS routine_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(routine_record.proacl, pg_catalog.acldefault('f', routine_record.proowner))
    ) AS privilege
    WHERE routine_record.oid = pg_catalog.to_regprocedure(function_target);
    IF current_acl_count NOT IN (3, 6) THEN
      RAISE EXCEPTION
        'boards ACL convergence: function % is neither the measured 6-entry pre-state nor the exact 3-entry target (got %)',
        function_target,
        current_acl_count;
    END IF;
  END LOOP;

  FOREACH table_target IN ARRAY board_tables LOOP
    EXECUTE format(
      'REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated, service_role',
      table_target
    );
    -- sara_app keeps exactly its reviewed runtime grant; postgres is not touched.
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO sara_app',
      table_target
    );
  END LOOP;

  FOREACH function_target IN ARRAY board_functions LOOP
    EXECUTE format(
      'REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role',
      function_target
    );
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO sara_app', function_target);
  END LOOP;
END
$boards_acl_convergence_v1$;

-- Postcondition of this delta, catalog-derived.
DO $boards_acl_convergence_postcondition$
DECLARE
  offending TEXT;
  actual_count INTEGER;
  table_target TEXT;
  function_target TEXT;
  board_tables CONSTANT TEXT[] := ARRAY[
    'board_scope',
    'board_membership',
    'board_membership_origin',
    'board_view',
    'board_view_item_position'
  ];
  board_functions CONSTANT TEXT[] := ARRAY[
    'public.board_scope_validate_object_type_v1()',
    'public.board_scope_touch_updated_at_v1()',
    'public.board_identity_keys_immutable_v1()',
    'public.board_membership_validate_object_ref_v1()',
    'public.board_membership_origin_validate_v1()',
    'public.board_view_item_position_validate_v1()',
    'public.board_membership_touch_updated_at_v1()',
    'public.board_view_ensure_legacy_kanban_v1()',
    'public.board_membership_resolve_v1(uuid, uuid)',
    'public.board_membership_origin_resolve_v1()'
  ];
BEGIN
  SELECT string_agg(DISTINCT grantee, ', ' ORDER BY grantee)
  INTO offending
  FROM (
    SELECT CASE
      WHEN privilege.grantee = 0 THEN 'PUBLIC'
      ELSE privilege.grantee::regrole::text
    END AS grantee
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
    ) AS privilege
    WHERE n.nspname = 'public'
      AND c.relname = ANY (board_tables)
    UNION ALL
    SELECT CASE
      WHEN privilege.grantee = 0 THEN 'PUBLIC'
      ELSE privilege.grantee::regrole::text
    END
    FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
    ) AS privilege
    WHERE p.oid = ANY (
      ARRAY(SELECT pg_catalog.to_regprocedure(identity) FROM unnest(board_functions) AS identity)
    )
  ) AS entries
  WHERE grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role');

  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'boards ACL convergence incomplete; direct grants remain for: %', offending;
  END IF;

  FOREACH table_target IN ARRAY board_tables LOOP
    SELECT count(*)
    INTO actual_count
    FROM pg_catalog.pg_class AS relation_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(relation_record.relacl, pg_catalog.acldefault('r', relation_record.relowner))
    ) AS privilege
    LEFT JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
    LEFT JOIN pg_catalog.pg_roles AS grantor_role ON grantor_role.oid = privilege.grantor
    WHERE relation_record.oid = pg_catalog.to_regclass('public.' || table_target)
      AND (
        privilege.grantee = 0
        OR (
          grantee_role.rolname IN ('supabase_admin', 'postgres')
          AND privilege.privilege_type IN (
            'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'
          )
        )
        OR (
          grantee_role.rolname = 'sara_app'
          AND privilege.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')
        )
      )
      AND NOT privilege.is_grantable
      AND grantor_role.rolname = 'supabase_admin';
    IF actual_count <> 20 THEN
      RAISE EXCEPTION
        'boards ACL convergence: table public.% does not have the exact 20-entry owner/postgres/sara_app ACL (got %)',
        table_target,
        actual_count;
    END IF;
    SELECT count(*)
    INTO actual_count
    FROM pg_catalog.pg_class AS relation_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(relation_record.relacl, pg_catalog.acldefault('r', relation_record.relowner))
    ) AS privilege
    WHERE relation_record.oid = pg_catalog.to_regclass('public.' || table_target);
    IF actual_count <> 20 THEN
      RAISE EXCEPTION
        'boards ACL convergence: table public.% has an unexpected extra ACL entry',
        table_target;
    END IF;
  END LOOP;

  FOREACH function_target IN ARRAY board_functions LOOP
    SELECT count(*)
    INTO actual_count
    FROM pg_catalog.pg_proc AS routine_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(routine_record.proacl, pg_catalog.acldefault('f', routine_record.proowner))
    ) AS privilege
    JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
    JOIN pg_catalog.pg_roles AS grantor_role ON grantor_role.oid = privilege.grantor
    WHERE routine_record.oid = pg_catalog.to_regprocedure(function_target)
      AND grantee_role.rolname IN ('supabase_admin', 'postgres', 'sara_app')
      AND privilege.privilege_type = 'EXECUTE'
      AND NOT privilege.is_grantable
      AND grantor_role.rolname = 'supabase_admin';
    IF actual_count <> 3 THEN
      RAISE EXCEPTION
        'boards ACL convergence: function % does not have the exact owner/postgres/sara_app EXECUTE ACL',
        function_target;
    END IF;
    SELECT count(*)
    INTO actual_count
    FROM pg_catalog.pg_proc AS routine_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(routine_record.proacl, pg_catalog.acldefault('f', routine_record.proowner))
    ) AS privilege
    WHERE routine_record.oid = pg_catalog.to_regprocedure(function_target);
    IF actual_count <> 3 THEN
      RAISE EXCEPTION
        'boards ACL convergence: function % has an unexpected extra ACL entry',
        function_target;
    END IF;
  END LOOP;
END
$boards_acl_convergence_postcondition$;
-- phase: step-exit; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

-- ============================================================
-- step: security-runtime-boundary-v1
-- source: database/cutover/schema-v1/sources (measured Core-only runtime security convergence)
-- sha256: f99b878f823bd49ba65186532d298b7f7fec3970b1171b9e6814d3cb03c87c75
-- source authority: direct:supabase_admin
-- owner transition: none
-- ============================================================
-- phase: source; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
-- Close the measured gap between the adopted database and the Schema-V1
-- Core-only runtime boundary. This step changes only ACL/RLS metadata. It is
-- catalog-derived for pageinspect so every extension-owned overload is
-- covered, including overloads added by the pinned extension version.

DO $schema_v1_runtime_boundary_precondition$
DECLARE
  actual_count INTEGER;
  offender TEXT;
BEGIN
  IF session_user <> current_user
    OR current_user <> 'supabase_admin'
    OR NOT (SELECT role_record.rolsuper
            FROM pg_catalog.pg_roles AS role_record
            WHERE role_record.rolname = current_user)
  THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence requires direct supabase_admin';
  END IF;

  SELECT count(*)
  INTO actual_count
  FROM pg_catalog.pg_extension AS extension_record
  JOIN pg_catalog.pg_namespace AS extension_namespace
    ON extension_namespace.oid = extension_record.extnamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = extension_record.extowner
  WHERE extension_record.extname = 'pageinspect'
    AND extension_namespace.nspname = 'public'
    AND owner_role.rolname = 'supabase_admin';
  IF actual_count <> 1 THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence requires pageinspect in public owned by supabase_admin';
  END IF;

  SELECT count(*)
  INTO actual_count
  FROM pg_catalog.pg_proc AS routine_record
  JOIN pg_catalog.pg_depend AS dependency_record
    ON dependency_record.classid = 'pg_catalog.pg_proc'::regclass
   AND dependency_record.objid = routine_record.oid
   AND dependency_record.refclassid = 'pg_catalog.pg_extension'::regclass
   AND dependency_record.deptype = 'e'
  JOIN pg_catalog.pg_extension AS extension_record
    ON extension_record.oid = dependency_record.refobjid
  WHERE extension_record.extname = 'pageinspect';
  IF actual_count <> 31 THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence found % pageinspect routines, expected 31',
      actual_count;
  END IF;

  SELECT pg_catalog.string_agg(
    routine_record.oid::regprocedure::TEXT,
    ', ' ORDER BY routine_record.oid::regprocedure::TEXT
  )
  INTO offender
  FROM pg_catalog.pg_proc AS routine_record
  JOIN pg_catalog.pg_depend AS dependency_record
    ON dependency_record.classid = 'pg_catalog.pg_proc'::regclass
   AND dependency_record.objid = routine_record.oid
   AND dependency_record.refclassid = 'pg_catalog.pg_extension'::regclass
   AND dependency_record.deptype = 'e'
  JOIN pg_catalog.pg_extension AS extension_record
    ON extension_record.oid = dependency_record.refobjid
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = routine_record.proowner
  WHERE extension_record.extname = 'pageinspect'
    AND owner_role.rolname <> 'supabase_admin';
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence found pageinspect routines with unexpected owners: %',
      offender;
  END IF;

  WITH expected_relation(relation_name, relation_kind, owner_name) AS (
    VALUES
      ('atomic_unit_memory_promotion_link', 'r'::"char", 'supabase_admin'),
      ('brd_apply_20260907_audit', 'r'::"char", 'supabase_admin'),
      ('contact', 'v'::"char", 'postgres'),
      ('contact_email_import_candidate', 'r'::"char", 'postgres'),
      ('evidence_research_event', 'r'::"char", 'postgres'),
      ('evidence_research_run', 'r'::"char", 'sara_migration_admin'),
      ('runtime_instance_heartbeat', 'r'::"char", 'postgres')
  )
  SELECT pg_catalog.string_agg(expected_relation.relation_name, ', '
    ORDER BY expected_relation.relation_name)
  INTO offender
  FROM expected_relation
  LEFT JOIN pg_catalog.pg_class AS relation_record
    ON relation_record.oid = pg_catalog.to_regclass(
      'public.' || expected_relation.relation_name
    )
  LEFT JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = relation_record.relowner
  WHERE relation_record.oid IS NULL
    OR relation_record.relkind <> expected_relation.relation_kind
    OR owner_role.rolname IS DISTINCT FROM expected_relation.owner_name;
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence relation prerequisite differs: %',
      offender;
  END IF;
END
$schema_v1_runtime_boundary_precondition$;

REVOKE ALL PRIVILEGES ON SCHEMA public FROM PUBLIC;
REVOKE sara_migration_admin, sara_rls_definer, sara_migration_executor
  FROM supabase_admin;

DO $schema_v1_revoke_pageinspect_runtime$
DECLARE
  routine_record RECORD;
BEGIN
  FOR routine_record IN
    SELECT procedure_record.oid::regprocedure AS signature
    FROM pg_catalog.pg_proc AS procedure_record
    JOIN pg_catalog.pg_depend AS dependency_record
      ON dependency_record.classid = 'pg_catalog.pg_proc'::regclass
     AND dependency_record.objid = procedure_record.oid
     AND dependency_record.refclassid = 'pg_catalog.pg_extension'::regclass
     AND dependency_record.deptype = 'e'
    JOIN pg_catalog.pg_extension AS extension_record
      ON extension_record.oid = dependency_record.refobjid
    WHERE extension_record.extname = 'pageinspect'
    ORDER BY procedure_record.oid::regprocedure::TEXT
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL PRIVILEGES ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role, sara_app',
      routine_record.signature
    );
    -- sara_migration_admin previously inherited EXECUTE through PUBLIC. Keep
    -- that authority explicitly while removing the runtime/browser path.
    EXECUTE pg_catalog.format(
      'GRANT EXECUTE ON FUNCTION %s TO sara_migration_admin',
      routine_record.signature
    );
  END LOOP;
END
$schema_v1_revoke_pageinspect_runtime$;

DO $schema_v1_revoke_browser_relations$
DECLARE
  relation_name TEXT;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY[
    'atomic_unit_memory_promotion_link',
    'brd_apply_20260907_audit',
    'contact',
    'contact_email_import_candidate',
    'evidence_research_event',
    'evidence_research_run',
    'runtime_instance_heartbeat'
  ] LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL PRIVILEGES ON TABLE public.%I FROM PUBLIC, anon, authenticated',
      relation_name
    );
  END LOOP;

  FOREACH relation_name IN ARRAY ARRAY[
    'atomic_unit_memory_promotion_link',
    'brd_apply_20260907_audit',
    'contact_email_import_candidate',
    'evidence_research_event',
    'evidence_research_run'
  ] LOOP
    EXECUTE pg_catalog.format(
      'ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',
      relation_name
    );
    EXECUTE pg_catalog.format(
      'ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',
      relation_name
    );
  END LOOP;
END
$schema_v1_revoke_browser_relations$;

DO $schema_v1_runtime_boundary_postcondition$
DECLARE
  actual_count INTEGER;
  offender TEXT;
BEGIN
  IF pg_catalog.has_schema_privilege('public', 'public', 'USAGE')
    OR pg_catalog.has_schema_privilege('public', 'public', 'CREATE')
  THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence left PUBLIC access on schema public';
  END IF;

  SELECT count(*)
  INTO actual_count
  FROM pg_catalog.pg_auth_members AS membership
  JOIN pg_catalog.pg_roles AS granted_role ON granted_role.oid = membership.roleid
  JOIN pg_catalog.pg_roles AS member_role ON member_role.oid = membership.member
  WHERE member_role.rolname = 'supabase_admin'
    AND granted_role.rolname IN (
      'sara_migration_admin', 'sara_migration_executor', 'sara_rls_definer'
    );
  IF actual_count <> 0 THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence left administrator self-membership';
  END IF;

  SELECT count(*)
  INTO actual_count
  FROM pg_catalog.pg_proc AS routine_record
  JOIN pg_catalog.pg_depend AS dependency_record
    ON dependency_record.classid = 'pg_catalog.pg_proc'::regclass
   AND dependency_record.objid = routine_record.oid
   AND dependency_record.refclassid = 'pg_catalog.pg_extension'::regclass
   AND dependency_record.deptype = 'e'
  JOIN pg_catalog.pg_extension AS extension_record
    ON extension_record.oid = dependency_record.refobjid
  WHERE extension_record.extname = 'pageinspect'
    AND (
      pg_catalog.has_function_privilege('anon', routine_record.oid, 'EXECUTE')
      OR pg_catalog.has_function_privilege(
        'authenticated', routine_record.oid, 'EXECUTE'
      )
      OR pg_catalog.has_function_privilege(
        'service_role', routine_record.oid, 'EXECUTE'
      )
      OR pg_catalog.has_function_privilege('sara_app', routine_record.oid, 'EXECUTE')
      OR NOT pg_catalog.has_function_privilege(
        'sara_migration_admin', routine_record.oid, 'EXECUTE'
      )
      OR NOT pg_catalog.has_function_privilege(
        'supabase_admin', routine_record.oid, 'EXECUTE'
      )
    );
  IF actual_count <> 0 THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence left % pageinspect EXECUTE violations',
      actual_count;
  END IF;

  SELECT count(*)
  INTO actual_count
  FROM pg_catalog.pg_proc AS routine_record
  JOIN pg_catalog.pg_depend AS dependency_record
    ON dependency_record.classid = 'pg_catalog.pg_proc'::regclass
   AND dependency_record.objid = routine_record.oid
   AND dependency_record.refclassid = 'pg_catalog.pg_extension'::regclass
   AND dependency_record.deptype = 'e'
  JOIN pg_catalog.pg_extension AS extension_record
    ON extension_record.oid = dependency_record.refobjid
  CROSS JOIN LATERAL pg_catalog.aclexplode(
    COALESCE(
      routine_record.proacl,
      pg_catalog.acldefault('f', routine_record.proowner)
    )
  ) AS privilege
  LEFT JOIN pg_catalog.pg_roles AS grantee_role
    ON grantee_role.oid = privilege.grantee
  LEFT JOIN pg_catalog.pg_roles AS grantor_role
    ON grantor_role.oid = privilege.grantor
  WHERE extension_record.extname = 'pageinspect'
    AND (
      privilege.grantee = 0
      OR grantee_role.rolname NOT IN (
        'supabase_admin', 'postgres', 'sara_migration_admin'
      )
      OR privilege.privilege_type <> 'EXECUTE'
      OR privilege.is_grantable
      OR grantor_role.rolname <> 'supabase_admin'
    );
  IF actual_count <> 0 OR (
    SELECT count(*)
    FROM pg_catalog.pg_proc AS routine_record
    JOIN pg_catalog.pg_depend AS dependency_record
      ON dependency_record.classid = 'pg_catalog.pg_proc'::regclass
     AND dependency_record.objid = routine_record.oid
     AND dependency_record.refclassid = 'pg_catalog.pg_extension'::regclass
     AND dependency_record.deptype = 'e'
    JOIN pg_catalog.pg_extension AS extension_record
      ON extension_record.oid = dependency_record.refobjid
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(
        routine_record.proacl,
        pg_catalog.acldefault('f', routine_record.proowner)
      )
    ) AS privilege
    WHERE extension_record.extname = 'pageinspect'
  ) <> 93 THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence produced an unexpected pageinspect ACL';
  END IF;

  WITH target_relation(relation_name) AS (
    VALUES
      ('atomic_unit_memory_promotion_link'),
      ('brd_apply_20260907_audit'),
      ('contact'),
      ('contact_email_import_candidate'),
      ('evidence_research_event'),
      ('evidence_research_run'),
      ('runtime_instance_heartbeat')
  )
  SELECT pg_catalog.string_agg(target_relation.relation_name, ', '
    ORDER BY target_relation.relation_name)
  INTO offender
  FROM target_relation
  JOIN pg_catalog.pg_class AS relation_record
    ON relation_record.oid = pg_catalog.to_regclass(
      'public.' || target_relation.relation_name
    )
  WHERE pg_catalog.has_table_privilege(
      'anon', relation_record.oid,
      'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN'
    )
    OR pg_catalog.has_table_privilege(
      'authenticated', relation_record.oid,
      'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN'
    )
    OR EXISTS (
      SELECT 1
      FROM pg_catalog.aclexplode(
        COALESCE(
          relation_record.relacl,
          pg_catalog.acldefault('r', relation_record.relowner)
        )
      ) AS privilege
      WHERE privilege.grantee = 0
    );
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence left browser relation access: %',
      offender;
  END IF;

  WITH forced_relation(relation_name) AS (
    VALUES
      ('atomic_unit_memory_promotion_link'),
      ('brd_apply_20260907_audit'),
      ('contact_email_import_candidate'),
      ('evidence_research_event'),
      ('evidence_research_run')
  )
  SELECT pg_catalog.string_agg(forced_relation.relation_name, ', '
    ORDER BY forced_relation.relation_name)
  INTO offender
  FROM forced_relation
  JOIN pg_catalog.pg_class AS relation_record
    ON relation_record.oid = pg_catalog.to_regclass(
      'public.' || forced_relation.relation_name
    )
  WHERE NOT relation_record.relrowsecurity
    OR NOT relation_record.relforcerowsecurity;
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence did not force tenant RLS: %',
      offender;
  END IF;

  WITH expected_acl(relation_name, grantee_name, privileges) AS (
    VALUES
      ('atomic_unit_memory_promotion_link', 'postgres',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('atomic_unit_memory_promotion_link', 'sara_app', ARRAY['INSERT','SELECT']::TEXT[]),
      ('atomic_unit_memory_promotion_link', 'service_role',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('atomic_unit_memory_promotion_link', 'supabase_admin',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('brd_apply_20260907_audit', 'postgres',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('brd_apply_20260907_audit', 'supabase_admin',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('contact', 'postgres',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('contact', 'sara_app', ARRAY['DELETE','INSERT','SELECT','UPDATE']::TEXT[]),
      ('contact', 'service_role',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('contact_email_import_candidate', 'postgres',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('contact_email_import_candidate', 'sara_app',
       ARRAY['DELETE','INSERT','SELECT','UPDATE']::TEXT[]),
      ('contact_email_import_candidate', 'service_role',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('evidence_research_event', 'postgres',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('evidence_research_event', 'sara_app', ARRAY['DELETE','INSERT','SELECT','UPDATE']::TEXT[]),
      ('evidence_research_event', 'service_role',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('evidence_research_run', 'sara_app', ARRAY['DELETE','INSERT','SELECT','UPDATE']::TEXT[]),
      ('evidence_research_run', 'sara_migration_admin',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('evidence_research_run', 'service_role',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('runtime_instance_heartbeat', 'postgres',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('runtime_instance_heartbeat', 'sara_app', ARRAY['DELETE','INSERT','SELECT','UPDATE']::TEXT[]),
      ('runtime_instance_heartbeat', 'service_role',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[])
  ), actual_acl AS (
    SELECT relation_record.relname AS relation_name,
           grantee_role.rolname AS grantee_name,
           pg_catalog.array_agg(privilege.privilege_type
             ORDER BY privilege.privilege_type) AS privileges,
           pg_catalog.bool_or(privilege.is_grantable) AS has_grant_option,
           pg_catalog.bool_and(grantor_role.rolname = owner_role.rolname) AS owner_granted
    FROM pg_catalog.pg_class AS relation_record
    JOIN pg_catalog.pg_namespace AS relation_namespace
      ON relation_namespace.oid = relation_record.relnamespace
    JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = relation_record.relowner
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(
        relation_record.relacl,
        pg_catalog.acldefault('r', relation_record.relowner)
      )
    ) AS privilege
    JOIN pg_catalog.pg_roles AS grantee_role
      ON grantee_role.oid = privilege.grantee
    JOIN pg_catalog.pg_roles AS grantor_role
      ON grantor_role.oid = privilege.grantor
    WHERE relation_namespace.nspname = 'public'
      AND relation_record.relname IN (
        'atomic_unit_memory_promotion_link', 'brd_apply_20260907_audit',
        'contact', 'contact_email_import_candidate', 'evidence_research_event',
        'evidence_research_run', 'runtime_instance_heartbeat'
      )
    GROUP BY relation_record.relname, grantee_role.rolname
  )
  SELECT pg_catalog.string_agg(
    COALESCE(expected_acl.relation_name, actual_acl.relation_name) || ':' ||
      COALESCE(expected_acl.grantee_name, actual_acl.grantee_name),
    ', ' ORDER BY COALESCE(expected_acl.relation_name, actual_acl.relation_name),
      COALESCE(expected_acl.grantee_name, actual_acl.grantee_name)
  )
  INTO offender
  FROM expected_acl
  FULL JOIN actual_acl USING (relation_name, grantee_name)
  WHERE expected_acl.privileges IS DISTINCT FROM actual_acl.privileges
    OR actual_acl.has_grant_option IS DISTINCT FROM FALSE
    OR actual_acl.owner_granted IS DISTINCT FROM TRUE;
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence changed required relation ACLs: %',
      offender;
  END IF;
END
$schema_v1_runtime_boundary_postcondition$;
-- phase: step-exit; authority: direct:supabase_admin
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

RESET ROLE;
COMMIT;
