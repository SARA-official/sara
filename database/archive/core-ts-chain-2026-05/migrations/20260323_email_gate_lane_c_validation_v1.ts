/**
 * Migration: Email Gate Lane C validation safety fields (v1)
 *
 * Adds explicit inspection-safe / routing-safe flags and validation counters so
 * Lane B can stop using Lane C cluster influence until models pass stricter
 * safety checks.
 */

export const up = `
ALTER TABLE topic_model_version
  ADD COLUMN IF NOT EXISTS inspection_safe BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS routing_safe BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS validation_result_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS critical_fail_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS warning_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS stopword_fail_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS compared_previous_version_id UUID REFERENCES topic_model_version(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS operator_review_required BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS operator_review_completed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS operator_review_completed_by UUID;

CREATE INDEX IF NOT EXISTS idx_topic_model_version_tenant_safety
  ON topic_model_version (tenant_id, inspection_safe, routing_safe, created_at DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_topic_model_version_tenant_safety;

ALTER TABLE topic_model_version
  DROP COLUMN IF EXISTS operator_review_completed_by,
  DROP COLUMN IF EXISTS operator_review_completed_at,
  DROP COLUMN IF EXISTS operator_review_required,
  DROP COLUMN IF EXISTS compared_previous_version_id,
  DROP COLUMN IF EXISTS stopword_fail_count,
  DROP COLUMN IF EXISTS warning_count,
  DROP COLUMN IF EXISTS critical_fail_count,
  DROP COLUMN IF EXISTS validation_result_json,
  DROP COLUMN IF EXISTS routing_safe,
  DROP COLUMN IF EXISTS inspection_safe;
`
