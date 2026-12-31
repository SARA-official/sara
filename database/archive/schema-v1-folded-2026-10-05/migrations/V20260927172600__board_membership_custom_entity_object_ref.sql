-- Train 10 / BRD-M03: admit active custom records through the existing Board membership trigger.
-- V20260927172600 is 2026-09-27 17:26:00 UTC, after V20260926183600.
-- custom_entity_record_object_ref_v1 mirrors archived_at into object_ref.deleted_at; the
-- tenant-qualified live object_ref remains the single validation authority here.
-- This validator guards the ref, not the Board's primary entity-type binding.
-- The owner decision 5A transfers this function to sara_migration_admin before Flyway runs.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

DO $board_membership_custom_ref_precheck$
DECLARE
  actual_owner NAME;
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION 'Board membership validator migration requires sara_migration_admin, got %', current_user
      USING ERRCODE = '42501';
  END IF;

  SELECT pg_catalog.pg_get_userbyid(routine.proowner)
  INTO actual_owner
  FROM pg_catalog.pg_proc AS routine
  WHERE routine.oid = pg_catalog.to_regprocedure('public.board_membership_validate_object_ref_v1()')
    AND routine.prorettype = 'pg_catalog.trigger'::regtype
    AND routine.prokind = 'f'
    AND NOT routine.prosecdef
    AND routine.proconfig = ARRAY['search_path=public, pg_temp']::TEXT[];

  IF actual_owner IS DISTINCT FROM 'sara_migration_admin' THEN
    RAISE EXCEPTION 'Board membership validator has unexpected owner or security shape: %', actual_owner
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger AS binding
    WHERE binding.tgrelid = 'public.board_membership'::regclass
      AND binding.tgname = 'board_membership_validate_object_ref'
      AND binding.tgfoid = 'public.board_membership_validate_object_ref_v1()'::regprocedure
      AND NOT binding.tgisinternal
      AND binding.tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION 'Board membership validator trigger binding is missing or disabled'
      USING ERRCODE = '55000';
  END IF;
END
$board_membership_custom_ref_precheck$;

-- CREATE OR REPLACE retains the function OID, owner and ACL. Snapshot both for a postcheck.
CREATE TEMP TABLE board_membership_custom_ref_before ON COMMIT DROP AS
SELECT routine.oid, routine.proowner, routine.proacl, routine.prosecdef
FROM pg_catalog.pg_proc AS routine
WHERE routine.oid = 'public.board_membership_validate_object_ref_v1()'::regprocedure;

CREATE OR REPLACE FUNCTION public.board_membership_validate_object_ref_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $board_membership_validate_object_ref$
DECLARE
  referenced_object_type TEXT;
BEGIN
  SELECT ref.object_type
  INTO referenced_object_type
  FROM public.object_ref AS ref
  WHERE ref.tenant_id = NEW.tenant_id
    AND ref.id = NEW.object_ref_id
    AND ref.deleted_at IS NULL;

  IF referenced_object_type IS NULL
     OR referenced_object_type NOT IN ('task', 'custom_entity_record') THEN
    RAISE EXCEPTION
      'Board membership requires an active tenant-qualified Task or custom entity object_ref'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$board_membership_validate_object_ref$;

DO $board_membership_custom_ref_postcheck$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS routine
    JOIN pg_temp.board_membership_custom_ref_before AS previous ON previous.oid = routine.oid
    WHERE routine.oid = 'public.board_membership_validate_object_ref_v1()'::regprocedure
      AND routine.proowner = previous.proowner
      AND routine.proacl IS NOT DISTINCT FROM previous.proacl
      AND routine.prosecdef = previous.prosecdef
      AND NOT routine.prosecdef
      AND pg_catalog.pg_get_userbyid(routine.proowner) = 'sara_migration_admin'
      AND routine.proconfig = ARRAY['search_path=public, pg_temp']::TEXT[]
      AND routine.prorettype = 'pg_catalog.trigger'::regtype
  ) THEN
    RAISE EXCEPTION 'Board membership validator migration changed owner, ACL, security mode or search_path'
      USING ERRCODE = '55000';
  END IF;
END
$board_membership_custom_ref_postcheck$;
