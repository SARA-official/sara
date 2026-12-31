-- Find later reply candidates across the user's accounts.
-- The maintainer creates this index CONCURRENTLY on Demo before integration.
-- No owner, grant, RLS, policy, or data changes.
SET LOCAL lock_timeout='5s';
CREATE INDEX IF NOT EXISTS idx_email_message_user_sent_time_v1
  ON public.email_message (tenant_id, user_id, sent_at)
  WHERE deleted_at IS NULL AND superseded_by_message_id IS NULL;
