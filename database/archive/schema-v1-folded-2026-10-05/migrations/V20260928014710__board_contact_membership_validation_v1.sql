-- Train 11: admit a native Contact only while its canonical person is live.
-- V20260928014710 is 2026-09-28 01:47:10 UTC, after the Train 10 head.
-- The existing Task and custom-record validation remains unchanged.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

DO $board_contact_membership_precheck$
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

  IF EXISTS (
    SELECT 1
    FROM (VALUES
      ('object_ref', 'object_id'),
      ('person', 'deleted_at'),
      ('contact_merge_redirect', 'source_id')
    ) AS required(relation_name, column_name)
    LEFT JOIN pg_catalog.pg_class AS relation
      ON relation.oid = pg_catalog.to_regclass(pg_catalog.format('public.%I', required.relation_name))
    LEFT JOIN pg_catalog.pg_attribute AS attribute
      ON attribute.attrelid = relation.oid
      AND attribute.attname = required.column_name
      AND attribute.attnum > 0
      AND NOT attribute.attisdropped
    WHERE attribute.attnum IS NULL
  ) THEN
    RAISE EXCEPTION 'Board Contact membership requires the canonical person, redirect and object_ref columns'
      USING ERRCODE = '55000';
  END IF;
END
$board_contact_membership_precheck$;

-- CREATE OR REPLACE retains the function OID, owner, ACL and trigger binding.
CREATE TEMP TABLE board_contact_membership_before ON COMMIT DROP AS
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
  referenced_object_id UUID;
BEGIN
  SELECT ref.object_type, ref.object_id
  INTO referenced_object_type, referenced_object_id
  FROM public.object_ref AS ref
  WHERE ref.tenant_id = NEW.tenant_id
    AND ref.id = NEW.object_ref_id
    AND ref.deleted_at IS NULL;

  IF referenced_object_type IN ('task', 'custom_entity_record') THEN
    RETURN NEW;
  END IF;

  IF referenced_object_type = 'contact' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.person AS person
      WHERE person.tenant_id = NEW.tenant_id
        AND person.id = referenced_object_id
        AND person.deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1
          FROM public.contact_merge_redirect AS redirect
          WHERE redirect.tenant_id = NEW.tenant_id
            AND redirect.source_id = person.id
        )
    ) THEN
      RAISE EXCEPTION
        'Board membership requires an active tenant-qualified Contact person that is not a merge redirect source'
        USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
  END IF;

  RAISE EXCEPTION
    'Board membership requires an active tenant-qualified Task or custom entity object_ref'
    USING ERRCODE = '23514';
END;
$board_membership_validate_object_ref$;

DO $board_contact_membership_postcheck$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS routine
    JOIN pg_temp.board_contact_membership_before AS previous ON previous.oid = routine.oid
    WHERE routine.oid = 'public.board_membership_validate_object_ref_v1()'::regprocedure
      AND routine.proowner = previous.proowner
      AND routine.proacl IS NOT DISTINCT FROM previous.proacl
      AND routine.prosecdef = previous.prosecdef
      AND NOT routine.prosecdef
      AND pg_catalog.pg_get_userbyid(routine.proowner) = 'sara_migration_admin'
      AND routine.proconfig = ARRAY['search_path=public, pg_temp']::TEXT[]
      AND routine.prorettype = 'pg_catalog.trigger'::regtype
      AND EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger AS binding
        WHERE binding.tgrelid = 'public.board_membership'::regclass
          AND binding.tgname = 'board_membership_validate_object_ref'
          AND binding.tgfoid = routine.oid
          AND NOT binding.tgisinternal
          AND binding.tgenabled = 'O'
      )
  ) THEN
    RAISE EXCEPTION 'Board Contact membership migration changed function owner, ACL, security mode, search_path or trigger binding'
      USING ERRCODE = '55000';
  END IF;
END
$board_contact_membership_postcheck$;
