-- 24.2 (R-042, TD-017): create_monthly_partition(text, date) is SECURITY DEFINER and, in the Schema V1
-- baseline, executable by anon and authenticated (PostgREST /rest/v1/rpc). Only sara_app (the Core's
-- log maintenance) and service_role need EXECUTE.
--
-- Why this file can only revoke when the migration role OWNS the function: the baseline leaves the function
-- with `postgres`, a role Flyway's sara_migration_admin does not belong to, so REVOKE fails with 42501
-- (measured: commit 50da186ad, swap 314). The ownership step is therefore not in this file. It is cluster
-- convergence in scripts/db-v1/cli.mjs (convergeCreateMonthlyPartitionAccess), the same shape as
-- convergeContactViewOwnership: `fresh` and `adopt-v1` connect as an administrator and run
--   ALTER FUNCTION public.create_monthly_partition(text, date) OWNER TO sara_migration_admin;
-- `migrate` (sara_migration_executor) refuses before Flyway starts and names that statement, so an
-- administrator runs it once per existing database. The parents of all four log families are already owned
-- by sara_migration_admin, so the function keeps everything it needs.
--
-- A database where the grants were already removed by hand (Demo, 2026-10-24 17:41Z) needs no ownership
-- change: the DO block skips the REVOKE and only verifies. Idempotent. EXECUTE for sara_app and
-- service_role is not touched (ALTER FUNCTION OWNER keeps the ACL entries and re-attributes the grantor).
SET LOCAL lock_timeout = '2s';

DO $migration$
DECLARE
  target_function CONSTANT pg_catalog.regprocedure :=
    'public.create_monthly_partition(text,date)'::pg_catalog.regprocedure;
  exposed_count integer;
  unexpected_count integer;
BEGIN
  SELECT pg_catalog.count(*)
    INTO exposed_count
    FROM pg_catalog.pg_proc AS routine_record
   CROSS JOIN LATERAL pg_catalog.aclexplode(
           COALESCE(routine_record.proacl, pg_catalog.acldefault('f', routine_record.proowner))
         ) AS privilege
   WHERE routine_record.oid = target_function
     AND privilege.privilege_type = 'EXECUTE'
     AND (
       privilege.grantee = 0
       OR privilege.grantee IN (
         SELECT role_record.oid
           FROM pg_catalog.pg_roles AS role_record
          WHERE role_record.rolname IN ('anon', 'authenticated')
       )
     );

  IF exposed_count > 0 THEN
    REVOKE EXECUTE ON FUNCTION public.create_monthly_partition(text, date) FROM PUBLIC, anon, authenticated;
  END IF;

  SELECT pg_catalog.count(*)
    INTO unexpected_count
    FROM pg_catalog.pg_proc AS routine_record
   CROSS JOIN LATERAL pg_catalog.aclexplode(
           COALESCE(routine_record.proacl, pg_catalog.acldefault('f', routine_record.proowner))
         ) AS privilege
    LEFT JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
   WHERE routine_record.oid = target_function
     AND (
       privilege.grantee = 0
       OR (
         privilege.grantee <> routine_record.proowner
         AND grantee_role.rolname NOT IN ('sara_app', 'service_role')
       )
     );

  IF unexpected_count <> 0 THEN
    RAISE EXCEPTION 'create_monthly_partition still has EXECUTE for PUBLIC or a role other than owner, sara_app, service_role (% entries)', unexpected_count;
  END IF;
  IF NOT pg_catalog.has_function_privilege('sara_app', target_function, 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('service_role', target_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'create_monthly_partition lost EXECUTE for sara_app or service_role';
  END IF;
END
$migration$;
