-- Schema-V1 closes the historical exception that left this CHECK constraint
-- NOT VALID. The exact definition and owning role are prerequisites: this
-- step may validate the reviewed constraint, but it may not replace or widen
-- it. VALIDATE CONSTRAINT scans existing rows without changing row data and
-- remains safe when the constraint is already valid.

DO $schema_v1_tool_scope_constraint_precondition$
DECLARE
  actual_definition TEXT;
  actual_owner TEXT;
  actual_type "char";
  actual_no_inherit BOOLEAN;
BEGIN
  SELECT
    pg_catalog.regexp_replace(
      pg_catalog.pg_get_constraintdef(constraint_record.oid, FALSE),
      ' NOT VALID$',
      ''
    ),
    owner_role.rolname,
    constraint_record.contype,
    constraint_record.connoinherit
  INTO actual_definition, actual_owner, actual_type, actual_no_inherit
  FROM pg_catalog.pg_constraint AS constraint_record
  JOIN pg_catalog.pg_class AS relation_record
    ON relation_record.oid = constraint_record.conrelid
  JOIN pg_catalog.pg_namespace AS relation_namespace
    ON relation_namespace.oid = relation_record.relnamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = relation_record.relowner
  WHERE relation_namespace.nspname = 'public'
    AND relation_record.relname = 'agent_session_run'
    AND constraint_record.conname = 'agent_session_run_tool_scope_snapshot_object';

  IF actual_definition IS DISTINCT FROM
      'CHECK ((jsonb_typeof(tool_scope_snapshot_json) = ''object''::text))'
    OR actual_owner IS DISTINCT FROM 'sara_migration_admin'
    OR actual_type IS DISTINCT FROM 'c'::"char"
    OR actual_no_inherit IS DISTINCT FROM FALSE
  THEN
    RAISE EXCEPTION
      'schema-v1 finalization: agent_session_run_tool_scope_snapshot_object prerequisite differs (definition %, owner %, type %, no_inherit %)',
      actual_definition,
      actual_owner,
      actual_type,
      actual_no_inherit;
  END IF;
END
$schema_v1_tool_scope_constraint_precondition$;

ALTER TABLE public.agent_session_run
  VALIDATE CONSTRAINT agent_session_run_tool_scope_snapshot_object;

DO $schema_v1_tool_scope_constraint_postcondition$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint AS constraint_record
    WHERE constraint_record.conrelid = 'public.agent_session_run'::regclass
      AND constraint_record.conname = 'agent_session_run_tool_scope_snapshot_object'
      AND constraint_record.contype = 'c'
      AND constraint_record.convalidated
      AND NOT constraint_record.connoinherit
      AND pg_catalog.pg_get_constraintdef(constraint_record.oid, FALSE) =
        'CHECK ((jsonb_typeof(tool_scope_snapshot_json) = ''object''::text))'
  ) THEN
    RAISE EXCEPTION
      'schema-v1 finalization: agent_session_run_tool_scope_snapshot_object was not validated exactly';
  END IF;
END
$schema_v1_tool_scope_constraint_postcondition$;
