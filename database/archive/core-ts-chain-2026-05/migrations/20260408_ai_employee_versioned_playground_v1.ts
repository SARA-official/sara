/**
 * Migration: AI Employee versioned playground foundation (v1)
 *
 * Adds task/version telemetry and the heartbeat debounce table used by the
 * versioned AI-employee playground.
 */

export const up = `
ALTER TABLE task
  ADD COLUMN IF NOT EXISTS agent_loop_version TEXT NOT NULL DEFAULT 'legacy_A';

ALTER TABLE agent_session
  ADD COLUMN IF NOT EXISTS agent_loop_version TEXT NOT NULL DEFAULT 'legacy_A';

ALTER TABLE agent_session_run
  ADD COLUMN IF NOT EXISTS agent_loop_version TEXT NOT NULL DEFAULT 'legacy_A';

ALTER TABLE action_log
  ADD COLUMN IF NOT EXISTS agent_loop_version TEXT NOT NULL DEFAULT 'legacy_A';

CREATE TABLE IF NOT EXISTS ai_employee_task_trigger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  task_id UUID NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  agent_id UUID NOT NULL REFERENCES agent(id) ON DELETE CASCADE,
  agent_loop_version TEXT NOT NULL DEFAULT 'legacy_A',
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_task_updated_at TIMESTAMPTZ NOT NULL,
  last_observed_actor_type TEXT NULL,
  last_observed_actor_id UUID NULL,
  stable_heartbeat_count INT NOT NULL DEFAULT 0,
  last_dispatched_at TIMESTAMPTZ NULL,
  last_dispatch_reason TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, task_id, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_ai_employee_task_trigger_tenant_task
  ON ai_employee_task_trigger (tenant_id, task_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_ai_employee_task_trigger_tenant_agent
  ON ai_employee_task_trigger (tenant_id, agent_id, updated_at DESC);

CREATE OR REPLACE FUNCTION ai_employee_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ai_employee_task_trigger_set_updated_at ON ai_employee_task_trigger;
CREATE TRIGGER ai_employee_task_trigger_set_updated_at
BEFORE UPDATE ON ai_employee_task_trigger
FOR EACH ROW
EXECUTE FUNCTION ai_employee_touch_updated_at();
`

export const down = `
DROP TRIGGER IF EXISTS ai_employee_task_trigger_set_updated_at ON ai_employee_task_trigger;
DROP FUNCTION IF EXISTS ai_employee_touch_updated_at();

DROP INDEX IF EXISTS idx_ai_employee_task_trigger_tenant_agent;
DROP INDEX IF EXISTS idx_ai_employee_task_trigger_tenant_task;
DROP TABLE IF EXISTS ai_employee_task_trigger;

ALTER TABLE action_log DROP COLUMN IF EXISTS agent_loop_version;
ALTER TABLE agent_session_run DROP COLUMN IF EXISTS agent_loop_version;
ALTER TABLE agent_session DROP COLUMN IF EXISTS agent_loop_version;
ALTER TABLE task DROP COLUMN IF EXISTS agent_loop_version;
`
