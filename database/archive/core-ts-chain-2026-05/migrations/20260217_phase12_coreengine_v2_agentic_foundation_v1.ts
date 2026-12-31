/**
 * Migration: Phase 12 CoreEngine v2 Agentic Foundation
 * Adds agentic runtime state machine tables, process triage queue, and cost governance fields.
 */

export const up = `
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'agent_run_status_enum') THEN
    CREATE TYPE agent_run_status_enum AS ENUM (
      'planning',
      'running',
      'paused',
      'needs_input',
      'completed',
      'failed'
    );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'agent_todo_status_enum') THEN
    CREATE TYPE agent_todo_status_enum AS ENUM (
      'pending',
      'in_progress',
      'done',
      'failed',
      'skipped'
    );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'agent_step_phase_enum') THEN
    CREATE TYPE agent_step_phase_enum AS ENUM (
      'observe',
      'plan',
      'act',
      'reflect'
    );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'agent_event_type_enum') THEN
    CREATE TYPE agent_event_type_enum AS ENUM (
      'user_pause',
      'user_resume',
      'user_stop',
      'user_update_plan',
      'user_answer'
    );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'agent_event_status_enum') THEN
    CREATE TYPE agent_event_status_enum AS ENUM ('pending', 'processed');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'process_queue_source_enum') THEN
    CREATE TYPE process_queue_source_enum AS ENUM ('user', 'routine', 'reactive', 'system');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'process_queue_status_enum') THEN
    CREATE TYPE process_queue_status_enum AS ENUM ('queued', 'running', 'deferred', 'done');
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS agent_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  created_by UUID NOT NULL,
  goal TEXT NOT NULL,
  status agent_run_status_enum NOT NULL DEFAULT 'planning',
  hat_id UUID NULL REFERENCES hats(id) ON DELETE SET NULL,
  acting_agent_id UUID NULL REFERENCES agent(id) ON DELETE SET NULL,
  current_step INT NOT NULL DEFAULT 0,
  max_steps INT NOT NULL DEFAULT 25,
  memory_context JSONB NOT NULL DEFAULT '{}'::jsonb,
  total_cost_microcents BIGINT NOT NULL DEFAULT 0,
  budget_limit_microcents BIGINT NOT NULL DEFAULT 0,
  lease_owner TEXT NULL,
  lease_expires_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agent_runs_tenant_status
  ON agent_runs (tenant_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_runs_tenant_hat
  ON agent_runs (tenant_id, hat_id, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_todos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  status agent_todo_status_enum NOT NULL DEFAULT 'pending',
  dependency_ids UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  assigned_agent_id UUID NULL REFERENCES agent(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agent_todos_run_status
  ON agent_todos (run_id, status, created_at ASC);

CREATE TABLE IF NOT EXISTS agent_steps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  step_number INT NOT NULL,
  phase agent_step_phase_enum NOT NULL,
  agent_id UUID NOT NULL REFERENCES agent(id) ON DELETE RESTRICT,
  hat_id UUID NULL REFERENCES hats(id) ON DELETE SET NULL,
  reasoning_summary TEXT NOT NULL DEFAULT '',
  intent_key TEXT NULL,
  intent_payload JSONB NULL,
  intent_result JSONB NULL,
  action_log_id UUID NULL REFERENCES action_log(id) ON DELETE SET NULL,
  token_usage_input INT NOT NULL DEFAULT 0,
  token_usage_output INT NOT NULL DEFAULT 0,
  model_used TEXT NOT NULL DEFAULT '',
  cost_estimate_microcents BIGINT NOT NULL DEFAULT 0,
  injection_hash TEXT NULL,
  hat_injection_hash TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (run_id, step_number)
);

CREATE INDEX IF NOT EXISTS idx_agent_steps_run_step
  ON agent_steps (run_id, step_number DESC);

CREATE INDEX IF NOT EXISTS idx_agent_steps_run_phase
  ON agent_steps (run_id, phase, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_steps_injection_hash
  ON agent_steps (run_id, injection_hash);

CREATE TABLE IF NOT EXISTS agent_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  type agent_event_type_enum NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status agent_event_status_enum NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agent_events_run_status
  ON agent_events (run_id, status, created_at ASC);

CREATE TABLE IF NOT EXISTS process_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  source process_queue_source_enum NOT NULL,
  source_ref TEXT NULL,
  hat_id UUID NULL REFERENCES hats(id) ON DELETE SET NULL,
  urgency_score INT NOT NULL DEFAULT 0,
  importance_score INT NOT NULL DEFAULT 0,
  effort_score INT NOT NULL DEFAULT 0,
  risk_score INT NOT NULL DEFAULT 0,
  status process_queue_status_enum NOT NULL DEFAULT 'queued',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_process_queue_tenant_status
  ON process_queue (tenant_id, status, created_at ASC);

CREATE OR REPLACE FUNCTION agentic_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS agent_runs_set_updated_at ON agent_runs;
CREATE TRIGGER agent_runs_set_updated_at
BEFORE UPDATE ON agent_runs
FOR EACH ROW
EXECUTE FUNCTION agentic_touch_updated_at();

DROP TRIGGER IF EXISTS agent_todos_set_updated_at ON agent_todos;
CREATE TRIGGER agent_todos_set_updated_at
BEFORE UPDATE ON agent_todos
FOR EACH ROW
EXECUTE FUNCTION agentic_touch_updated_at();

DROP TRIGGER IF EXISTS process_queue_set_updated_at ON process_queue;
CREATE TRIGGER process_queue_set_updated_at
BEFORE UPDATE ON process_queue
FOR EACH ROW
EXECUTE FUNCTION agentic_touch_updated_at();
`

export const down = `
DROP TRIGGER IF EXISTS process_queue_set_updated_at ON process_queue;
DROP TRIGGER IF EXISTS agent_todos_set_updated_at ON agent_todos;
DROP TRIGGER IF EXISTS agent_runs_set_updated_at ON agent_runs;
DROP FUNCTION IF EXISTS agentic_touch_updated_at();

DROP INDEX IF EXISTS idx_process_queue_tenant_status;
DROP TABLE IF EXISTS process_queue;

DROP INDEX IF EXISTS idx_agent_events_run_status;
DROP TABLE IF EXISTS agent_events;

DROP INDEX IF EXISTS idx_agent_steps_run_phase;
DROP INDEX IF EXISTS idx_agent_steps_run_step;
DROP TABLE IF EXISTS agent_steps;

DROP INDEX IF EXISTS idx_agent_todos_run_status;
DROP TABLE IF EXISTS agent_todos;

DROP INDEX IF EXISTS idx_agent_runs_tenant_hat;
DROP INDEX IF EXISTS idx_agent_runs_tenant_status;
DROP TABLE IF EXISTS agent_runs;

DROP TYPE IF EXISTS process_queue_status_enum;
DROP TYPE IF EXISTS process_queue_source_enum;
DROP TYPE IF EXISTS agent_event_status_enum;
DROP TYPE IF EXISTS agent_event_type_enum;
DROP TYPE IF EXISTS agent_step_phase_enum;
DROP TYPE IF EXISTS agent_todo_status_enum;
DROP TYPE IF EXISTS agent_run_status_enum;
`
