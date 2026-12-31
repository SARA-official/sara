-- =============================================================================
-- Migration train 14 (2026-09-28): M10 calendar and timeline saved views.
-- =============================================================================
-- Extend only the persisted Board view-kind check. Runtime authorization, row ownership,
-- tenant isolation, grants, and every other Board view constraint remain unchanged.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

LOCK TABLE public.board_view_config IN ACCESS EXCLUSIVE MODE;

DO $board_view_date_kinds_preflight$
DECLARE
  actual_owner NAME;
  actual_type_check TEXT;
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'Board date view preflight failed: executing role is %, expected sara_migration_admin',
      current_user
      USING ERRCODE = '42501';
  END IF;

  IF to_regclass('public.board_view_config') IS NULL THEN
    RAISE EXCEPTION
      'Board date view preflight failed: public.board_view_config is missing'
      USING ERRCODE = '42P01';
  END IF;

  SELECT pg_catalog.pg_get_userbyid(relation.relowner)
  INTO actual_owner
  FROM pg_catalog.pg_class AS relation
  WHERE relation.oid = 'public.board_view_config'::regclass;

  IF actual_owner IS DISTINCT FROM 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'Board date view preflight failed: public.board_view_config owner is %, expected sara_migration_admin',
      actual_owner
      USING ERRCODE = '42501';
  END IF;

  SELECT pg_catalog.pg_get_constraintdef(constraint_record.oid, FALSE)
  INTO actual_type_check
  FROM pg_catalog.pg_constraint AS constraint_record
  WHERE constraint_record.conrelid = 'public.board_view_config'::regclass
    AND constraint_record.conname = 'board_view_config_type_check'
    AND constraint_record.contype = 'c'
    AND constraint_record.convalidated;

  IF actual_type_check IS NULL THEN
    RAISE EXCEPTION
      'Board date view preflight failed: validated board_view_config_type_check is missing'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.regexp_replace(pg_catalog.lower(actual_type_check), '[[:space:]" ]', '', 'g')
    IS DISTINCT FROM
      $expected$check((view_type=any(array['kanban'::text,'table'::text,'list'::text])))$expected$
  THEN
    RAISE EXCEPTION
      'Board date view preflight failed: board_view_config_type_check has an unexpected definition: %',
      actual_type_check
      USING ERRCODE = '55000';
  END IF;
END
$board_view_date_kinds_preflight$;

ALTER TABLE public.board_view_config
  DROP CONSTRAINT board_view_config_type_check,
  ADD CONSTRAINT board_view_config_type_check
    CHECK (view_type IN ('kanban', 'table', 'list', 'calendar', 'timeline'));
