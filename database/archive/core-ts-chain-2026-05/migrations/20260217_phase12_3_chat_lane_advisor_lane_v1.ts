/**
 * Phase 12.3 - Chat lane + Advisor lane integration
 *
 * Adds durable attachments from chat messages to run references.
 */

export const up = `
CREATE TABLE IF NOT EXISTS chat_message_attachments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  message_id UUID NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('run')),
  ref_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (message_id, type, ref_id)
);

CREATE INDEX IF NOT EXISTS idx_chat_message_attachments_message
  ON chat_message_attachments (message_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_chat_message_attachments_ref
  ON chat_message_attachments (tenant_id, type, ref_id);
`

export const down = `
DROP INDEX IF EXISTS idx_chat_message_attachments_ref;
DROP INDEX IF EXISTS idx_chat_message_attachments_message;
DROP TABLE IF EXISTS chat_message_attachments;
`
