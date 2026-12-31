-- SARA fresh-isolated baseline: platform prerequisite assertions.
--
-- Evidence:
-- - DBB-CF-07 in docs/database-baseline/coordinator-contract-freeze-2026-07-23.md
-- - docs/database-baseline/lane-b-platform-security.md
--
-- This component is verification-only. The pinned Supabase PostgreSQL boundary owns auth,
-- storage, extensions, and its platform roles. SARA must neither emulate nor reassign them.
-- The isolated lifecycle proves the server identity and drops only the rehearsal clone's
-- public schema before this component runs.

DO $platform_prerequisites$
DECLARE
  missing_items text[];
BEGIN
  IF to_regnamespace('public') IS NOT NULL THEN
    RAISE EXCEPTION
      'SARA baseline prerequisite refused: public already exists; the fresh-isolated lifecycle must remove only the verified rehearsal clone public schema first'
      USING ERRCODE = '55000';
  END IF;

  SELECT array_agg(required_schema ORDER BY required_schema)
  INTO missing_items
  FROM unnest(ARRAY['auth', 'extensions', 'storage']) AS required(required_schema)
  WHERE to_regnamespace(required_schema) IS NULL;

  IF missing_items IS NOT NULL THEN
    RAISE EXCEPTION
      'SARA baseline prerequisite refused: platform schemas are missing: %',
      array_to_string(missing_items, ', ')
      USING ERRCODE = '3F000';
  END IF;

  SELECT array_agg(required_relation ORDER BY required_relation)
  INTO missing_items
  FROM unnest(
    ARRAY[
      'auth.identities',
      'auth.users',
      'storage.buckets',
      'storage.objects'
    ]
  ) AS required(required_relation)
  WHERE to_regclass(required_relation) IS NULL;

  IF missing_items IS NOT NULL THEN
    RAISE EXCEPTION
      'SARA baseline prerequisite refused: platform relations are missing: %',
      array_to_string(missing_items, ', ')
      USING ERRCODE = '42P01';
  END IF;

  SELECT array_agg(required_function ORDER BY required_function)
  INTO missing_items
  FROM unnest(
    ARRAY[
      'auth.jwt()',
      'auth.role()',
      'auth.uid()'
    ]
  ) AS required(required_function)
  WHERE to_regprocedure(required_function) IS NULL;

  IF missing_items IS NOT NULL THEN
    RAISE EXCEPTION
      'SARA baseline prerequisite refused: platform auth helpers are missing: %',
      array_to_string(missing_items, ', ')
      USING ERRCODE = '42883';
  END IF;

  SELECT array_agg(required_role ORDER BY required_role)
  INTO missing_items
  FROM unnest(
    ARRAY[
      'anon',
      'authenticated',
      'service_role',
      'supabase_admin',
      'supabase_auth_admin'
    ]
  ) AS required(required_role)
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_roles role_record
    WHERE role_record.rolname = required_role
  );

  IF missing_items IS NOT NULL THEN
    RAISE EXCEPTION
      'SARA baseline prerequisite refused: platform roles are missing: %',
      array_to_string(missing_items, ', ')
      USING ERRCODE = '42704';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_roles role_record
    WHERE role_record.rolname = current_user
      AND (role_record.rolsuper OR role_record.rolcreaterole)
  ) THEN
    RAISE EXCEPTION
      'SARA baseline prerequisite refused: executor % cannot establish the controlled migration owner',
      current_user
      USING ERRCODE = '42501';
  END IF;

  SELECT array_agg(required_extension ORDER BY required_extension)
  INTO missing_items
  FROM unnest(
    ARRAY[
      'btree_gist',
      'pgcrypto',
      'unaccent',
      'uuid-ossp',
      'vector'
    ]
  ) AS required(required_extension)
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_available_extensions available_extension
    WHERE available_extension.name = required_extension
      AND available_extension.default_version IS NOT NULL
  );

  IF missing_items IS NOT NULL THEN
    RAISE EXCEPTION
      'SARA baseline prerequisite refused: required extension packages are unavailable: %',
      array_to_string(missing_items, ', ')
      USING ERRCODE = '0A000';
  END IF;

  SELECT array_agg(required_extension ORDER BY required_extension)
  INTO missing_items
  FROM unnest(
    ARRAY[
      'btree_gist',
      'pgcrypto',
      'uuid-ossp'
    ]
  ) AS required(required_extension)
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_extension installed_extension
    JOIN pg_catalog.pg_namespace install_schema
      ON install_schema.oid = installed_extension.extnamespace
    WHERE installed_extension.extname = required_extension
      AND install_schema.nspname = 'extensions'
      AND installed_extension.extversion IS NOT NULL
  );

  IF missing_items IS NOT NULL THEN
    RAISE EXCEPTION
      'SARA baseline prerequisite refused: required platform extensions are not installed in extensions: %',
      array_to_string(missing_items, ', ')
      USING ERRCODE = '0A000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_extension installed_extension
    JOIN pg_catalog.pg_namespace install_schema
      ON install_schema.oid = installed_extension.extnamespace
    WHERE installed_extension.extname IN ('btree_gist', 'pgcrypto', 'uuid-ossp')
      AND install_schema.nspname <> 'extensions'
  ) THEN
    RAISE EXCEPTION
      'SARA baseline prerequisite refused: a platform extension is installed in an unexpected schema'
      USING ERRCODE = '0A000';
  END IF;
END
$platform_prerequisites$;
