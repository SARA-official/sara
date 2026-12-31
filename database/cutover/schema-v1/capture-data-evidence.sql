-- Schema-V1 cutover -- private pre/post data-preservation evidence.
--
-- Run once immediately before upgrade.sql and once after it commits, while
-- writers remain paused. The wrapper stores both one-line JSON results in the
-- protected cutover evidence directory and requires the complete `tables`
-- arrays to be byte-identical. Only counts and SHA-256 hashes of ordered primary
-- key sets and preserved row projections leave the database; no tenant data or
-- primary key value is emitted. Columns introduced or intentionally backfilled
-- by this cutover are excluded from the preserved projection.

\set ON_ERROR_STOP on
\set QUIET on
\pset format unaligned
\pset tuples_only on

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY NOT DEFERRABLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL statement_timeout = '15min';
SET LOCAL lock_timeout = '2s';
SET LOCAL timezone = 'UTC';

WITH table_names(table_name) AS (
  VALUES
    ('agent_session'),
    ('agent_session_run'),
    ('agent_session_step'),
    ('audit_activity'),
    ('audit_revisions'),
    ('board_membership'),
    ('board_membership_origin'),
    ('board_scope'),
    ('board_view'),
    ('board_view_item_position'),
    ('chat_turn'),
    ('email_qualification'),
    ('interaction_debug'),
    ('interaction_event'),
    ('object_ref'),
    ('rag_chunk'),
    ('task'),
    ('tenant'),
    ('tool_broker_run'),
    ('workplanner_run')
),
preserved_rows(table_name, primary_key, preserved_row) AS (
  SELECT 'agent_session', row_record.id::TEXT, pg_catalog.to_jsonb(row_record)
  FROM public.agent_session AS row_record
  UNION ALL
  SELECT 'agent_session_run', row_record.id::TEXT,
    pg_catalog.to_jsonb(row_record) - ARRAY[
      'lease_owner', 'lease_expires_at', 'lease_generation'
    ]::TEXT[]
  FROM public.agent_session_run AS row_record
  UNION ALL
  SELECT 'agent_session_step', row_record.id::TEXT,
    pg_catalog.to_jsonb(row_record) - ARRAY[
      'attempt', 'input_hash', 'status', 'checkpoint_json', 'started_at',
      'completed_at', 'core_engine_idempotency_key'
    ]::TEXT[]
  FROM public.agent_session_step AS row_record
  UNION ALL
  SELECT 'audit_activity',
    pg_catalog.jsonb_build_array(row_record.created_at, row_record.id)::TEXT,
    pg_catalog.to_jsonb(row_record)
  FROM public.audit_activity AS row_record
  UNION ALL
  SELECT 'audit_revisions',
    pg_catalog.jsonb_build_array(row_record.created_at, row_record.id)::TEXT,
    pg_catalog.to_jsonb(row_record)
  FROM public.audit_revisions AS row_record
  UNION ALL
  SELECT 'board_membership', row_record.id::TEXT, pg_catalog.to_jsonb(row_record)
  FROM public.board_membership AS row_record
  UNION ALL
  SELECT 'board_membership_origin', row_record.id::TEXT, pg_catalog.to_jsonb(row_record)
  FROM public.board_membership_origin AS row_record
  UNION ALL
  SELECT 'board_scope', row_record.id::TEXT, pg_catalog.to_jsonb(row_record)
  FROM public.board_scope AS row_record
  UNION ALL
  SELECT 'board_view', row_record.id::TEXT, pg_catalog.to_jsonb(row_record)
  FROM public.board_view AS row_record
  UNION ALL
  SELECT 'board_view_item_position', row_record.id::TEXT, pg_catalog.to_jsonb(row_record)
  FROM public.board_view_item_position AS row_record
  UNION ALL
  SELECT 'chat_turn', row_record.id::TEXT, pg_catalog.to_jsonb(row_record)
  FROM public.chat_turn AS row_record
  UNION ALL
  SELECT 'email_qualification', row_record.id::TEXT, pg_catalog.to_jsonb(row_record)
  FROM public.email_qualification AS row_record
  UNION ALL
  SELECT 'interaction_debug',
    pg_catalog.jsonb_build_array(row_record.created_at, row_record.id)::TEXT,
    pg_catalog.to_jsonb(row_record)
  FROM public.interaction_debug AS row_record
  UNION ALL
  SELECT 'interaction_event',
    pg_catalog.jsonb_build_array(row_record.created_at, row_record.id)::TEXT,
    pg_catalog.to_jsonb(row_record)
  FROM public.interaction_event AS row_record
  UNION ALL
  SELECT 'object_ref', row_record.id::TEXT,
    pg_catalog.to_jsonb(row_record) - 'entity_type_definition_id'
  FROM public.object_ref AS row_record
  UNION ALL
  SELECT 'rag_chunk', row_record.id::TEXT,
    pg_catalog.to_jsonb(row_record) - ARRAY[
      'owner_kind', 'owner_atomic_unit_id', 'owner_head_key',
      'owner_head_version', 'owner_virtual_provider_id',
      'owner_virtual_provider_version', 'owner_subject_object_ref_id',
      'owner_primary_scope_object_ref_id', 'owner_source_object_ref_id',
      'owner_source_version', 'owner_source_hash'
    ]::TEXT[]
  FROM public.rag_chunk AS row_record
  UNION ALL
  SELECT 'task', row_record.id::TEXT, pg_catalog.to_jsonb(row_record)
  FROM public.task AS row_record
  UNION ALL
  SELECT 'tenant', row_record.id::TEXT, pg_catalog.to_jsonb(row_record)
  FROM public.tenant AS row_record
  UNION ALL
  SELECT 'tool_broker_run', row_record.id::TEXT, pg_catalog.to_jsonb(row_record)
  FROM public.tool_broker_run AS row_record
  UNION ALL
  SELECT 'workplanner_run', row_record.id::TEXT, pg_catalog.to_jsonb(row_record)
  FROM public.workplanner_run AS row_record
),
table_evidence(table_name, row_count, primary_key_sha256, preserved_row_sha256) AS (
  SELECT table_record.table_name,
    count(row_record.primary_key)::TEXT,
    pg_catalog.encode(extensions.digest(
      COALESCE(pg_catalog.string_agg(
        row_record.primary_key,
        E'\n' ORDER BY row_record.primary_key
      ), ''),
      'sha256'
    ), 'hex'),
    pg_catalog.encode(extensions.digest(
      COALESCE(pg_catalog.string_agg(
        pg_catalog.encode(
          extensions.digest(row_record.preserved_row::TEXT, 'sha256'),
          'hex'
        ),
        E'\n' ORDER BY row_record.primary_key
      ), ''),
      'sha256'
    ), 'hex')
  FROM table_names AS table_record
  LEFT JOIN preserved_rows AS row_record USING (table_name)
  GROUP BY table_record.table_name
)
SELECT pg_catalog.jsonb_build_object(
  'schema', 'sara.schema-v1-data-evidence.v1',
  'database', current_database(),
  'database_oid', (SELECT database_record.oid
                   FROM pg_catalog.pg_database AS database_record
                   WHERE database_record.datname = current_database()),
  'system_identifier', (pg_catalog.pg_control_system()).system_identifier::TEXT,
  'captured_at', pg_catalog.clock_timestamp(),
  'comparison_contract', 'tables_exact',
  'tables', pg_catalog.jsonb_agg(
    pg_catalog.jsonb_build_object(
      'table', table_name,
      'row_count', row_count,
      'primary_key_sha256', primary_key_sha256,
      'preserved_row_sha256', preserved_row_sha256
    ) ORDER BY table_name
  )
)::TEXT
FROM table_evidence;

COMMIT;
