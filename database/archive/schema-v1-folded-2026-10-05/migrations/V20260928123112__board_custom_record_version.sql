-- Train 12 / BRD-M08: add a durable record-level compare-and-set token.
-- Existing records and new inserts start at 1. A later Core write head will use
-- UPDATE ... WHERE record_version = expected, setting record_version = record_version + 1
-- in the same statement as each record-level edit, archive, or restore. Field-cell
-- value_revision remains an independent token; this migration adds no write path.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

DO $board_record_version_precheck$
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION 'Board record version migration requires sara_migration_admin, got %', current_user
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = 'public.custom_entity_record'::regclass
      AND pg_catalog.pg_get_userbyid(relation.relowner) = 'sara_migration_admin'
      AND relation.relrowsecurity
      AND relation.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'custom_entity_record owner or forced RLS differs from the reviewed contract'
      USING ERRCODE = '55000';
  END IF;
END
$board_record_version_precheck$;

ALTER TABLE public.custom_entity_record
  ADD COLUMN record_version BIGINT NOT NULL DEFAULT 1,
  ADD CONSTRAINT custom_entity_record_version_positive CHECK (record_version >= 1);

COMMENT ON COLUMN public.custom_entity_record.record_version IS
  'Board custom-record CAS token. Existing and new rows start at 1; canonical Core record writes compare and increment it atomically.';

DO $board_record_version_postcheck$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute AS attribute
    JOIN pg_catalog.pg_attrdef AS column_default
      ON column_default.adrelid = attribute.attrelid
     AND column_default.adnum = attribute.attnum
    WHERE attribute.attrelid = 'public.custom_entity_record'::regclass
      AND attribute.attname = 'record_version'
      AND attribute.atttypid = 'pg_catalog.int8'::regtype
      AND attribute.attnotnull
      AND NOT attribute.attisdropped
      AND pg_catalog.pg_get_expr(column_default.adbin, column_default.adrelid) = '1'
  ) THEN
    RAISE EXCEPTION 'custom_entity_record.record_version is not BIGINT NOT NULL DEFAULT 1'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint AS constraint_record
    WHERE constraint_record.conrelid = 'public.custom_entity_record'::regclass
      AND constraint_record.conname = 'custom_entity_record_version_positive'
      AND constraint_record.contype = 'c'
      AND constraint_record.convalidated
  ) THEN
    RAISE EXCEPTION 'custom_entity_record record_version positive check is absent or unvalidated'
      USING ERRCODE = '55000';
  END IF;
END
$board_record_version_postcheck$;
