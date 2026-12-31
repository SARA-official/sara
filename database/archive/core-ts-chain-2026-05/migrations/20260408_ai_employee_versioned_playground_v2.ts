/**
 * Migration: AI Employee versioned playground session uniqueness
 *
 * Allows multiple sessions for the same task/agent pair when they belong to
 * different agent loop versions.
 */

export const up = `
ALTER TABLE agent_session
  DROP CONSTRAINT IF EXISTS agent_session_tenant_id_session_type_source_entity_type_sou_key;

ALTER TABLE agent_session
  ADD CONSTRAINT agent_session_tenant_id_session_type_source_entity_type_sou_key
  UNIQUE (tenant_id, session_type, source_entity_type, source_entity_id, agent_id, agent_loop_version);
`

export const down = `
ALTER TABLE agent_session
  DROP CONSTRAINT IF EXISTS agent_session_tenant_id_session_type_source_entity_type_sou_key;

ALTER TABLE agent_session
  ADD CONSTRAINT agent_session_tenant_id_session_type_source_entity_type_sou_key
  UNIQUE (tenant_id, session_type, source_entity_type, source_entity_id, agent_id);
`
