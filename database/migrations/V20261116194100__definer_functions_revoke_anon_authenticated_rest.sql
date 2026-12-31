-- 24.2 S1: close the four remaining anon/authenticated SECURITY DEFINER grants from the
-- Schema V1 baseline and contact projection migration. Core calls the three non-trigger functions
-- as sara_app; trigger invocation does not require the firing role's EXECUTE on the trigger function.
-- Keep every owner and all other grants, including sara_app and service_role, unchanged.
--
-- Follow V20261025000500: skip already-closed functions, revoke as owner when possible, otherwise
-- name the exact administrator statement and abort. scripts/db-v1 converges these same grants as
-- admin in fresh/adopt-v1 before Flyway; migrate names any administrator statements still needed.
-- On Demo the maintainer first revokes atomic_unit_projection_lock_heads_v1 and
-- lookup_open_tenant_invitation_by_token as admin. No ownership transition is permitted.
SET LOCAL lock_timeout = '2s';

DO $migration$
DECLARE
  target pg_catalog.regprocedure;
  target_name text;
  exposed boolean;
BEGIN
  FOREACH target_name IN ARRAY ARRAY[
    'public.contact_overview_projection_invalidate_v1(uuid,uuid,uuid,boolean)',
    'public.atomic_unit_compatibility_record_fence_v2()',
    'public.atomic_unit_projection_lock_heads_v1(uuid,uuid,uuid)',
    'public.lookup_open_tenant_invitation_by_token(text)'
  ]
  LOOP
    target := target_name::pg_catalog.regprocedure;

    SELECT EXISTS (
      SELECT 1
        FROM pg_catalog.pg_proc AS routine_record
       CROSS JOIN LATERAL pg_catalog.aclexplode(
               COALESCE(routine_record.proacl, pg_catalog.acldefault('f', routine_record.proowner))
             ) AS privilege
        LEFT JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
       WHERE routine_record.oid = target
         AND privilege.privilege_type = 'EXECUTE'
         AND (privilege.grantee = 0 OR grantee_role.rolname IN ('anon', 'authenticated'))
    ) INTO exposed;

    IF exposed THEN
      IF NOT EXISTS (
        SELECT 1
          FROM pg_catalog.pg_proc AS routine_record
         WHERE routine_record.oid = target
           AND pg_catalog.pg_has_role(current_user, routine_record.proowner, 'USAGE')
      ) THEN
        RAISE EXCEPTION '% still grants EXECUTE to PUBLIC, anon or authenticated and % cannot act as its owner; an administrator runs once: REVOKE EXECUTE ON FUNCTION % FROM PUBLIC, anon, authenticated;',
          target_name, current_user, target_name
          USING ERRCODE = '42501';
      END IF;
      EXECUTE pg_catalog.format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', target);
    END IF;

    IF pg_catalog.has_function_privilege('anon', target, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', target, 'EXECUTE')
       OR EXISTS (
         SELECT 1
           FROM pg_catalog.pg_proc AS routine_record
          CROSS JOIN LATERAL pg_catalog.aclexplode(
                  COALESCE(routine_record.proacl, pg_catalog.acldefault('f', routine_record.proowner))
                ) AS privilege
          WHERE routine_record.oid = target
            AND privilege.grantee = 0
            AND privilege.privilege_type = 'EXECUTE'
       ) THEN
      RAISE EXCEPTION '% still has EXECUTE for PUBLIC, anon or authenticated', target_name;
    END IF;
  END LOOP;

  FOREACH target_name IN ARRAY ARRAY[
    'public.contact_overview_projection_invalidate_v1(uuid,uuid,uuid,boolean)',
    'public.atomic_unit_projection_lock_heads_v1(uuid,uuid,uuid)',
    'public.lookup_open_tenant_invitation_by_token(text)'
  ]
  LOOP
    IF NOT pg_catalog.has_function_privilege('sara_app', target_name, 'EXECUTE') THEN
      RAISE EXCEPTION '% lost EXECUTE for sara_app', target_name;
    END IF;
  END LOOP;
END
$migration$;
