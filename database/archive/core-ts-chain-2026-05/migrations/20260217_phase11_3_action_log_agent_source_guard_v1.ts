/**
 * Migration: Phase 11.3 Action Log Agent Source Guard
 * Enforces non-null agent_id for agent-originated action_log entries.
 */

export const up = `
UPDATE action_log
SET agent_id = actor_id
WHERE source = 'agent'
  AND agent_id IS NULL
  AND actor_type = 'agent';

ALTER TABLE action_log
  DROP CONSTRAINT IF EXISTS chk_action_log_agent_source_agent_id;

ALTER TABLE action_log
  ADD CONSTRAINT chk_action_log_agent_source_agent_id
  CHECK (source <> 'agent' OR agent_id IS NOT NULL);
`

export const down = `
ALTER TABLE action_log
  DROP CONSTRAINT IF EXISTS chk_action_log_agent_source_agent_id;
`
