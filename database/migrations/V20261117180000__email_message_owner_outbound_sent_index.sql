-- Restrict the sender-signal reply lookup to recent own outbound mail.
-- The maintainer creates this index CONCURRENTLY on Demo before integration.
-- No owner, grant, RLS, policy, or data changes.
SET LOCAL lock_timeout='5s';
CREATE INDEX IF NOT EXISTS idx_email_message_owner_outbound_sent_v1
  ON public.email_message (tenant_id, user_id, sent_at)
  WHERE direction='outbound' AND deleted_at IS NULL;
