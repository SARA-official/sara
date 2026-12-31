-- The reviewed durability source runs as the NOBYPASSRLS migration owner,
-- while agent_session_step has FORCE ROW LEVEL SECURITY and no owner policy.
-- Its historical-row UPDATE statements therefore cannot see the rows. Schema
-- V1 repeats only that reviewed backfill under the direct cutover authority.
--
-- The precondition accepts either the untouched default state or the exact
-- reviewed final state. Any live/partial lifecycle shape fails closed. Under
-- the required writer pause and preserved-projection proof, the operation is
-- idempotent and limited to the intended pre-contract rows.

DO $schema_v1_agent_step_backfill_precondition$
BEGIN
  IF session_user <> current_user
    OR current_user <> 'supabase_admin'
    OR NOT (SELECT role_record.rolsuper
            FROM pg_catalog.pg_roles AS role_record
            WHERE role_record.rolname = current_user)
  THEN
    RAISE EXCEPTION
      'schema-v1 agent_session_step finalization requires direct supabase_admin';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation_record
    JOIN pg_catalog.pg_namespace AS relation_namespace
      ON relation_namespace.oid = relation_record.relnamespace
    JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = relation_record.relowner
    WHERE relation_namespace.nspname = 'public'
      AND relation_record.relname = 'agent_session_step'
      AND relation_record.relkind = 'r'
      AND relation_record.relrowsecurity
      AND relation_record.relforcerowsecurity
      AND owner_role.rolname = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION
      'schema-v1 agent_session_step finalization requires the reviewed owner and forced RLS';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM (VALUES
      ('status', 'text', 'NO'),
      ('started_at', 'timestamp with time zone', 'YES'),
      ('completed_at', 'timestamp with time zone', 'YES'),
      ('result_json', 'jsonb', 'NO'),
      ('latency_ms', 'integer', 'NO'),
      ('created_at', 'timestamp with time zone', 'NO')
    ) AS expected(column_name, data_type, is_nullable)
    WHERE NOT EXISTS (
      SELECT 1
      FROM information_schema.columns AS column_record
      WHERE column_record.table_schema = 'public'
        AND column_record.table_name = 'agent_session_step'
        AND column_record.column_name = expected.column_name
        AND column_record.data_type = expected.data_type
        AND column_record.is_nullable = expected.is_nullable
    )
  ) THEN
    RAISE EXCEPTION
      'schema-v1 agent_session_step finalization column prerequisites differ';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.agent_session_step
    WHERE CASE
      WHEN status = 'unknown'
        AND started_at IS NULL
        AND completed_at IS NULL
        THEN FALSE
      WHEN status = 'completed'
        AND completed_at IS NOT DISTINCT FROM created_at
        AND started_at IS NOT DISTINCT FROM
          created_at - pg_catalog.make_interval(secs => latency_ms / 1000.0)
        THEN FALSE
      ELSE TRUE
    END
  ) THEN
    RAISE EXCEPTION
      'schema-v1 agent_session_step finalization found a live or partial lifecycle state';
  END IF;
END
$schema_v1_agent_step_backfill_precondition$;

UPDATE public.agent_session_step
SET status = CASE WHEN result_json IS NOT NULL THEN 'completed' ELSE 'unknown' END
WHERE status = 'unknown'
  AND started_at IS NULL
  AND completed_at IS NULL;

UPDATE public.agent_session_step
SET
  completed_at = created_at,
  started_at = created_at - pg_catalog.make_interval(secs => latency_ms / 1000.0)
WHERE status = 'completed'
  AND started_at IS NULL
  AND completed_at IS NULL;

DO $schema_v1_agent_step_backfill_postcondition$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.agent_session_step
    WHERE status <> 'completed'
      OR completed_at IS DISTINCT FROM created_at
      OR started_at IS DISTINCT FROM
        created_at - pg_catalog.make_interval(secs => latency_ms / 1000.0)
  ) THEN
    RAISE EXCEPTION
      'schema-v1 agent_session_step finalization did not reach the reviewed backfill state';
  END IF;
END
$schema_v1_agent_step_backfill_postcondition$;
