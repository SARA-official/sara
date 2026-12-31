\set ON_ERROR_STOP on

-- Schema V1 re-baselining: re-register ONE already-migrated cluster to the new baseline package
-- WITHOUT rebuilding it. Prepared 2026-10-05 (branch db/rebaseline-prep-20261005); not released.
--
-- What it does, in one transaction, as sara_migration_admin (owner of both relations):
--   1. refuses unless the cluster is EXACTLY at the folded head: epoch row = prior package digest,
--      sara_schema_v1_status() history digest = prior expected-history digest, prior row count;
--   2. copies the full Flyway history into sara_migrations.flyway_schema_history_folded (audit
--      copy, migration-admin only; created once, refused if it already exists);
--   3. deletes every history row after the version-1 BASELINE row (exactly what a fresh install
--      from the new package records);
--   3b. re-creates the 8 CHECK constraints in their round-trip-stable text (rebaseline-canonical-checks.sql);
--   4. rebinds public.sara_v1_epoch.baseline_package_sha256 to the new package digest. origin and
--      registered_at are kept: the cluster was not rebuilt, and saying so is the honest record;
--   5. refuses to commit unless sara_schema_v1_status() now returns the new package digest and the
--      new expected-history digest.
-- No application row, grant, owner or policy is touched; only those 8 CHECK definitions are re-created.
--
-- Required psql variables (compose from the two release trees, never type them):
--   prior_package_sha256  prior_history_sha256  prior_row_count
--   next_package_sha256   next_history_sha256
-- Run as any member of sara_migration_admin: the governed sara_migration_executor login of
-- /root/.sara/db-v1.env on the shared cluster, supabase_admin on the isolated Demo database.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';
SELECT pg_catalog.pg_advisory_xact_lock(
  pg_catalog.hashtextextended('sara:schema-v1:epoch-registration', 0)
);
-- Role first: the shared cluster's governed login (sara_migration_executor, /root/.sara/db-v1.env)
-- holds no privilege on the history table itself, only membership in sara_migration_admin.
SET LOCAL ROLE sara_migration_admin;
LOCK TABLE sara_migrations.flyway_schema_history IN EXCLUSIVE MODE;

SELECT pg_catalog.set_config('sara.rebaseline_precondition', (
  (SELECT count(*) FROM public.sara_v1_epoch) = 1
  AND (SELECT baseline_package_sha256 FROM public.sara_v1_epoch WHERE epoch = 'schema-v1')
      = :'prior_package_sha256'
  AND (SELECT flyway_history_sha256 FROM public.sara_schema_v1_status()) = :'prior_history_sha256'
  AND (SELECT count(*) FROM sara_migrations.flyway_schema_history) = :'prior_row_count'::integer
  AND (SELECT count(*) FROM sara_migrations.flyway_schema_history WHERE NOT success) = 0
  AND pg_catalog.to_regclass('sara_migrations.flyway_schema_history_folded') IS NULL
)::text, true);
-- psql's \quit takes no exit status, so refusal is an exception: ON_ERROR_STOP exits 3, rolled back.
DO $rebaseline_precondition$
BEGIN
  IF pg_catalog.current_setting('sara.rebaseline_precondition') <> 'true' THEN
    RAISE EXCEPTION 'rebaseline-registration: cluster is not exactly at the folded head (or was already re-registered); nothing changed';
  END IF;
END
$rebaseline_precondition$;

CREATE TABLE sara_migrations.flyway_schema_history_folded AS
  SELECT history.*, :'prior_package_sha256'::text AS folded_from_package_sha256,
         pg_catalog.clock_timestamp() AS folded_at
    FROM sara_migrations.flyway_schema_history AS history;
REVOKE ALL ON TABLE sara_migrations.flyway_schema_history_folded
  FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor;

DELETE FROM sara_migrations.flyway_schema_history
 WHERE NOT (installed_rank = 1 AND type = 'BASELINE' AND version = '1');

-- The 8 CHECK constraints pg_dump cannot round-trip byte-for-byte (see that file).
\ir rebaseline-canonical-checks.sql

UPDATE public.sara_v1_epoch
   SET baseline_package_sha256 = :'next_package_sha256'
 WHERE epoch = 'schema-v1' AND baseline_package_sha256 = :'prior_package_sha256';

SELECT pg_catalog.set_config('sara.rebaseline_postcondition', (
  (SELECT count(*) FROM sara_migrations.flyway_schema_history) = 1
  AND (SELECT count(*) FROM sara_migrations.flyway_schema_history_folded) = :'prior_row_count'::integer
  AND (SELECT baseline_package_sha256 FROM public.sara_schema_v1_status()) = :'next_package_sha256'
  AND (SELECT flyway_history_sha256 FROM public.sara_schema_v1_status()) = :'next_history_sha256'
)::text, true);
DO $rebaseline_postcondition$
BEGIN
  IF pg_catalog.current_setting('sara.rebaseline_postcondition') <> 'true' THEN
    RAISE EXCEPTION 'rebaseline-registration: postcondition failed; rolled back';
  END IF;
END
$rebaseline_postcondition$;

COMMIT;
\echo 'rebaseline-registration: committed'
