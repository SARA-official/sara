-- 21.71: public.app_current_tenant_id() is an inlinable SQL STABLE function again.
--
-- V20261218033500 made it a plpgsql SECURITY DEFINER function that checks a proof against
-- public.tenant_context_proof_key. The key is not deposited and will not be (technical debt TD-103), so the
-- function only returned the GUC, but plpgsql + SECURITY DEFINER + SET search_path cannot be inlined: Demo
-- measured 651,131,115 calls / 15,420 s function time (+686,229 calls, +16.1 s per minute) on 18.12.2026.
-- Owner decision, decided 18.12.2026 09:14 Vienna: "Mandantenschutz" - technische Schuld schreiben, maximale
-- Performance jetzt.
--
-- This restores exactly the pre-S13 definition (body, LANGUAGE sql, STABLE, PARALLEL SAFE, SECURITY INVOKER,
-- no proconfig). CREATE OR REPLACE keeps owner (sara_migration_admin) and ACL unchanged. LEAKPROOF is not set:
-- only a superuser may, and Flyway runs as sara_migration_admin. Unchanged: the S13 policies with their
-- (SELECT ...) wrapping, tenant_context_proof_key, tenant_context_pad, issue_tenant_context_proof.
SET LOCAL search_path = public, pg_catalog;

CREATE OR REPLACE FUNCTION public.app_current_tenant_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE AS $function$
  SELECT NULLIF(current_setting('app.tenant_id', true), '')::UUID
$function$;

DO $verify$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = 'public.app_current_tenant_id()'::pg_catalog.regprocedure
       AND l.lanname = 'sql' AND NOT p.prosecdef AND p.proconfig IS NULL
       AND p.provolatile = 's' AND p.proparallel = 's'
  ) THEN
    RAISE EXCEPTION '21.71: app_current_tenant_id() is not an inlinable SQL STABLE SECURITY INVOKER function';
  END IF;
END
$verify$;
