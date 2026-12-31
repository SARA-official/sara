\set ON_ERROR_STOP on

-- Reverse of scripts/db-v1/rebaseline-registration.sql for ONE cluster, without a restore: puts the
-- folded Flyway rows back from sara_migrations.flyway_schema_history_folded and rebinds the epoch
-- to the prior package digest, so a pre-re-baselining Core release reads `exact` again.
-- The 8 CHECK constraints keep their flattened text (semantically identical); nothing else moves.
-- Required psql variables: prior_package_sha256 prior_history_sha256 prior_row_count
--                          next_package_sha256
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';
SELECT pg_catalog.pg_advisory_xact_lock(
  pg_catalog.hashtextextended('sara:schema-v1:epoch-registration', 0)
);
SET LOCAL ROLE sara_migration_admin;
LOCK TABLE sara_migrations.flyway_schema_history IN EXCLUSIVE MODE;

SELECT pg_catalog.set_config('sara.rebaseline_rollback_precondition', (
  (SELECT baseline_package_sha256 FROM public.sara_v1_epoch WHERE epoch = 'schema-v1')
      = :'next_package_sha256'
  AND (SELECT count(*) FROM sara_migrations.flyway_schema_history) = 1
  AND pg_catalog.to_regclass('sara_migrations.flyway_schema_history_folded') IS NOT NULL
  AND (SELECT count(*) FROM sara_migrations.flyway_schema_history_folded) = :'prior_row_count'::integer
)::text, true);
DO $rebaseline_rollback_precondition$
BEGIN
  IF pg_catalog.current_setting('sara.rebaseline_rollback_precondition') <> 'true' THEN
    RAISE EXCEPTION 'rebaseline-rollback: cluster is not in the re-registered state (or a later migration ran); nothing changed';
  END IF;
END
$rebaseline_rollback_precondition$;

INSERT INTO sara_migrations.flyway_schema_history
  (installed_rank, version, description, type, script, checksum, installed_by, installed_on,
   execution_time, success)
SELECT installed_rank, version, description, type, script, checksum, installed_by, installed_on,
       execution_time, success
  FROM sara_migrations.flyway_schema_history_folded
 WHERE installed_rank > 1
 ORDER BY installed_rank;

UPDATE public.sara_v1_epoch
   SET baseline_package_sha256 = :'prior_package_sha256'
 WHERE epoch = 'schema-v1' AND baseline_package_sha256 = :'next_package_sha256';

DROP TABLE sara_migrations.flyway_schema_history_folded;

SELECT pg_catalog.set_config('sara.rebaseline_rollback_postcondition', (
  (SELECT baseline_package_sha256 FROM public.sara_schema_v1_status()) = :'prior_package_sha256'
  AND (SELECT flyway_history_sha256 FROM public.sara_schema_v1_status()) = :'prior_history_sha256'
)::text, true);
DO $rebaseline_rollback_postcondition$
BEGIN
  IF pg_catalog.current_setting('sara.rebaseline_rollback_postcondition') <> 'true' THEN
    RAISE EXCEPTION 'rebaseline-rollback: postcondition failed; rolled back';
  END IF;
END
$rebaseline_rollback_postcondition$;

COMMIT;
\echo 'rebaseline-rollback: committed'
