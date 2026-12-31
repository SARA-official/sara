/**
 * Migration: Workflow Builder v1
 *
 * Adds graph authoring + compiled IR persistence, run pinning metadata,
 * and optional node-level trace events for explainability.
 */

export const up = `
CREATE TABLE IF NOT EXISTS automation_graph (
  automation_id UUID PRIMARY KEY REFERENCES automation(id) ON DELETE CASCADE,
  graph_json JSONB NOT NULL,
  graph_hash TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_automation_graph_hash
  ON automation_graph (graph_hash, updated_at DESC);

CREATE TABLE IF NOT EXISTS automation_compiled (
  automation_id UUID PRIMARY KEY REFERENCES automation(id) ON DELETE CASCADE,
  compiled_version INTEGER NOT NULL DEFAULT 1,
  compiled_ir JSONB NOT NULL,
  compiled_hash TEXT NOT NULL,
  compiled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  compiler_meta JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_automation_compiled_hash
  ON automation_compiled (compiled_hash, compiled_at DESC);

ALTER TABLE automation_run
  ADD COLUMN IF NOT EXISTS user_id UUID NULL,
  ADD COLUMN IF NOT EXISTS hat_id UUID NULL REFERENCES hats(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS effective_config_hash TEXT NULL,
  ADD COLUMN IF NOT EXISTS graph_hash TEXT NULL,
  ADD COLUMN IF NOT EXISTS compiled_hash TEXT NULL,
  ADD COLUMN IF NOT EXISTS inputs_snapshot JSONB NULL;

CREATE INDEX IF NOT EXISTS idx_automation_run_tenant_automation_started
  ON automation_run (tenant_id, automation_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_automation_run_tenant_hat_started
  ON automation_run (tenant_id, hat_id, started_at DESC);

ALTER TABLE automation_run_item
  ADD COLUMN IF NOT EXISTS approval_blocked_by_action_log_id UUID NULL REFERENCES action_log(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_automation_run_item_approval_block
  ON automation_run_item (automation_run_id, approval_blocked_by_action_log_id);

CREATE TABLE IF NOT EXISTS automation_trace_event (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  automation_run_id UUID NOT NULL REFERENCES automation_run(id) ON DELETE CASCADE,
  trace_id UUID NOT NULL,
  node_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_automation_trace_event_run_created
  ON automation_trace_event (tenant_id, automation_run_id, created_at);

CREATE INDEX IF NOT EXISTS idx_automation_trace_event_trace
  ON automation_trace_event (tenant_id, trace_id, created_at);
`

export const down = `
DROP INDEX IF EXISTS idx_automation_trace_event_trace;
DROP INDEX IF EXISTS idx_automation_trace_event_run_created;
DROP TABLE IF EXISTS automation_trace_event;

DROP INDEX IF EXISTS idx_automation_run_item_approval_block;

ALTER TABLE automation_run_item
  DROP COLUMN IF EXISTS approval_blocked_by_action_log_id;

DROP INDEX IF EXISTS idx_automation_run_tenant_hat_started;
DROP INDEX IF EXISTS idx_automation_run_tenant_automation_started;

ALTER TABLE automation_run
  DROP COLUMN IF EXISTS inputs_snapshot,
  DROP COLUMN IF EXISTS compiled_hash,
  DROP COLUMN IF EXISTS graph_hash,
  DROP COLUMN IF EXISTS effective_config_hash,
  DROP COLUMN IF EXISTS hat_id,
  DROP COLUMN IF EXISTS user_id;

DROP INDEX IF EXISTS idx_automation_compiled_hash;
DROP TABLE IF EXISTS automation_compiled;

DROP INDEX IF EXISTS idx_automation_graph_hash;
DROP TABLE IF EXISTS automation_graph;
`
