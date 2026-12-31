/**
 * Migration: Chat thread AI employee ownership fields
 *
 * Adds explicit Ver. D ownership and runtime state columns to chat_threads so
 * chat sessions can be claimed and dispatched without a deterministic sidecar
 * choosing the response path.
 */

export const up = `
ALTER TABLE chat_threads
  ADD COLUMN IF NOT EXISTS assigned_agent_id UUID NULL REFERENCES agent(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS agent_loop_version TEXT NULL,
  ADD COLUMN IF NOT EXISTS last_agent_session_id UUID NULL REFERENCES agent_session(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS last_agent_run_id UUID NULL REFERENCES agent_session_run(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS last_processed_user_message_id UUID NULL,
  ADD COLUMN IF NOT EXISTS agent_status TEXT NULL,
  ADD COLUMN IF NOT EXISTS agent_status_updated_at TIMESTAMPTZ NULL;

CREATE INDEX IF NOT EXISTS idx_chat_threads_agent_ownership
  ON chat_threads (tenant_id, assigned_agent_id, agent_loop_version, agent_status, updated_at DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_chat_threads_agent_ownership;

ALTER TABLE chat_threads
  DROP COLUMN IF EXISTS agent_status_updated_at,
  DROP COLUMN IF EXISTS agent_status,
  DROP COLUMN IF EXISTS last_processed_user_message_id,
  DROP COLUMN IF EXISTS last_agent_run_id,
  DROP COLUMN IF EXISTS last_agent_session_id,
  DROP COLUMN IF EXISTS agent_loop_version,
  DROP COLUMN IF EXISTS assigned_agent_id;
`
