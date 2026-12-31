/**
 * Migration: Hat onboarding research v2 tables
 */

export const up = `
CREATE TABLE IF NOT EXISTS workflow_result_artifact (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  automation_id UUID REFERENCES automation(id) ON DELETE SET NULL,
  automation_run_id UUID UNIQUE REFERENCES automation_run(id) ON DELETE SET NULL,
  hat_id UUID REFERENCES hats(id) ON DELETE SET NULL,
  artifact_type TEXT NOT NULL,
  artifact_version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'final',
  content_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  summary_text TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_workflow_result_artifact_tenant_hat_created
  ON workflow_result_artifact (tenant_id, hat_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_workflow_result_artifact_tenant_automation_created
  ON workflow_result_artifact (tenant_id, automation_id, created_at DESC);

CREATE TABLE IF NOT EXISTS hat_research_report (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  automation_run_id UUID UNIQUE REFERENCES automation_run(id) ON DELETE SET NULL,
  trace_id UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'final',
  quality_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  report_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_hat_research_report_tenant_hat_created
  ON hat_research_report (tenant_id, hat_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_hat_research_report_tenant_trace
  ON hat_research_report (tenant_id, trace_id);

CREATE TABLE IF NOT EXISTS hat_research_evidence (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  report_id UUID NOT NULL REFERENCES hat_research_report(id) ON DELETE CASCADE,
  source_url TEXT,
  source_domain TEXT,
  source_type TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  summary TEXT,
  facts_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  confidence INTEGER,
  node_id TEXT,
  action_log_id UUID REFERENCES action_log(id) ON DELETE SET NULL,
  trace_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 100))
);

CREATE INDEX IF NOT EXISTS idx_hat_research_evidence_tenant_report
  ON hat_research_evidence (tenant_id, report_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_hat_research_evidence_tenant_domain
  ON hat_research_evidence (tenant_id, source_domain, created_at DESC);

CREATE TABLE IF NOT EXISTS hat_research_feedback (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  report_id UUID NOT NULL REFERENCES hat_research_report(id) ON DELETE CASCADE,
  evidence_id UUID NOT NULL REFERENCES hat_research_evidence(id) ON DELETE CASCADE,
  feedback_type TEXT NOT NULL,
  comment_text TEXT,
  actor_user_id UUID REFERENCES user_profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (feedback_type IN ('agree', 'disagree', 'comment'))
);

CREATE INDEX IF NOT EXISTS idx_hat_research_feedback_tenant_evidence
  ON hat_research_feedback (tenant_id, evidence_id, created_at DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_hat_research_feedback_tenant_evidence;
DROP TABLE IF EXISTS hat_research_feedback;

DROP INDEX IF EXISTS idx_hat_research_evidence_tenant_domain;
DROP INDEX IF EXISTS idx_hat_research_evidence_tenant_report;
DROP TABLE IF EXISTS hat_research_evidence;

DROP INDEX IF EXISTS idx_hat_research_report_tenant_trace;
DROP INDEX IF EXISTS idx_hat_research_report_tenant_hat_created;
DROP TABLE IF EXISTS hat_research_report;

DROP INDEX IF EXISTS idx_workflow_result_artifact_tenant_automation_created;
DROP INDEX IF EXISTS idx_workflow_result_artifact_tenant_hat_created;
DROP TABLE IF EXISTS workflow_result_artifact;
`
