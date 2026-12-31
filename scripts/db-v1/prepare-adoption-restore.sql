\set ON_ERROR_STOP on

-- Disposable restore bootstrap only. The wrapper proves the exact database,
-- cluster, container, image, and local test marker before this file executes.
-- These cluster roles must exist before pg_restore can restore object owners
-- and ACLs from the reviewed pre-V1 archive. No credential is provisioned.
BEGIN;
SET LOCAL search_path = pg_catalog;

DO $sara_prepare_adoption_restore_authority$
BEGIN
  IF session_user <> current_user OR NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_roles
    WHERE rolname = current_user AND rolsuper
  ) THEN
    RAISE EXCEPTION
      'Schema V1 adoption restore preparation requires a direct superuser session'
      USING ERRCODE = '42501';
  END IF;
END
$sara_prepare_adoption_restore_authority$;

DO $sara_prepare_adoption_restore_roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'sara_migration_admin') THEN
    CREATE ROLE sara_migration_admin
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION;
  ELSE
    ALTER ROLE sara_migration_admin
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'sara_rls_definer') THEN
    CREATE ROLE sara_rls_definer
      NOLOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION;
  ELSE
    ALTER ROLE sara_rls_definer
      NOLOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'sara_migration_executor') THEN
    CREATE ROLE sara_migration_executor
      LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION PASSWORD NULL VALID UNTIL 'infinity';
  ELSE
    ALTER ROLE sara_migration_executor
      LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION PASSWORD NULL VALID UNTIL 'infinity';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'sara_app') THEN
    CREATE ROLE sara_app
      LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION PASSWORD NULL VALID UNTIL 'infinity';
  ELSE
    ALTER ROLE sara_app
      LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION PASSWORD NULL VALID UNTIL 'infinity';
  END IF;
END
$sara_prepare_adoption_restore_roles$;

ALTER ROLE sara_migration_admin RESET ALL;
ALTER ROLE sara_rls_definer RESET ALL;
ALTER ROLE sara_migration_executor RESET ALL;

REVOKE sara_migration_admin FROM sara_migration_executor;
REVOKE sara_rls_definer FROM sara_migration_executor;
GRANT sara_migration_admin TO sara_migration_executor
  WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;
GRANT sara_rls_definer TO sara_migration_executor
  WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;

REVOKE sara_migration_admin FROM anon, authenticated, postgres, sara_app, service_role;
REVOKE sara_rls_definer FROM anon, authenticated, postgres, sara_app, service_role;
REVOKE sara_migration_executor FROM anon, authenticated, postgres, sara_app, service_role;

DO $sara_prepare_adoption_restore_verify$
DECLARE
  invalid_roles TEXT[];
  invalid_memberships INTEGER;
BEGIN
  SELECT pg_catalog.array_agg(expected.name ORDER BY expected.name)
  INTO invalid_roles
  FROM (
    VALUES
      ('sara_app', TRUE, FALSE),
      ('sara_migration_admin', FALSE, FALSE),
      ('sara_migration_executor', TRUE, FALSE),
      ('sara_rls_definer', FALSE, TRUE)
  ) AS expected(name, can_login, bypass_rls)
  LEFT JOIN pg_catalog.pg_authid AS actual ON actual.rolname = expected.name
  WHERE actual.oid IS NULL
    OR actual.rolcanlogin IS DISTINCT FROM expected.can_login
    OR actual.rolsuper
    OR actual.rolinherit
    OR actual.rolcreaterole
    OR actual.rolcreatedb
    OR actual.rolreplication
    OR actual.rolbypassrls IS DISTINCT FROM expected.bypass_rls
    OR actual.rolconnlimit <> -1
    OR (
      expected.can_login
      AND actual.rolvaliduntil IS DISTINCT FROM 'infinity'::TIMESTAMPTZ
    )
    OR (NOT expected.can_login AND actual.rolvaliduntil IS NOT NULL)
    OR actual.rolpassword IS NOT NULL;

  IF invalid_roles IS NOT NULL THEN
    RAISE EXCEPTION
      'Schema V1 adoption restore role contract mismatch: %',
      pg_catalog.array_to_string(invalid_roles, ', ')
      USING ERRCODE = '42501';
  END IF;

  SELECT count(*)::INTEGER
  INTO invalid_memberships
  FROM pg_catalog.pg_auth_members AS membership
  JOIN pg_catalog.pg_roles AS granted_role ON granted_role.oid = membership.roleid
  JOIN pg_catalog.pg_roles AS member_role ON member_role.oid = membership.member
  WHERE granted_role.rolname IN ('sara_migration_admin', 'sara_rls_definer')
    AND member_role.rolname = 'sara_migration_executor'
    AND NOT (
      membership.admin_option IS FALSE
      AND membership.inherit_option IS FALSE
      AND membership.set_option IS TRUE
    );

  IF invalid_memberships <> 0 OR NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members AS membership
    JOIN pg_catalog.pg_roles AS granted_role ON granted_role.oid = membership.roleid
    JOIN pg_catalog.pg_roles AS member_role ON member_role.oid = membership.member
    WHERE granted_role.rolname = 'sara_migration_admin'
      AND member_role.rolname = 'sara_migration_executor'
  ) OR NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members AS membership
    JOIN pg_catalog.pg_roles AS granted_role ON granted_role.oid = membership.roleid
    JOIN pg_catalog.pg_roles AS member_role ON member_role.oid = membership.member
    WHERE granted_role.rolname = 'sara_rls_definer'
      AND member_role.rolname = 'sara_migration_executor'
  ) THEN
    RAISE EXCEPTION 'Schema V1 adoption restore membership contract mismatch'
      USING ERRCODE = '42501';
  END IF;
END
$sara_prepare_adoption_restore_verify$;

COMMIT;
