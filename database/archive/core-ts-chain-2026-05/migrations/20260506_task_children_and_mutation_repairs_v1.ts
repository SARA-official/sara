/**
 * Task children and task-tool mutation repairs v1.
 *
 * Adds explicit parent-child task linkage for complex work breakdowns and a
 * durable repair ledger for failed task-tool mutations. Child tasks are normal
 * board tasks; parent_task_id only adds hierarchy.
 */

export const up = `
ALTER TABLE task
  ADD COLUMN IF NOT EXISTS parent_task_id UUID NULL;

CREATE INDEX IF NOT EXISTS idx_task_tenant_parent_status
  ON task(tenant_id, parent_task_id, status, updated_at DESC)
  WHERE deleted_at IS NULL AND parent_task_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_task_id_tenant
  ON task(id, tenant_id);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'fk_task_parent_tenant'
      AND conrelid = 'task'::regclass
  ) THEN
    ALTER TABLE task
      ADD CONSTRAINT fk_task_parent_tenant
      FOREIGN KEY (parent_task_id, tenant_id)
      REFERENCES task(id, tenant_id)
      ON DELETE SET NULL
      NOT VALID;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS agent_tool_mutation_repair (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  session_id UUID NULL REFERENCES agent_session(id) ON DELETE SET NULL,
  run_id UUID NULL REFERENCES agent_session_run(id) ON DELETE SET NULL,
  step_id UUID NULL REFERENCES agent_session_step(id) ON DELETE SET NULL,
  tool_call_id TEXT NULL,
  tool_name TEXT NOT NULL,
  source_type TEXT NOT NULL DEFAULT 'task',
  parent_task_id UUID NULL,
  target_task_id UUID NULL,
  result_entity_type TEXT NULL,
  result_entity_id UUID NULL,
  original_input_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  normalized_input_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_json JSONB NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_retry_at TIMESTAMPTZ NULL,
  last_attempt_at TIMESTAMPTZ NULL,
  resolved_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT agent_tool_mutation_repair_status_check CHECK (
    status IN ('pending', 'retrying', 'succeeded', 'failed', 'reconciled', 'blocked')
  ),
  CONSTRAINT agent_tool_mutation_repair_source_check CHECK (
    source_type IN ('task')
  ),
  CONSTRAINT agent_tool_mutation_repair_original_object CHECK (
    jsonb_typeof(original_input_json) = 'object'
  ),
  CONSTRAINT agent_tool_mutation_repair_normalized_object CHECK (
    jsonb_typeof(normalized_input_json) = 'object'
  )
);

CREATE INDEX IF NOT EXISTS idx_agent_tool_mutation_repair_pending
  ON agent_tool_mutation_repair(tenant_id, status, next_retry_at, created_at)
  WHERE status IN ('pending', 'retrying');

CREATE INDEX IF NOT EXISTS idx_agent_tool_mutation_repair_task
  ON agent_tool_mutation_repair(tenant_id, parent_task_id, created_at DESC)
  WHERE parent_task_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_agent_tool_mutation_repair_session
  ON agent_tool_mutation_repair(tenant_id, session_id, run_id, created_at DESC)
  WHERE session_id IS NOT NULL;

CREATE OR REPLACE FUNCTION sync_agent_tool_mutation_repair_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_agent_tool_mutation_repair_updated_at ON agent_tool_mutation_repair;
CREATE TRIGGER trg_agent_tool_mutation_repair_updated_at
BEFORE UPDATE ON agent_tool_mutation_repair
FOR EACH ROW
EXECUTE FUNCTION sync_agent_tool_mutation_repair_updated_at();

COMMENT ON COLUMN task.parent_task_id IS 'Nullable parent task for complex work breakdown. Child tasks remain normal board tasks.';
COMMENT ON TABLE agent_tool_mutation_repair IS 'Durable ledger for failed intended task-tool mutations that must be retried, reconciled, or surfaced.';
`

export const down = `
DROP TRIGGER IF EXISTS trg_agent_tool_mutation_repair_updated_at ON agent_tool_mutation_repair;
DROP FUNCTION IF EXISTS sync_agent_tool_mutation_repair_updated_at();
DROP INDEX IF EXISTS idx_agent_tool_mutation_repair_session;
DROP INDEX IF EXISTS idx_agent_tool_mutation_repair_task;
DROP INDEX IF EXISTS idx_agent_tool_mutation_repair_pending;
DROP TABLE IF EXISTS agent_tool_mutation_repair;

ALTER TABLE task DROP CONSTRAINT IF EXISTS fk_task_parent_tenant;
DROP INDEX IF EXISTS uq_task_id_tenant;
DROP INDEX IF EXISTS idx_task_tenant_parent_status;
ALTER TABLE task DROP COLUMN IF EXISTS parent_task_id;
`
