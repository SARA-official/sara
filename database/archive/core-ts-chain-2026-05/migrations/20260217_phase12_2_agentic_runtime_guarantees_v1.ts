/**
 * Migration: Phase 12.2 Agentic runtime guarantees
 * Adds lease fields for single-active-run locking and step injection-hash journaling columns.
 */

export const up = `
ALTER TABLE agent_runs
  ADD COLUMN IF NOT EXISTS lease_owner TEXT NULL,
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ NULL;

ALTER TABLE agent_steps
  ADD COLUMN IF NOT EXISTS injection_hash TEXT NULL,
  ADD COLUMN IF NOT EXISTS hat_injection_hash TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_agent_steps_injection_hash
  ON agent_steps (run_id, injection_hash);
`

export const down = `
DROP INDEX IF EXISTS idx_agent_steps_injection_hash;

ALTER TABLE agent_steps
  DROP COLUMN IF EXISTS hat_injection_hash,
  DROP COLUMN IF EXISTS injection_hash;

ALTER TABLE agent_runs
  DROP COLUMN IF EXISTS lease_expires_at,
  DROP COLUMN IF EXISTS lease_owner;
`
