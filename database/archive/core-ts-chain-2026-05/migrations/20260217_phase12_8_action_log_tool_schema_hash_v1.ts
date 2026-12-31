/**
 * Migration: Phase 12.8 action_log tool schema hash
 * Adds tool_schema_hash for deterministic tool schema provenance.
 */

export const up = `
ALTER TABLE action_log
  ADD COLUMN IF NOT EXISTS tool_schema_hash TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_action_log_tenant_tool_schema_hash
  ON action_log (tenant_id, tool_schema_hash)
  WHERE tool_schema_hash IS NOT NULL;
`

export const down = `
DROP INDEX IF EXISTS idx_action_log_tenant_tool_schema_hash;

ALTER TABLE action_log
  DROP COLUMN IF EXISTS tool_schema_hash;
`
