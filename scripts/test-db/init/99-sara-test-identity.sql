\set ON_ERROR_STOP on

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sara_app') THEN
    CREATE ROLE sara_app NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_functions_admin') THEN
    CREATE ROLE supabase_functions_admin
      LOGIN
      NOSUPERUSER
      NOBYPASSRLS
      NOCREATEDB
      CREATEROLE
      NOINHERIT
      NOREPLICATION;
  ELSE
    ALTER ROLE supabase_functions_admin
      LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB CREATEROLE
      NOINHERIT NOREPLICATION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_realtime_admin') THEN
    CREATE ROLE supabase_realtime_admin
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION;
  ELSE
    ALTER ROLE supabase_realtime_admin
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION;
  END IF;
END
$$;

-- Docker invokes this mounted file before the pinned image's built-in platform initialization.
-- The first invocation establishes only schemas so the built-in Auth migration remains the owner
-- of auth.users and its platform grants. The lifecycle reapplies this file after the container is
-- healthy; only that invocation installs the missing test-only relations and server marker.
CREATE SCHEMA IF NOT EXISTS auth AUTHORIZATION supabase_admin;
CREATE SCHEMA IF NOT EXISTS storage AUTHORIZATION supabase_admin;
CREATE SCHEMA IF NOT EXISTS sara_test_identity AUTHORIZATION supabase_admin;

ALTER SCHEMA auth OWNER TO supabase_admin;
ALTER SCHEMA storage OWNER TO supabase_admin;
ALTER SCHEMA sara_test_identity OWNER TO supabase_admin;
REVOKE ALL ON SCHEMA sara_test_identity FROM PUBLIC;

SELECT (
  to_regclass('auth.users') IS NOT NULL
  AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_auth_admin')
) AS sara_platform_ready
\gset

\if :sara_platform_ready

-- The pinned image initializes PostgreSQL itself, while the deployed Auth, Functions, and
-- Realtime services normally finish these platform roles. Complete that external-service
-- contract here so an isolated Fresh database reproduces the reviewed platform inventory.
-- This gives Fresh and Upgrade parity, but means the semantic inventory no longer independently
-- detects upstream Supabase drift in these bootstrapped roles, memberships, or search_path.
ALTER ROLE supabase_functions_admin SET search_path TO supabase_functions;

GRANT sara_app TO postgres WITH ADMIN OPTION;
GRANT supabase_functions_admin TO postgres;
GRANT supabase_realtime_admin TO postgres;

SET ROLE postgres;
GRANT sara_app TO postgres;
RESET ROLE;

CREATE TABLE IF NOT EXISTS auth.identities (
  id TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  identity_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  provider TEXT NOT NULL,
  provider_id TEXT,
  last_sign_in_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS storage.buckets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS storage.objects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id TEXT REFERENCES storage.buckets(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE auth.identities OWNER TO supabase_admin;
ALTER TABLE storage.buckets OWNER TO supabase_admin;
ALTER TABLE storage.objects OWNER TO supabase_admin;

CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions;

CREATE OR REPLACE FUNCTION auth.email()
RETURNS TEXT
LANGUAGE sql
STABLE
AS $function$
  SELECT COALESCE(
    NULLIF(current_setting('request.jwt.claim.email', TRUE), ''),
    NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb ->> 'email'
  )::text
$function$;

CREATE OR REPLACE FUNCTION auth.jwt()
RETURNS JSONB
LANGUAGE sql
STABLE
AS $function$
  SELECT COALESCE(
    NULLIF(current_setting('request.jwt.claim', TRUE), ''),
    NULLIF(current_setting('request.jwt.claims', TRUE), '')
  )::jsonb
$function$;

CREATE OR REPLACE FUNCTION auth.role()
RETURNS TEXT
LANGUAGE sql
STABLE
AS $function$
  SELECT COALESCE(
    NULLIF(current_setting('request.jwt.claim.role', TRUE), ''),
    NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb ->> 'role'
  )::text
$function$;

CREATE OR REPLACE FUNCTION auth.uid()
RETURNS UUID
LANGUAGE sql
STABLE
AS $function$
  SELECT COALESCE(
    NULLIF(current_setting('request.jwt.claim.sub', TRUE), ''),
    NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb ->> 'sub'
  )::uuid
$function$;

CREATE TABLE IF NOT EXISTS public.sara_test_server_identity (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  identity TEXT NOT NULL,
  schema_hash TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.sara_test_server_identity (singleton, identity)
VALUES (TRUE, 'sara-local-postgres-test-v1')
ON CONFLICT (singleton) DO UPDATE
SET identity = EXCLUDED.identity,
    updated_at = NOW();

-- Installed only after Schema V1 has created its executor role and while the private control
-- marker still exists. The executor can prove the governed disposable identity without receiving
-- USAGE on the control schema or SELECT on its table.
SELECT (
  to_regclass('sara_test_control.server_identity') IS NOT NULL
  AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sara_migration_executor')
) AS sara_private_identity_ready
\gset

\if :sara_private_identity_ready

GRANT USAGE ON SCHEMA sara_test_identity TO sara_migration_executor;
REVOKE CREATE ON SCHEMA sara_test_identity FROM sara_migration_executor;

CREATE OR REPLACE FUNCTION sara_test_identity.sara_test_prove_server_identity()
RETURNS TABLE(identity TEXT, singleton BOOLEAN, row_count BIGINT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT min(marker.identity), bool_and(marker.singleton), count(*)
  FROM sara_test_control.server_identity AS marker
$function$;

ALTER FUNCTION sara_test_identity.sara_test_prove_server_identity() OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION sara_test_identity.sara_test_prove_server_identity()
FROM PUBLIC, postgres, anon, authenticated, service_role, sara_app;
GRANT EXECUTE ON FUNCTION sara_test_identity.sara_test_prove_server_identity()
TO sara_migration_executor, supabase_admin;

\endif

\endif
