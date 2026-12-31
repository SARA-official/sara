/**
 * Migration: Phase 11.3 Action Log Injection Hash
 * Adds explicit agent_id + injection_hash journaling metadata for agent-originated CoreEngine runs.
 */

export const up = `
ALTER TABLE action_log
  ADD COLUMN IF NOT EXISTS agent_id UUID NULL REFERENCES agent(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS injection_hash TEXT NULL;

UPDATE action_log
SET agent_id = actor_id
WHERE actor_type = 'agent'
  AND agent_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_action_log_tenant_agent_created_at
  ON action_log (tenant_id, agent_id, created_at DESC)
  WHERE agent_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_action_log_tenant_injection_hash
  ON action_log (tenant_id, injection_hash)
  WHERE injection_hash IS NOT NULL;
`

export const down = `
DROP INDEX IF EXISTS idx_action_log_tenant_injection_hash;
DROP INDEX IF EXISTS idx_action_log_tenant_agent_created_at;

ALTER TABLE action_log
  DROP COLUMN IF EXISTS injection_hash,
  DROP COLUMN IF EXISTS agent_id;
`
