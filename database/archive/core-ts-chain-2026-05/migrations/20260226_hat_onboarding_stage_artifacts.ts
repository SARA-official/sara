/**
 * Migration: hat onboarding stage artifacts
 */

export const up = `
CREATE TABLE IF NOT EXISTS hat_research_stage (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  automation_run_id UUID NOT NULL REFERENCES automation_run(id) ON DELETE CASCADE,
  trace_id UUID NOT NULL,
  stage_key TEXT NOT NULL,
  content_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, automation_run_id, stage_key)
);

CREATE INDEX IF NOT EXISTS idx_hat_research_stage_tenant_run
  ON hat_research_stage (tenant_id, automation_run_id, stage_key);

CREATE INDEX IF NOT EXISTS idx_hat_research_stage_tenant_trace
  ON hat_research_stage (tenant_id, trace_id, created_at DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_hat_research_stage_tenant_trace;
DROP INDEX IF EXISTS idx_hat_research_stage_tenant_run;
DROP TABLE IF EXISTS hat_research_stage;
`
