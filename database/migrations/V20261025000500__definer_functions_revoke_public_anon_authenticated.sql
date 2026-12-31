-- 24.6 (TD-017 pattern, after 24.2): three SECURITY DEFINER functions in the Schema V1 baseline are
-- executable by anon and authenticated (PostgREST /rest/v1/rpc), two of them also by PUBLIC:
--   confirm_invited_auth_user_email(uuid, text, uuid)  boolean  anon + authenticated + service_role + sara_app
--   clear_closed_bootstrap_invitation_secret()         trigger  PUBLIC + service_role + sara_app
--   handle_new_user()                                  trigger  PUBLIC + anon + authenticated + service_role + sara_app
-- The first is the real risk: it flips auth.users.email_confirmed_at. It only checks that an accepted
-- invitation exists for (user, email, tenant), so any caller who knows those three values can mark an
-- address confirmed. Its only caller is the Core's invitation accept (apps/core/src/routes/auth.ts, as
-- sara_app, inside the tenant transaction), so sara_app and service_role keep EXECUTE. The other two return
-- `trigger`, which PostgreSQL refuses to run outside a trigger, so they were never callable over RPC;
-- RPC access is removed anyway. Trigger execution does not check the firing role's EXECUTE (proved in
-- scripts/test-db/prove-definer-functions-rights.ts), and handle_new_user has no trigger attached.
--
-- Unlike 24.2 this file never changes an owner. These functions run as their owner (`postgres`, which
-- carries BYPASSRLS and the auth.* rights); moving them to sara_migration_admin would shrink the privilege
-- they execute with (scripts/db-v1/owner-transition-scope.mjs documents the incident). The baseline leaves
-- `postgres` as owner and grantor, and sara_migration_admin is not a member of it, so REVOKE needs an
-- administrator. scripts/db-v1/cli.mjs (convergeDefinerFunctionAccess) runs it for `fresh` and `adopt-v1`
-- and refuses in `migrate` naming the statement; a live database gets it once, by hand, before the
-- release (Demo: evidence/devmaster/2026-10-25/td-24.6/demo-revoke.sql).
--
-- This file revokes only when the migration role can act as the owner, skips what is already revoked, and
-- raises (naming the statement) when a function is still exposed and it cannot. It then verifies the end
-- state. EXECUTE for sara_app and service_role is not touched. Idempotent.
SET LOCAL lock_timeout = '2s';

DO $migration$
DECLARE
  target pg_catalog.regprocedure;
  target_name text;
  exposed_count integer;
  unexpected_count integer;
BEGIN
  FOREACH target_name IN ARRAY ARRAY[
    'public.confirm_invited_auth_user_email(uuid,text,uuid)',
    'public.clear_closed_bootstrap_invitation_secret()',
    'public.handle_new_user()'
  ]
  LOOP
    target := target_name::pg_catalog.regprocedure;

    SELECT pg_catalog.count(*)
      INTO exposed_count
      FROM pg_catalog.pg_proc AS routine_record
     CROSS JOIN LATERAL pg_catalog.aclexplode(
             COALESCE(routine_record.proacl, pg_catalog.acldefault('f', routine_record.proowner))
           ) AS privilege
     WHERE routine_record.oid = target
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

    SELECT pg_catalog.count(*)
      INTO unexpected_count
      FROM pg_catalog.pg_proc AS routine_record
     CROSS JOIN LATERAL pg_catalog.aclexplode(
             COALESCE(routine_record.proacl, pg_catalog.acldefault('f', routine_record.proowner))
           ) AS privilege
      LEFT JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
     WHERE routine_record.oid = target
       AND (
         privilege.grantee = 0
         OR (
           privilege.grantee <> routine_record.proowner
           AND grantee_role.rolname NOT IN ('sara_app', 'service_role')
         )
       );

    IF unexpected_count <> 0 THEN
      RAISE EXCEPTION '% still has EXECUTE for PUBLIC or a role other than owner, sara_app, service_role (% entries)',
        target_name, unexpected_count;
    END IF;
  END LOOP;

  IF NOT pg_catalog.has_function_privilege('sara_app',
       'public.confirm_invited_auth_user_email(uuid,text,uuid)'::pg_catalog.regprocedure, 'EXECUTE') THEN
    RAISE EXCEPTION 'confirm_invited_auth_user_email lost EXECUTE for sara_app';
  END IF;
END
$migration$;
