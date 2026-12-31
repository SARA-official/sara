-- 20.4 (R-049, U-11 part 2): the tenant-context functions only read current_setting() and are labelled
-- PARALLEL UNSAFE (the default) in the catalog. Labelled PARALLEL SAFE, a scan under RLS may be planned as a
-- Gather / Parallel Seq Scan. Body, owner, volatility (STABLE), SECURITY INVOKER and ACL are untouched: this
-- statement changes pg_proc.proparallel only. Reversible with ALTER FUNCTION ... PARALLEL UNSAFE.
-- app_current_tenant_role() is not in the plan's list of four but is the same one-line current_setting reader.
-- Isolated proof: scripts/test-db/prove-app-functions-parallel-safe.ts
SET LOCAL lock_timeout = '2s';

ALTER FUNCTION public.app_can_access_tenant(uuid) PARALLEL SAFE;
ALTER FUNCTION public.app_current_tenant_id() PARALLEL SAFE;
ALTER FUNCTION public.app_current_tenant_role() PARALLEL SAFE;
ALTER FUNCTION public.app_current_user_id() PARALLEL SAFE;
ALTER FUNCTION public.app_is_platform_admin() PARALLEL SAFE;

DO $verify$
DECLARE
  unsafe_count integer;
BEGIN
  SELECT count(*) INTO unsafe_count
    FROM pg_catalog.pg_proc p
   WHERE p.oid IN (
     'public.app_can_access_tenant(uuid)'::pg_catalog.regprocedure,
     'public.app_current_tenant_id()'::pg_catalog.regprocedure,
     'public.app_current_tenant_role()'::pg_catalog.regprocedure,
     'public.app_current_user_id()'::pg_catalog.regprocedure,
     'public.app_is_platform_admin()'::pg_catalog.regprocedure
   )
     AND (p.proparallel <> 's' OR p.provolatile <> 's' OR p.prosecdef);
  IF unsafe_count <> 0 THEN
    RAISE EXCEPTION 'app_* functions are not PARALLEL SAFE STABLE SECURITY INVOKER after the migration (% rows)', unsafe_count;
  END IF;
END
$verify$;
