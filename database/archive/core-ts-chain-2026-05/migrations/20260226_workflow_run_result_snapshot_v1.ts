/**
 * Migration: Workflow run result snapshots (v1)
 *
 * Persists a compact + verifiable run result snapshot per automation run so
 * behavior results are queryable/reusable even outside live inspector polling.
 */

export const up = `
CREATE TABLE IF NOT EXISTS automation_run_result_snapshot (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  automation_run_id UUID NOT NULL UNIQUE REFERENCES automation_run(id) ON DELETE CASCADE,
  automation_id UUID NOT NULL REFERENCES automation(id) ON DELETE CASCADE,
  trace_id UUID NOT NULL,
  status TEXT NOT NULL,
  result_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_automation_run_result_snapshot_tenant_run
  ON automation_run_result_snapshot (tenant_id, automation_run_id);

CREATE INDEX IF NOT EXISTS idx_automation_run_result_snapshot_tenant_automation_created
  ON automation_run_result_snapshot (tenant_id, automation_id, created_at DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_automation_run_result_snapshot_tenant_automation_created;
DROP INDEX IF EXISTS idx_automation_run_result_snapshot_tenant_run;
DROP TABLE IF EXISTS automation_run_result_snapshot;
`
