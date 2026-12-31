-- Schema-V1 cutover -- read-only restart-state classifier.
--
-- The wrapper must route only these states:
--   apply_candidate              -> preflight, pre-data evidence, upgrade
--   verification_candidate       -> verify-data and marker registration only
--   marker_present_requires_validation -> validate marker/package; never apply
--   inconsistent                -> stop for review
--
-- This classifier is intentionally a sentinel, not a substitute for the full
-- preflight or independent verifier. Its purpose is to prevent a crash after a
-- committed delta from causing a second DDL application.

\set ON_ERROR_STOP on
\set QUIET on
\pset format unaligned
\pset tuples_only on

BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED READ ONLY NOT DEFERRABLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL statement_timeout = '2min';
SET LOCAL lock_timeout = '2s';

WITH
expected_relations(relation_name) AS (
  VALUES
    ('entity_type_definition'),
    ('custom_entity_record'),
    ('atomic_unit_representation_binding'),
    ('agent_session_wait'),
    ('agent_subprocess_dispatch'),
    ('agent_subprocess_result')
),
expected_columns(table_name, column_name) AS (
  VALUES
    ('object_ref', 'entity_type_definition_id'),
    ('rag_chunk', 'owner_kind'),
    ('rag_chunk', 'owner_atomic_unit_id'),
    ('rag_chunk', 'owner_head_key'),
    ('rag_chunk', 'owner_head_version'),
    ('rag_chunk', 'owner_virtual_provider_id'),
    ('rag_chunk', 'owner_virtual_provider_version'),
    ('rag_chunk', 'owner_subject_object_ref_id'),
    ('rag_chunk', 'owner_primary_scope_object_ref_id'),
    ('rag_chunk', 'owner_source_object_ref_id'),
    ('rag_chunk', 'owner_source_version'),
    ('rag_chunk', 'owner_source_hash'),
    ('agent_session_step', 'attempt'),
    ('agent_session_step', 'input_hash'),
    ('agent_session_step', 'status'),
    ('agent_session_step', 'checkpoint_json'),
    ('agent_session_step', 'started_at'),
    ('agent_session_step', 'completed_at'),
    ('agent_session_step', 'core_engine_idempotency_key'),
    ('agent_session_run', 'lease_owner'),
    ('agent_session_run', 'lease_expires_at'),
    ('agent_session_run', 'lease_generation')
),
expected_environment(table_name, constraint_name, before_definition, after_definition) AS (
  VALUES
    (
      'agent_session_run',
      'agent_session_run_ingress_environment_check',
      'CHECK (((ingress_environment IS NULL) OR (ingress_environment = ANY (ARRAY[''production''::text, ''dev''::text]))))',
      'CHECK (((ingress_environment IS NULL) OR (ingress_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))'
    ),
    (
      'agent_session_run',
      'agent_session_run_last_worker_environment_check',
      'CHECK (((last_worker_environment IS NULL) OR (last_worker_environment = ANY (ARRAY[''production''::text, ''dev''::text]))))',
      'CHECK (((last_worker_environment IS NULL) OR (last_worker_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))'
    ),
    (
      'chat_turn',
      'chat_turn_ingress_environment_check',
      'CHECK (((ingress_environment IS NULL) OR (ingress_environment = ANY (ARRAY[''production''::text, ''dev''::text]))))',
      'CHECK (((ingress_environment IS NULL) OR (ingress_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))'
    ),
    (
      'chat_turn',
      'chat_turn_last_worker_environment_check',
      'CHECK (((last_worker_environment IS NULL) OR (last_worker_environment = ANY (ARRAY[''production''::text, ''dev''::text]))))',
      'CHECK (((last_worker_environment IS NULL) OR (last_worker_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))'
    ),
    (
      'tool_broker_run',
      'tool_broker_run_ingress_environment_check',
      'CHECK (((ingress_environment IS NULL) OR (ingress_environment = ANY (ARRAY[''production''::text, ''dev''::text]))))',
      'CHECK (((ingress_environment IS NULL) OR (ingress_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))'
    ),
    (
      'tool_broker_run',
      'tool_broker_run_last_worker_environment_check',
      'CHECK (((last_worker_environment IS NULL) OR (last_worker_environment = ANY (ARRAY[''production''::text, ''dev''::text]))))',
      'CHECK (((last_worker_environment IS NULL) OR (last_worker_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))'
    ),
    (
      'workplanner_run',
      'workplanner_run_ingress_environment_check',
      'CHECK (((ingress_environment IS NULL) OR (ingress_environment = ANY (ARRAY[''production''::text, ''dev''::text]))))',
      'CHECK (((ingress_environment IS NULL) OR (ingress_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))'
    ),
    (
      'workplanner_run',
      'workplanner_run_worker_environment_check',
      'CHECK (((last_worker_environment IS NULL) OR (last_worker_environment = ANY (ARRAY[''production''::text, ''dev''::text]))))',
      'CHECK (((last_worker_environment IS NULL) OR (last_worker_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))'
    )
),
facts AS (
  SELECT
    pg_catalog.to_regclass('public.sara_v1_epoch') IS NOT NULL AS marker_present,
    (SELECT count(*) FROM expected_relations
      WHERE pg_catalog.to_regclass('public.' || relation_name) IS NOT NULL) AS relation_count,
    (SELECT count(*)
     FROM expected_columns AS expected
     WHERE EXISTS (
       SELECT 1
       FROM pg_catalog.pg_attribute AS attribute_record
       JOIN pg_catalog.pg_class AS relation_record ON relation_record.oid = attribute_record.attrelid
       JOIN pg_catalog.pg_namespace AS relation_namespace
         ON relation_namespace.oid = relation_record.relnamespace
       WHERE relation_namespace.nspname = 'public'
         AND relation_record.relname = expected.table_name
         AND attribute_record.attname = expected.column_name
         AND NOT attribute_record.attisdropped
     )) AS column_count,
    (SELECT count(*)
     FROM expected_environment AS expected
     JOIN pg_catalog.pg_constraint AS constraint_record
       ON constraint_record.conrelid = pg_catalog.to_regclass('public.' || expected.table_name)
      AND constraint_record.conname = expected.constraint_name
      AND constraint_record.contype = 'c'
      AND constraint_record.convalidated
      AND pg_catalog.pg_get_constraintdef(constraint_record.oid, FALSE) = expected.before_definition
    ) AS before_environment_count,
    (SELECT count(*)
     FROM expected_environment AS expected
     JOIN pg_catalog.pg_constraint AS constraint_record
       ON constraint_record.conrelid = pg_catalog.to_regclass('public.' || expected.table_name)
      AND constraint_record.conname = expected.constraint_name
      AND constraint_record.contype = 'c'
      AND constraint_record.convalidated
      AND pg_catalog.pg_get_constraintdef(constraint_record.oid, FALSE) = expected.after_definition
    ) AS after_environment_count,
    EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc AS routine_record
      WHERE routine_record.oid = pg_catalog.to_regprocedure(
        'public.heartbeat_claim_enrich_lease(uuid,uuid,text,integer)'
      )
        AND position('enrich_next_retry_at <= v_now' IN routine_record.prosrc) > 0
    ) AS heartbeat_after
)
SELECT pg_catalog.jsonb_build_object(
  'schema', 'sara.schema-v1-adoption-state.v1',
  'database', current_database(),
  'database_oid', (SELECT database_record.oid
                   FROM pg_catalog.pg_database AS database_record
                   WHERE database_record.datname = current_database()),
  'system_identifier', (pg_catalog.pg_control_system()).system_identifier::TEXT,
  'session_user', session_user,
  'current_user', current_user,
  'state', CASE
    WHEN marker_present THEN 'marker_present_requires_validation'
    WHEN relation_count = 6
      AND column_count = 22
      AND after_environment_count = 8
      AND heartbeat_after
      THEN 'verification_candidate'
    WHEN relation_count = 0
      AND column_count = 0
      AND before_environment_count = 8
      AND NOT heartbeat_after
      THEN 'apply_candidate'
    ELSE 'inconsistent'
  END,
  'sentinels', pg_catalog.jsonb_build_object(
    'marker_present', marker_present,
    'relations_after', relation_count,
    'columns_after', column_count,
    'environment_before', before_environment_count,
    'environment_after', after_environment_count,
    'heartbeat_after', heartbeat_after
  )
)::TEXT
FROM facts;

COMMIT;
