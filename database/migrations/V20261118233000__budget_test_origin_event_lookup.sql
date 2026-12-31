-- The budget authority resolves an ingress event by its exact dedupe key.
-- The maintainer creates this index CONCURRENTLY on Demo before migration.
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_pending_event_chat_message_dedupe_v1
  ON public.agent_session_pending_event (tenant_id, dedupe_key)
  WHERE event_type = 'chat.message.created';
