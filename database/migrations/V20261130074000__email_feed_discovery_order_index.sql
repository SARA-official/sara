-- Integration creates this index concurrently before Flyway records it:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_message_feed_candidate_order_v1
--   ON public.email_message (tenant_id, id)
--   WHERE deleted_at IS NULL AND sync_state = 'active'
--     AND ai_processing_state = 'completed' AND feed_state IN ('pending', 'error');
SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS idx_email_message_feed_candidate_order_v1
  ON public.email_message (tenant_id, id)
  WHERE deleted_at IS NULL AND sync_state = 'active'
    AND ai_processing_state = 'completed' AND feed_state IN ('pending', 'error');
