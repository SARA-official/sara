\set ON_ERROR_STOP on

-- This file is called only after database/schema-v1/verify.sql (and, for an
-- adoption, database/cutover/schema-v1/verify-data.sql) has succeeded in an
-- independent session. It records no pre-V1 execution history.
BEGIN;
SELECT pg_catalog.pg_advisory_xact_lock(
  pg_catalog.hashtextextended('sara:schema-v1:epoch-registration', 0)
);

CREATE SCHEMA IF NOT EXISTS sara_migrations AUTHORIZATION sara_migration_admin;
ALTER SCHEMA sara_migrations OWNER TO sara_migration_admin;
REVOKE ALL ON SCHEMA sara_migrations
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

SET LOCAL ROLE sara_migration_admin;

CREATE TABLE IF NOT EXISTS public.sara_v1_epoch (
  epoch TEXT PRIMARY KEY CHECK (epoch = 'schema-v1'),
  baseline_package_sha256 TEXT NOT NULL
    CHECK (baseline_package_sha256 ~ '^[0-9a-f]{64}$'),
  origin TEXT NOT NULL CHECK (origin IN ('fresh', 'adopted')),
  registered_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  registered_by NAME NOT NULL DEFAULT current_user
);
ALTER TABLE public.sara_v1_epoch OWNER TO sara_migration_admin;
REVOKE ALL ON TABLE public.sara_v1_epoch
  FROM PUBLIC, anon, authenticated, service_role, sara_app;
REVOKE ALL ON TABLE public.sara_v1_epoch FROM sara_migration_executor;

INSERT INTO public.sara_v1_epoch (epoch, baseline_package_sha256, origin)
VALUES ('schema-v1', :'baseline_sha256', :'origin')
ON CONFLICT (epoch) DO NOTHING;

-- A conflict must fail the psql process, not only print: psql's \quit takes no exit status (it
-- ignores `\quit 3` with "extra argument ignored" and exits 0), so the refusal is an exception.
-- ON_ERROR_STOP turns it into exit 3 and the open transaction is rolled back.
SELECT pg_catalog.set_config('sara.epoch_registration_valid', (
  count(*) = 1
  AND min(baseline_package_sha256) = :'baseline_sha256'
  AND min(origin) = :'origin'
)::text, true)
FROM public.sara_v1_epoch;
DO $sara_epoch_registration_check$
BEGIN
  IF pg_catalog.current_setting('sara.epoch_registration_valid') <> 'true' THEN
    RAISE EXCEPTION 'schema-v1 epoch registration conflicts with the requested package or origin';
  END IF;
END
$sara_epoch_registration_check$;

CREATE OR REPLACE FUNCTION public.sara_schema_v1_status()
RETURNS TABLE (
  schema_epoch TEXT,
  baseline_package_sha256 TEXT,
  flyway_history_sha256 TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $sara_schema_v1_status$
DECLARE
  epoch_count INTEGER;
  observed_epoch TEXT;
  observed_baseline TEXT;
  history_count INTEGER;
  baseline_count INTEGER;
  failed_count INTEGER;
  history_sha256 TEXT;
BEGIN
  IF pg_catalog.to_regclass('sara_migrations.flyway_schema_history') IS NULL THEN
    RETURN;
  END IF;

  SELECT count(*)::INTEGER, min(epoch), min(epoch_record.baseline_package_sha256)
    INTO epoch_count, observed_epoch, observed_baseline
  FROM public.sara_v1_epoch AS epoch_record;

  SELECT count(*)::INTEGER,
         count(*) FILTER (
           WHERE history_record.type = 'BASELINE'
             AND history_record.version = '1'
             AND history_record.success
         )::INTEGER,
         count(*) FILTER (WHERE NOT history_record.success)::INTEGER,
         pg_catalog.encode(
           pg_catalog.sha256(
             pg_catalog.convert_to(
               coalesce(
                 pg_catalog.string_agg(
                   pg_catalog.concat_ws(
                     E'\x1f',
                     history_record.installed_rank::TEXT,
                     coalesce(history_record.version, ''),
                     history_record.description,
                     history_record.type,
                     history_record.script,
                     coalesce(history_record.checksum::TEXT, ''),
                     history_record.installed_by,
                     history_record.success::TEXT
                   ),
                   E'\x1e' ORDER BY history_record.installed_rank
                 ),
                 ''
               ),
               'UTF8'
             )
           ),
           'hex'
         )
    INTO history_count, baseline_count, failed_count, history_sha256
  FROM sara_migrations.flyway_schema_history AS history_record;

  IF epoch_count <> 1
    OR observed_epoch <> 'schema-v1'
    OR observed_baseline !~ '^[0-9a-f]{64}$'
    OR history_count < 1
    OR baseline_count <> 1
    OR failed_count <> 0
    OR history_sha256 !~ '^[0-9a-f]{64}$'
  THEN
    RETURN;
  END IF;

  RETURN QUERY SELECT observed_epoch, observed_baseline, history_sha256;
END
$sara_schema_v1_status$;

ALTER FUNCTION public.sara_schema_v1_status() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.sara_schema_v1_status()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sara_schema_v1_status()
  TO sara_app, sara_migration_executor, sara_migration_admin;

CREATE OR REPLACE FUNCTION public.sara_schema_v1_history_prefix_matches(
  expected_row_count INTEGER,
  expected_history_sha256 TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $sara_schema_v1_history_prefix_matches$
DECLARE
  observed_prefix_count INTEGER;
  observed_prefix_sha256 TEXT;
BEGIN
  IF expected_row_count IS NULL
    OR expected_row_count < 1
    OR expected_history_sha256 IS NULL
    OR expected_history_sha256 !~ '^[0-9a-f]{64}$'
  THEN
    RETURN FALSE;
  END IF;

  PERFORM 1 FROM public.sara_schema_v1_status();
  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  SELECT count(*)::INTEGER,
         pg_catalog.encode(
           pg_catalog.sha256(
             pg_catalog.convert_to(
               coalesce(
                 pg_catalog.string_agg(
                   pg_catalog.concat_ws(
                     E'\x1f',
                     history_record.installed_rank::TEXT,
                     coalesce(history_record.version, ''),
                     history_record.description,
                     history_record.type,
                     history_record.script,
                     coalesce(history_record.checksum::TEXT, ''),
                     history_record.installed_by,
                     history_record.success::TEXT
                   ),
                   E'\x1e' ORDER BY history_record.installed_rank
                 ),
                 ''
               ),
               'UTF8'
             )
           ),
           'hex'
         )
    INTO observed_prefix_count, observed_prefix_sha256
  FROM (
    SELECT history_row.installed_rank,
           history_row.version,
           history_row.description,
           history_row.type,
           history_row.script,
           history_row.checksum,
           history_row.installed_by,
           history_row.success
    FROM sara_migrations.flyway_schema_history AS history_row
    ORDER BY history_row.installed_rank
    LIMIT expected_row_count
  ) AS history_record;

  RETURN observed_prefix_count = expected_row_count
    AND observed_prefix_sha256 = expected_history_sha256;
END
$sara_schema_v1_history_prefix_matches$;

ALTER FUNCTION public.sara_schema_v1_history_prefix_matches(INTEGER, TEXT)
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.sara_schema_v1_history_prefix_matches(INTEGER, TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sara_schema_v1_history_prefix_matches(INTEGER, TEXT)
  TO sara_app, sara_migration_executor, sara_migration_admin;

CREATE OR REPLACE FUNCTION public.sara_schema_v1_origin()
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $sara_schema_v1_origin$
DECLARE
  epoch_count INTEGER;
  observed_epoch TEXT;
  observed_origin TEXT;
BEGIN
  SELECT count(*)::INTEGER,
         min(epoch_record.epoch),
         min(epoch_record.origin)
    INTO epoch_count, observed_epoch, observed_origin
  FROM public.sara_v1_epoch AS epoch_record;

  IF epoch_count <> 1
    OR observed_epoch <> 'schema-v1'
    OR observed_origin NOT IN ('fresh', 'adopted')
  THEN
    RETURN NULL;
  END IF;

  RETURN observed_origin;
END
$sara_schema_v1_origin$;

ALTER FUNCTION public.sara_schema_v1_origin() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.sara_schema_v1_origin()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT EXECUTE ON FUNCTION public.sara_schema_v1_origin()
  TO sara_migration_executor, sara_migration_admin;

COMMIT;
