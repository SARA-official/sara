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
