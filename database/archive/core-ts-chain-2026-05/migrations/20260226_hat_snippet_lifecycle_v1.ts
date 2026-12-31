/**
 * Migration: Hat snippet lifecycle tables (review/apply transparency)
 */

export const up = `
CREATE TABLE IF NOT EXISTS hat_snippet_candidate (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  automation_run_id UUID NOT NULL REFERENCES automation_run(id) ON DELETE CASCADE,
  stage_key TEXT NOT NULL,
  snippet_type TEXT NOT NULL,
  title TEXT NOT NULL,
  content_text TEXT NOT NULL,
  value_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  confidence INTEGER NOT NULL DEFAULT 0 CHECK (confidence >= 0 AND confidence <= 100),
  score_breakdown_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  source_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  mapping_suggestions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'approved', 'rejected', 'applied', 'deferred', 'superseded')),
  created_by_run_node_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_hat_snippet_candidate_tenant_hat_status
  ON hat_snippet_candidate (tenant_id, hat_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_hat_snippet_candidate_run
  ON hat_snippet_candidate (automation_run_id, created_at DESC);

CREATE TABLE IF NOT EXISTS hat_snippet_decision (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  snippet_candidate_id UUID NOT NULL REFERENCES hat_snippet_candidate(id) ON DELETE CASCADE,
  decision TEXT NOT NULL CHECK (decision IN ('approve', 'reject', 'edit_approve', 'defer', 'reset')),
  decision_notes TEXT,
  edited_value_json JSONB,
  decided_by_user_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_hat_snippet_decision_candidate_created
  ON hat_snippet_decision (snippet_candidate_id, created_at DESC);

CREATE TABLE IF NOT EXISTS hat_snippet_applied (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  snippet_candidate_id UUID NOT NULL REFERENCES hat_snippet_candidate(id) ON DELETE CASCADE,
  applied_field_key TEXT NOT NULL,
  applied_value_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  applied_by_user_id UUID,
  action_log_id UUID REFERENCES action_log(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_hat_snippet_applied_tenant_hat_field
  ON hat_snippet_applied (tenant_id, hat_id, applied_field_key, created_at DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_hat_snippet_applied_tenant_hat_field;
DROP TABLE IF EXISTS hat_snippet_applied;

DROP INDEX IF EXISTS idx_hat_snippet_decision_candidate_created;
DROP TABLE IF EXISTS hat_snippet_decision;

DROP INDEX IF EXISTS idx_hat_snippet_candidate_run;
DROP INDEX IF EXISTS idx_hat_snippet_candidate_tenant_hat_status;
DROP TABLE IF EXISTS hat_snippet_candidate;
`
