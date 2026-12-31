-- Schema-V1 cutover -- read-only apply preflight.
--
-- This file accepts only the measured pre-cutover member. It deliberately
-- distinguishes already-present, idempotent 0906/0911 effects from the V1
-- effects that must still be absent. A crash after the delta commits is not an
-- apply candidate: inspect-adoption-state.sql routes that state to independent
-- verification and marker registration without running this file again.

\set ON_ERROR_STOP on

BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED READ ONLY NOT DEFERRABLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5min';

-- The composed delta enters reviewed roles and also performs narrowly scoped
-- owner-only work on postgres/supabase_admin objects. Only the direct cutover
-- administrator has valid authority for both operations.
DO $v1_preflight_caller$
BEGIN
  IF session_user <> current_user THEN
    RAISE EXCEPTION 'v1 preflight requires a direct session without SET ROLE';
  END IF;
  IF current_user <> 'supabase_admin' THEN
    RAISE EXCEPTION 'v1 preflight caller must be supabase_admin, got %', current_user;
  END IF;
  IF NOT (SELECT role_record.rolsuper
          FROM pg_catalog.pg_roles AS role_record
          WHERE role_record.rolname = current_user)
  THEN
    RAISE EXCEPTION 'v1 preflight caller must be a superuser';
  END IF;
END
$v1_preflight_caller$;

-- Apply is never the recovery action for an existing epoch marker.
DO $v1_preflight_epoch$
BEGIN
  IF pg_catalog.to_regclass('public.sara_v1_epoch') IS NOT NULL THEN
    RAISE EXCEPTION
      'database already carries a schema-v1 epoch relation; validate the marker and do not re-apply the delta';
  END IF;
END
$v1_preflight_epoch$;

DO $v1_preflight_roles_and_prerequisites$
DECLARE
  required_role TEXT;
  required_table TEXT;
  required_function TEXT;
BEGIN
  FOREACH required_role IN ARRAY ARRAY[
    'sara_migration_admin',
    'sara_migration_executor',
    'sara_rls_definer',
    'sara_app'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles AS role_record
      WHERE role_record.rolname = required_role
    ) THEN
      RAISE EXCEPTION 'required role % is missing', required_role;
    END IF;
  END LOOP;

  FOREACH required_table IN ARRAY ARRAY[
    'tenant',
    'object_ref',
    'task',
    'task_board',
    'email_message',
    'email_qualification',
    'rag_chunk',
    'atomic_unit',
    'agent',
    'agent_session',
    'agent_session_run',
    'agent_session_step',
    'chat_turn',
    'tool_broker_run',
    'workplanner_run',
    'interaction_event',
    'audit_activity',
    'audit_revisions',
    'interaction_debug',
    'board_scope',
    'board_membership',
    'board_membership_origin',
    'board_view',
    'board_view_item_position'
  ] LOOP
    IF pg_catalog.to_regclass('public.' || required_table) IS NULL THEN
      RAISE EXCEPTION 'prerequisite table public.% is missing', required_table;
    END IF;
  END LOOP;

  FOREACH required_function IN ARRAY ARRAY[
    'public.heartbeat_claim_enrich_lease(uuid,uuid,text,integer)',
    'public.create_monthly_partition(text,date)',
    'public.app_can_access_tenant(uuid)',
    'public.board_scope_validate_object_type_v1()',
    'public.board_scope_touch_updated_at_v1()',
    'public.board_identity_keys_immutable_v1()',
    'public.board_membership_validate_object_ref_v1()',
    'public.board_membership_origin_validate_v1()',
    'public.board_view_item_position_validate_v1()',
    'public.board_membership_touch_updated_at_v1()',
    'public.board_view_ensure_legacy_kanban_v1()',
    'public.board_membership_resolve_v1(uuid,uuid)',
    'public.board_membership_origin_resolve_v1()'
  ] LOOP
    IF pg_catalog.to_regprocedure(required_function) IS NULL THEN
      RAISE EXCEPTION 'prerequisite function % is missing', required_function;
    END IF;
  END LOOP;

  IF pg_catalog.to_regprocedure('extensions.digest(text,text)') IS NULL THEN
    RAISE EXCEPTION 'pinned platform prerequisite extensions.digest(text,text) is missing';
  END IF;
END
$v1_preflight_roles_and_prerequisites$;

-- 0824 is non-idempotent: all eight currently validated constraints must be
-- the measured production/dev member before they are replaced with the
-- production/dev/demo member.
DO $v1_preflight_runtime_environment$
DECLARE
  expected_ingress CONSTANT TEXT :=
    'CHECK (((ingress_environment IS NULL) OR (ingress_environment = ANY (ARRAY[''production''::text, ''dev''::text]))))';
  expected_worker CONSTANT TEXT :=
    'CHECK (((last_worker_environment IS NULL) OR (last_worker_environment = ANY (ARRAY[''production''::text, ''dev''::text]))))';
  target_table TEXT;
  constraint_name TEXT;
  expected_definition TEXT;
  actual_definition TEXT;
BEGIN
  FOR target_table, constraint_name, expected_definition IN
    SELECT * FROM (VALUES
      ('agent_session_run', 'agent_session_run_ingress_environment_check', expected_ingress),
      ('agent_session_run', 'agent_session_run_last_worker_environment_check', expected_worker),
      ('chat_turn', 'chat_turn_ingress_environment_check', expected_ingress),
      ('chat_turn', 'chat_turn_last_worker_environment_check', expected_worker),
      ('tool_broker_run', 'tool_broker_run_ingress_environment_check', expected_ingress),
      ('tool_broker_run', 'tool_broker_run_last_worker_environment_check', expected_worker),
      ('workplanner_run', 'workplanner_run_ingress_environment_check', expected_ingress),
      ('workplanner_run', 'workplanner_run_worker_environment_check', expected_worker)
    ) AS expected(table_name, name, definition)
  LOOP
    SELECT pg_catalog.pg_get_constraintdef(constraint_record.oid, FALSE)
    INTO actual_definition
    FROM pg_catalog.pg_constraint AS constraint_record
    WHERE constraint_record.conrelid = pg_catalog.to_regclass('public.' || target_table)
      AND constraint_record.conname = constraint_name
      AND constraint_record.contype = 'c'
      AND constraint_record.convalidated;

    IF actual_definition IS DISTINCT FROM expected_definition THEN
      RAISE EXCEPTION
        'v1 preflight: %.% is not the measured production/dev constraint',
        target_table,
        constraint_name;
    END IF;
  END LOOP;
END
$v1_preflight_runtime_environment$;

-- 0906 and 0911 describe effects that were already applied operationally.
-- Their source statements are idempotent on this exact member; rejecting them
-- as "already present" would contradict the reviewed SQL.
DO $v1_preflight_preexisting_idempotent_effects$
DECLARE
  due_index_definition TEXT;
  qualification_options TEXT[];
BEGIN
  SELECT pg_catalog.pg_get_indexdef(index_relation.oid)
  INTO due_index_definition
  FROM pg_catalog.pg_class AS index_relation
  JOIN pg_catalog.pg_namespace AS index_namespace
    ON index_namespace.oid = index_relation.relnamespace
  WHERE index_namespace.nspname = 'public'
    AND index_relation.relname = 'idx_task_tenant_due';

  IF due_index_definition IS DISTINCT FROM
    'CREATE INDEX idx_task_tenant_due ON public.task USING btree (tenant_id, due_date) WHERE (deleted_at IS NULL)'
  THEN
    RAISE EXCEPTION 'v1 preflight: idx_task_tenant_due differs from the reviewed definition';
  END IF;

  SELECT relation_record.reloptions
  INTO qualification_options
  FROM pg_catalog.pg_class AS relation_record
  WHERE relation_record.oid = 'public.email_qualification'::regclass;

  IF NOT COALESCE(
    qualification_options @> ARRAY[
      'autovacuum_vacuum_insert_threshold=2000',
      'autovacuum_vacuum_insert_scale_factor=0'
    ]::TEXT[],
    FALSE
  ) THEN
    RAISE EXCEPTION
      'v1 preflight: email_qualification lacks the reviewed insert-autovacuum reloptions';
  END IF;
END
$v1_preflight_preexisting_idempotent_effects$;

-- The remaining additive V1 effects must all be absent. This is the apply
-- member, not a partially committed or post-commit restart member.
DO $v1_preflight_missing_effects$
DECLARE
  relation_name TEXT;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY[
    'entity_type_definition',
    'custom_entity_record',
    'atomic_unit_representation_binding',
    'agent_session_wait',
    'agent_subprocess_dispatch',
    'agent_subprocess_result'
  ] LOOP
    IF pg_catalog.to_regclass('public.' || relation_name) IS NOT NULL THEN
      RAISE EXCEPTION
        'v1 preflight: public.% already exists; inspect restart state instead of re-applying',
        relation_name;
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute AS attribute_record
    JOIN pg_catalog.pg_class AS relation_record ON relation_record.oid = attribute_record.attrelid
    JOIN pg_catalog.pg_namespace AS relation_namespace
      ON relation_namespace.oid = relation_record.relnamespace
    WHERE relation_namespace.nspname = 'public'
      AND NOT attribute_record.attisdropped
      AND (
        (relation_record.relname = 'object_ref'
          AND attribute_record.attname = 'entity_type_definition_id')
        OR (relation_record.relname = 'rag_chunk'
          AND attribute_record.attname IN (
            'owner_kind', 'owner_atomic_unit_id', 'owner_head_key', 'owner_head_version',
            'owner_virtual_provider_id', 'owner_virtual_provider_version',
            'owner_subject_object_ref_id', 'owner_primary_scope_object_ref_id',
            'owner_source_object_ref_id', 'owner_source_version', 'owner_source_hash'
          ))
        OR (relation_record.relname = 'agent_session_step'
          AND attribute_record.attname IN (
            'attempt', 'input_hash', 'status', 'checkpoint_json', 'started_at',
            'completed_at', 'core_engine_idempotency_key'
          ))
        OR (relation_record.relname = 'agent_session_run'
          AND attribute_record.attname IN ('lease_owner', 'lease_expires_at', 'lease_generation'))
      )
  ) THEN
    RAISE EXCEPTION
      'v1 preflight: an additive V1 column already exists; inspect restart state instead of re-applying';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS routine_record
    WHERE routine_record.oid =
      'public.heartbeat_claim_enrich_lease(uuid,uuid,text,integer)'::regprocedure
      AND position('enrich_next_retry_at <= v_now' IN routine_record.prosrc) > 0
  ) THEN
    RAISE EXCEPTION
      'v1 preflight: heartbeat failed-retry admission is already present; inspect restart state';
  END IF;
END
$v1_preflight_missing_effects$;

-- Logging children were measured owner/ACL-equal to their parents. The ruling-A
-- step only adds forced tenant RLS; it must not absorb owner or ACL drift.
DO $v1_preflight_logging_authority$
DECLARE
  offender TEXT;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS routine_record
    JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = routine_record.proowner
    WHERE routine_record.oid = 'public.create_monthly_partition(text,date)'::regprocedure
      AND owner_role.rolname = 'postgres'
      AND routine_record.prosecdef
      AND routine_record.proconfig = ARRAY['search_path=public']::TEXT[]
  ) THEN
    RAISE EXCEPTION
      'v1 preflight: create_monthly_partition does not match the measured postgres-owned definer authority';
  END IF;

  SELECT pg_catalog.string_agg(child_relation.relname, ', ' ORDER BY child_relation.relname)
  INTO offender
  FROM pg_catalog.pg_inherits AS inheritance
  JOIN pg_catalog.pg_class AS parent_relation ON parent_relation.oid = inheritance.inhparent
  JOIN pg_catalog.pg_namespace AS parent_namespace ON parent_namespace.oid = parent_relation.relnamespace
  JOIN pg_catalog.pg_class AS child_relation ON child_relation.oid = inheritance.inhrelid
  JOIN pg_catalog.pg_namespace AS child_namespace ON child_namespace.oid = child_relation.relnamespace
  WHERE parent_namespace.nspname = 'public'
    AND child_namespace.nspname = 'public'
    AND parent_relation.relname IN (
      'audit_activity', 'audit_revisions', 'interaction_debug', 'interaction_event'
    )
    AND child_relation.relkind = 'r'
    AND child_relation.relname ~
      ('^' || parent_relation.relname || '_y[0-9]{4}m(0[1-9]|1[0-2])$')
    AND (
      child_relation.relowner <> parent_relation.relowner
      OR child_relation.relacl IS DISTINCT FROM parent_relation.relacl
    );

  IF offender IS NOT NULL THEN
    RAISE EXCEPTION
      'v1 preflight: log children differ from parent owner/ACL authority: %',
      offender;
  END IF;
END
$v1_preflight_logging_authority$;

COMMIT;
