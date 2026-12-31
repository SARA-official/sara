-- Q11: keep legacy default view scopes aligned with a Board's primary entity type.
-- The historical seeded default remains task-scoped for task Boards. Custom-primary Boards
-- receive their own entity scope, and only stale seeded defaults are repaired below.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

LOCK TABLE
  public.task_board,
  public.board_view_config,
  public.entity_type_definition
IN ACCESS EXCLUSIVE MODE;

SET LOCAL search_path = pg_catalog, public;

DO $board_custom_default_view_preflight$
DECLARE
  relation_name TEXT;
  actual_owner TEXT;
  row_security_enabled BOOLEAN;
  row_security_forced BOOLEAN;
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'Board custom default-view preflight failed: executing role is %, expected sara_migration_admin',
      current_user
      USING ERRCODE = '42501';
  END IF;

  FOREACH relation_name IN ARRAY ARRAY[
    'task_board',
    'board_view_config',
    'entity_type_definition'
  ]
  LOOP
    SELECT
      pg_catalog.pg_get_userbyid(relation.relowner),
      relation.relrowsecurity,
      relation.relforcerowsecurity
    INTO actual_owner, row_security_enabled, row_security_forced
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = ('public.' || relation_name)::regclass;

    IF actual_owner IS DISTINCT FROM 'sara_migration_admin'
      OR row_security_enabled IS DISTINCT FROM TRUE
      OR row_security_forced IS DISTINCT FROM TRUE
    THEN
      RAISE EXCEPTION
        'Board custom default-view preflight failed: public.% ownership or forced RLS differs',
        relation_name
        USING ERRCODE = '42501';
    END IF;
  END LOOP;

  IF pg_catalog.pg_get_userbyid((
    SELECT routine.proowner
    FROM pg_catalog.pg_proc AS routine
    WHERE routine.oid = 'public.board_view_config_ensure_legacy_v1()'::regprocedure
  )) IS DISTINCT FROM 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'Board custom default-view preflight failed: legacy seed function owner differs'
      USING ERRCODE = '42501';
  END IF;
END
$board_custom_default_view_preflight$;

-- The migration role owns these forced-RLS tables. Lift FORCE only for the bounded, tenant-joined
-- seed repair, then restore it before commit so runtime policies and access remain unchanged.
ALTER TABLE public.task_board NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.board_view_config NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.entity_type_definition NO FORCE ROW LEVEL SECURITY;

CREATE TEMP TABLE board_custom_default_view_repair ON COMMIT DROP AS
SELECT
  view_config.id AS view_config_id,
  view_config.tenant_id,
  view_config.board_id,
  view_config.config_json AS config_json_before,
  view_config.config_revision AS config_revision_before,
  primary_type.key AS primary_entity_type_key
FROM public.board_view_config AS view_config
JOIN public.task_board AS board_record
  ON board_record.tenant_id = view_config.tenant_id
 AND board_record.id = view_config.board_id
JOIN public.entity_type_definition AS primary_type
  ON primary_type.tenant_id = board_record.tenant_id
 AND primary_type.id = board_record.primary_entity_type_id
WHERE primary_type.entity_kind = 'custom'
  AND view_config.key = 'legacy-kanban'
  AND view_config.view_type = 'kanban'
  AND view_config.visibility = 'shared'
  AND view_config.owner_user_id IS NULL
  AND view_config.is_default
  AND view_config.archived_at IS NULL
  AND view_config.config_json #>> '{query,scope,entity_type_key}' = 'task';

CREATE OR REPLACE FUNCTION public.board_view_config_ensure_legacy_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $board_view_config_ensure_legacy$
DECLARE
  primary_entity_type_key TEXT;
BEGIN
  IF NEW.primary_entity_type_id IS NULL THEN
    -- Preserve the legacy path for a Board inserted before a primary type is available.
    primary_entity_type_key := 'task';
  ELSE
    SELECT entity_type.key
    INTO primary_entity_type_key
    FROM public.entity_type_definition AS entity_type
    WHERE entity_type.tenant_id = NEW.tenant_id
      AND entity_type.id = NEW.primary_entity_type_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION
        'Board primary entity type % was not found for tenant %',
        NEW.primary_entity_type_id,
        NEW.tenant_id
        USING ERRCODE = '23503';
    END IF;
  END IF;

  INSERT INTO public.board_view_config (
    tenant_id,
    board_id,
    key,
    name,
    view_type,
    config_json,
    config_revision,
    visibility,
    owner_user_id,
    is_default,
    archived_at
  ) VALUES (
    NEW.tenant_id,
    NEW.id,
    'legacy-kanban',
    'Kanban',
    'kanban',
    pg_catalog.jsonb_build_object(
      'view_type', 'kanban',
      'schema_version', 1,
      'config_version', 1,
      'query', pg_catalog.jsonb_build_object(
        'scope', pg_catalog.jsonb_build_object(
          'entity_type_key', primary_entity_type_key,
          'board_id', NEW.id
        ),
        'filter', NULL,
        'sort', '[]'::JSONB
      ),
      'order_mode', 'manual',
      'grouping', NULL,
      'visible_fields', '[]'::JSONB,
      'card_fields', '[]'::JSONB,
      'column_layout', '[]'::JSONB,
      'density', 'comfortable',
      'metrics', '[]'::JSONB,
      'hidden_group_keys', '[]'::JSONB,
      'show_empty_groups', FALSE
    ),
    1,
    'shared',
    NULL,
    TRUE,
    NULL
  )
  ON CONFLICT (tenant_id, board_id, key) DO NOTHING;

  RETURN NULL;
END;
$board_view_config_ensure_legacy$;

ALTER FUNCTION public.board_view_config_ensure_legacy_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.board_view_config_ensure_legacy_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

DO $board_custom_default_view_repair$
DECLARE
  matching_before BIGINT;
  repaired_rows BIGINT;
  matching_after BIGINT;
  preserved_rows BIGINT;
BEGIN
  SELECT count(*)
  INTO matching_before
  FROM pg_temp.board_custom_default_view_repair;

  UPDATE public.board_view_config AS view_config
  SET
    config_json = pg_catalog.jsonb_set(
      view_config.config_json,
      '{query,scope}',
      pg_catalog.jsonb_build_object(
        'entity_type_key', repair.primary_entity_type_key,
        'board_id', repair.board_id
      ),
      FALSE
    ),
    config_revision = view_config.config_revision + 1
  FROM pg_temp.board_custom_default_view_repair AS repair
  WHERE view_config.id = repair.view_config_id
    AND view_config.tenant_id = repair.tenant_id
    AND view_config.board_id = repair.board_id
    AND view_config.key = 'legacy-kanban'
    AND view_config.view_type = 'kanban'
    AND view_config.visibility = 'shared'
    AND view_config.owner_user_id IS NULL
    AND view_config.is_default
    AND view_config.archived_at IS NULL
    AND view_config.config_json #>> '{query,scope,entity_type_key}' = 'task';
  GET DIAGNOSTICS repaired_rows = ROW_COUNT;

  SELECT count(*)
  INTO matching_after
  FROM public.board_view_config AS view_config
  JOIN public.task_board AS board_record
    ON board_record.tenant_id = view_config.tenant_id
   AND board_record.id = view_config.board_id
  JOIN public.entity_type_definition AS primary_type
    ON primary_type.tenant_id = board_record.tenant_id
   AND primary_type.id = board_record.primary_entity_type_id
  WHERE primary_type.entity_kind = 'custom'
    AND view_config.key = 'legacy-kanban'
    AND view_config.view_type = 'kanban'
    AND view_config.visibility = 'shared'
    AND view_config.owner_user_id IS NULL
    AND view_config.is_default
    AND view_config.archived_at IS NULL
    AND view_config.config_json #>> '{query,scope,entity_type_key}' = 'task';

  SELECT count(*)
  INTO preserved_rows
  FROM pg_temp.board_custom_default_view_repair AS repair
  JOIN public.board_view_config AS view_config
    ON view_config.id = repair.view_config_id
   AND view_config.tenant_id = repair.tenant_id
   AND view_config.board_id = repair.board_id
  WHERE (view_config.config_json #- '{query,scope}')
      IS NOT DISTINCT FROM (repair.config_json_before #- '{query,scope}')
    AND (view_config.config_json #> '{query,scope}') IS NOT DISTINCT FROM
      pg_catalog.jsonb_build_object(
        'entity_type_key', repair.primary_entity_type_key,
        'board_id', repair.board_id
      )
    AND view_config.config_revision = repair.config_revision_before + 1;

  RAISE NOTICE
    'Board custom-primary default-view repair counts: matching_before=%, repaired=%, matching_after=%, preserved=%.',
    matching_before, repaired_rows, matching_after, preserved_rows;

  IF repaired_rows <> matching_before
    OR matching_after <> 0
    OR preserved_rows <> matching_before
  THEN
    RAISE EXCEPTION
      'Board custom-primary default-view repair failed: matching before %, repaired %, matching after %, preserved %',
      matching_before,
      repaired_rows,
      matching_after,
      preserved_rows
      USING ERRCODE = '55000';
  END IF;
END
$board_custom_default_view_repair$;

-- Apply the existing deferred Board query-epoch trigger before ALTER TABLE restores FORCE RLS;
-- PostgreSQL refuses relation DDL while that table still has pending trigger events.
SET CONSTRAINTS ALL IMMEDIATE;

ALTER TABLE public.task_board FORCE ROW LEVEL SECURITY;
ALTER TABLE public.board_view_config FORCE ROW LEVEL SECURITY;
ALTER TABLE public.entity_type_definition FORCE ROW LEVEL SECURITY;

DO $board_custom_default_view_postcheck$
DECLARE
  observed BIGINT;
BEGIN
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_class AS relation
  WHERE relation.oid IN (
      'public.task_board'::regclass,
      'public.board_view_config'::regclass,
      'public.entity_type_definition'::regclass
    )
    AND pg_catalog.pg_get_userbyid(relation.relowner) = 'sara_migration_admin'
    AND relation.relrowsecurity
    AND relation.relforcerowsecurity;

  IF observed <> 3 THEN
    RAISE EXCEPTION
      'Board custom default-view postcheck failed: owners or forced RLS differ'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS routine
    WHERE routine.oid = 'public.board_view_config_ensure_legacy_v1()'::regprocedure
      AND pg_catalog.pg_get_userbyid(routine.proowner) = 'sara_migration_admin'
      AND NOT routine.prosecdef
      AND routine.proconfig = ARRAY['search_path=pg_catalog, public']::TEXT[]
  ) THEN
    RAISE EXCEPTION
      'Board custom default-view postcheck failed: legacy seed function contract differs'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger AS trigger_record
    WHERE trigger_record.tgrelid = 'public.task_board'::regclass
      AND trigger_record.tgname = 'board_view_config_ensure_legacy'
      AND trigger_record.tgfoid = 'public.board_view_config_ensure_legacy_v1()'::regprocedure
      AND trigger_record.tgconstraint <> 0
      AND trigger_record.tgdeferrable
      AND trigger_record.tginitdeferred
      AND trigger_record.tgenabled = 'O'
      AND (trigger_record.tgtype & 2) = 0
      AND (trigger_record.tgtype & 5) = 5
  ) THEN
    RAISE EXCEPTION
      'Board custom default-view postcheck failed: deferred insert trigger contract differs'
      USING ERRCODE = '55000';
  END IF;
END
$board_custom_default_view_postcheck$;
