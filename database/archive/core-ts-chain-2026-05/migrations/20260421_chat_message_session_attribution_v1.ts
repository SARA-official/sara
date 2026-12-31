/**
 * Migration: chat message session attribution v1
 *
 * Adds explicit agent session attribution to chat messages so the live stream
 * can distinguish the active Ver. E reply from unrelated assistant rows.
 */

export const up = `
ALTER TABLE chat_messages
  ADD COLUMN IF NOT EXISTS agent_session_id UUID NULL REFERENCES agent_session(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS agent_session_run_id UUID NULL REFERENCES agent_session_run(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_chat_messages_thread_session_created
  ON chat_messages (thread_id, agent_session_id, agent_session_run_id, created_at DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_chat_messages_thread_session_created;

ALTER TABLE chat_messages
  DROP COLUMN IF EXISTS agent_session_run_id,
  DROP COLUMN IF EXISTS agent_session_id;
`
