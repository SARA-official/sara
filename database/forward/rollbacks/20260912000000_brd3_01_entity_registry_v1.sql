-- Reversal of 20260912000000_brd3_01_entity_registry_v1.
--
-- Runs LAST, after the slice 3 and slice 2 reversals. entity_field_definition and
-- object_relationship.entity_field_definition_id must already be gone: both
-- reference the table this drops.
--
-- Refuses rather than destroys when a custom entity record exists. A custom record
-- is a tenant-authored object with its own object_ref, and the prior schema has no
-- table to hold it: dropping custom_entity_record would delete the object and leave
-- its bridge row behind. An operator who genuinely intends to discard them archives
-- and removes them through the governed path first.
--
-- The seeded is_system entity types are NOT a refusal reason, for the same reason
-- their field rows are not in slice 2's reversal: they are a projection of the
-- committed adapter registry and re-running the forward migration reconstructs them
-- exactly.
--
-- What it restores:
--   * object_ref loses the one nullable column, its composite foreign key and its
--     check, returning to the shape it had before slice 1. Every pre-BRD3 row is
--     untouched by that: the column was always NULL for them.
--   * the two tables, their policies, their grants and their triggers.
--   * public.brd3_touch_updated_at_v1, which slice 1 created and slice 2 borrowed.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $brd3_01_down_guard$
DECLARE
  custom_records BIGINT := 0;
BEGIN
  IF to_regclass('public.object_ref') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.object_ref IN SHARE MODE';
  END IF;
  IF to_regclass('public.entity_type_definition') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.entity_type_definition IN SHARE MODE';
  END IF;
  IF to_regclass('public.custom_entity_record') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.custom_entity_record IN SHARE MODE';
  END IF;

  -- Refuse to proceed while slice 2 is still applied. Dropping
  -- entity_type_definition under a live entity_field_definition would fail on a
  -- foreign key with no explanation; this says which reversal is missing.
  IF to_regclass('public.entity_field_definition') IS NOT NULL THEN
    RAISE EXCEPTION
      'BRD3 entity registry down refused: run the 20260910010000 reversal first, entity_field_definition still exists'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'object_relationship'
      AND column_name = 'entity_field_definition_id'
  ) THEN
    RAISE EXCEPTION
      'BRD3 entity registry down refused: run the 20260910020000 reversal first, object_relationship.entity_field_definition_id still exists'
      USING ERRCODE = '55000';
  END IF;

  IF to_regclass('public.custom_entity_record') IS NOT NULL THEN
    -- The guard must see every tenant even when executed by the non-BYPASSRLS table
    -- owner. NO FORCE, never DISABLE; the table is dropped below, so nothing is
    -- restored.
    EXECUTE 'ALTER TABLE public.custom_entity_record NO FORCE ROW LEVEL SECURITY';
    SELECT count(*) INTO custom_records FROM public.custom_entity_record;

    IF custom_records > 0 THEN
      RAISE EXCEPTION
        'BRD3 entity registry down refused: % custom entity records are not representable by the prior schema',
        custom_records
        USING ERRCODE = '55000';
    END IF;
  END IF;
END
$brd3_01_down_guard$;

DO $brd3_01_down_privileges$
BEGIN
  IF to_regclass('public.custom_entity_record') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.custom_entity_record';
    EXECUTE 'REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLE public.custom_entity_record FROM sara_app';
  END IF;
  IF to_regclass('public.entity_type_definition') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.entity_type_definition';
    EXECUTE 'REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLE public.entity_type_definition FROM sara_app';
  END IF;
END
$brd3_01_down_privileges$;

DROP TRIGGER IF EXISTS custom_entity_record_maintain_object_ref ON public.custom_entity_record;
DROP TRIGGER IF EXISTS custom_entity_record_touch_updated_at ON public.custom_entity_record;
DROP TRIGGER IF EXISTS custom_entity_record_identity_immutable ON public.custom_entity_record;
DROP TRIGGER IF EXISTS entity_type_definition_touch_updated_at ON public.entity_type_definition;

-- The object_ref extension comes off before the table it references is dropped.
-- Any object_ref row this migration's trigger created for a custom record is
-- removed first; the guard above proved there are no custom records, so this can
-- only match rows whose record was already deleted.
DO $brd3_01_down_object_ref$
DECLARE
  object_ref_was_forced BOOLEAN;
BEGIN
  IF to_regclass('public.object_ref') IS NULL THEN
    RETURN;
  END IF;

  SELECT relation.relforcerowsecurity
  INTO object_ref_was_forced
  FROM pg_catalog.pg_class AS relation
  WHERE relation.oid = 'public.object_ref'::regclass;

  IF object_ref_was_forced THEN
    EXECUTE 'ALTER TABLE public.object_ref NO FORCE ROW LEVEL SECURITY';
  END IF;

  EXECUTE $delete$DELETE FROM public.object_ref WHERE object_type = 'custom_entity_record'$delete$;

  IF object_ref_was_forced THEN
    EXECUTE 'ALTER TABLE public.object_ref FORCE ROW LEVEL SECURITY';
  END IF;

  IF (
    SELECT relation.relforcerowsecurity
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = 'public.object_ref'::regclass
  ) IS DISTINCT FROM object_ref_was_forced THEN
    RAISE EXCEPTION
      'BRD3 entity registry down failed: public.object_ref did not regain its observed FORCE ROW LEVEL SECURITY state'
      USING ERRCODE = '55000';
  END IF;

  ALTER TABLE public.object_ref
    DROP CONSTRAINT IF EXISTS object_ref_custom_entity_type_check;
  ALTER TABLE public.object_ref
    DROP CONSTRAINT IF EXISTS object_ref_entity_type_definition_tenant_fkey;
  DROP INDEX IF EXISTS public.object_ref_entity_type_definition_idx;
  ALTER TABLE public.object_ref
    DROP COLUMN IF EXISTS entity_type_definition_id;
END
$brd3_01_down_object_ref$;

DROP TABLE IF EXISTS public.custom_entity_record;
DROP TABLE IF EXISTS public.entity_type_definition;

DROP FUNCTION IF EXISTS public.custom_entity_record_object_ref_v1();
DROP FUNCTION IF EXISTS public.custom_entity_record_identity_immutable_v1();
DROP FUNCTION IF EXISTS public.brd3_touch_updated_at_v1();

