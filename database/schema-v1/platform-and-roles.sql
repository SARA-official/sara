-- Canonical SARA Schema V1 platform and governed-role prerequisites.
--
-- Fresh-install only. The pinned Supabase PostgreSQL image owns auth, storage,
-- extensions, and platform roles. This component verifies that boundary and
-- creates only SARA's three governed migration roles plus the credential-free
-- runtime role shape required by the exported schema. Runtime credentials are
-- provisioned and rotated outside this package.

\set ON_ERROR_STOP on

BEGIN;

SET LOCAL search_path = pg_catalog;
SET LOCAL check_function_bodies = on;
SET LOCAL row_security = on;

DO $sara_schema_v1_platform_prerequisites$
DECLARE
  missing_items TEXT[];
BEGIN
  IF session_user <> current_user THEN
    RAISE EXCEPTION
      'Schema V1 platform bootstrap requires a direct administrator session';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_roles AS caller
    WHERE caller.rolname = current_user
      AND caller.rolsuper
  ) THEN
    RAISE EXCEPTION
      'Schema V1 platform bootstrap requires a superuser, got %',
      current_user
      USING ERRCODE = '42501';
  END IF;

  IF pg_catalog.to_regnamespace('public') IS NOT NULL THEN
    RAISE EXCEPTION
      'Schema V1 fresh install refused: public already exists'
      USING ERRCODE = '55000';
  END IF;

  SELECT pg_catalog.array_agg(required_schema ORDER BY required_schema)
  INTO missing_items
  FROM pg_catalog.unnest(ARRAY['auth', 'extensions', 'storage'])
    AS required(required_schema)
  WHERE pg_catalog.to_regnamespace(required_schema) IS NULL;

  IF missing_items IS NOT NULL THEN
    RAISE EXCEPTION
      'Schema V1 platform schemas are missing: %',
      pg_catalog.array_to_string(missing_items, ', ')
      USING ERRCODE = '3F000';
  END IF;

  SELECT pg_catalog.array_agg(required_relation ORDER BY required_relation)
  INTO missing_items
  FROM pg_catalog.unnest(ARRAY[
    'auth.identities',
    'auth.users',
    'storage.buckets',
    'storage.objects'
  ]) AS required(required_relation)
  WHERE pg_catalog.to_regclass(required_relation) IS NULL;

  IF missing_items IS NOT NULL THEN
    RAISE EXCEPTION
      'Schema V1 platform relations are missing: %',
      pg_catalog.array_to_string(missing_items, ', ')
      USING ERRCODE = '42P01';
  END IF;

  SELECT pg_catalog.array_agg(required_function ORDER BY required_function)
  INTO missing_items
  FROM pg_catalog.unnest(ARRAY['auth.jwt()', 'auth.role()', 'auth.uid()'])
    AS required(required_function)
  WHERE pg_catalog.to_regprocedure(required_function) IS NULL;

  IF missing_items IS NOT NULL THEN
    RAISE EXCEPTION
      'Schema V1 platform auth helpers are missing: %',
      pg_catalog.array_to_string(missing_items, ', ')
      USING ERRCODE = '42883';
  END IF;

  SELECT pg_catalog.array_agg(required_role ORDER BY required_role)
  INTO missing_items
  FROM pg_catalog.unnest(ARRAY[
    'anon',
    'authenticated',
    'postgres',
    'service_role',
    'supabase_admin',
    'supabase_auth_admin'
  ]) AS required(required_role)
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_roles AS role_record
    WHERE role_record.rolname = required_role
  );

  IF missing_items IS NOT NULL THEN
    RAISE EXCEPTION
      'Schema V1 platform roles are missing: %',
      pg_catalog.array_to_string(missing_items, ', ')
      USING ERRCODE = '42704';
  END IF;

  SELECT pg_catalog.array_agg(required_extension ORDER BY required_extension)
  INTO missing_items
  FROM pg_catalog.unnest(ARRAY[
    'btree_gist',
    'pageinspect',
    'pgcrypto',
    'unaccent',
    'uuid-ossp',
    'vector'
  ]) AS required(required_extension)
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_available_extensions AS available_extension
    WHERE available_extension.name = required_extension
      AND available_extension.default_version IS NOT NULL
  );

  IF missing_items IS NOT NULL THEN
    RAISE EXCEPTION
      'Schema V1 required extension packages are unavailable: %',
      pg_catalog.array_to_string(missing_items, ', ')
      USING ERRCODE = '0A000';
  END IF;

  SELECT pg_catalog.array_agg(required_extension ORDER BY required_extension)
  INTO missing_items
  FROM pg_catalog.unnest(ARRAY['btree_gist', 'pgcrypto', 'uuid-ossp'])
    AS required(required_extension)
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_extension AS installed_extension
    JOIN pg_catalog.pg_namespace AS install_schema
      ON install_schema.oid = installed_extension.extnamespace
    WHERE installed_extension.extname = required_extension
      AND install_schema.nspname = 'extensions'
  );

  IF missing_items IS NOT NULL THEN
    RAISE EXCEPTION
      'Schema V1 required platform extensions are missing or misplaced: %',
      pg_catalog.array_to_string(missing_items, ', ')
      USING ERRCODE = '0A000';
  END IF;
END
$sara_schema_v1_platform_prerequisites$;

DO $sara_schema_v1_roles$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'sara_migration_admin'
  ) THEN
    CREATE ROLE sara_migration_admin
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION;
  ELSE
    ALTER ROLE sara_migration_admin
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'sara_rls_definer'
  ) THEN
    CREATE ROLE sara_rls_definer
      NOLOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION;
  ELSE
    ALTER ROLE sara_rls_definer
      NOLOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'sara_migration_executor'
  ) THEN
    CREATE ROLE sara_migration_executor
      LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION PASSWORD NULL VALID UNTIL 'infinity';
  ELSE
    ALTER ROLE sara_migration_executor
      LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'sara_app'
  ) THEN
    CREATE ROLE sara_app
      LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION PASSWORD NULL VALID UNTIL 'infinity';
  ELSE
    ALTER ROLE sara_app
      LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION;
  END IF;
END
$sara_schema_v1_roles$;

ALTER ROLE sara_migration_admin RESET ALL;
ALTER ROLE sara_rls_definer RESET ALL;
ALTER ROLE sara_migration_executor RESET ALL;

DO $sara_schema_v1_reset_database_role_settings$
DECLARE
  role_name TEXT;
BEGIN
  FOREACH role_name IN ARRAY ARRAY[
    'sara_migration_admin',
    'sara_rls_definer',
    'sara_migration_executor'
  ] LOOP
    EXECUTE pg_catalog.format(
      'ALTER ROLE %I IN DATABASE %I RESET ALL',
      role_name,
      pg_catalog.current_database()
    );
  END LOOP;
END
$sara_schema_v1_reset_database_role_settings$;

REVOKE sara_migration_admin FROM sara_migration_executor;
REVOKE sara_rls_definer FROM sara_migration_executor;
-- PostgreSQL may grant the creating CREATEROLE administrator membership in a
-- freshly-created role. The direct superuser does not need that persistent
-- membership, and Upgrade must converge with Fresh regardless of role age.
REVOKE sara_migration_admin, sara_rls_definer, sara_migration_executor
  FROM supabase_admin;
GRANT sara_migration_admin TO sara_migration_executor
  WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;
GRANT sara_rls_definer TO sara_migration_executor
  WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;

REVOKE sara_migration_admin FROM anon, authenticated, postgres, sara_app, service_role;
REVOKE sara_rls_definer FROM anon, authenticated, postgres, sara_app, service_role;
REVOKE sara_migration_executor FROM anon, authenticated, postgres, sara_app, service_role;

DO $sara_schema_v1_database_connect$
BEGIN
  EXECUTE pg_catalog.format(
    'GRANT CONNECT ON DATABASE %I TO sara_app, sara_migration_executor',
    pg_catalog.current_database()
  );
END
$sara_schema_v1_database_connect$;

COMMIT;
