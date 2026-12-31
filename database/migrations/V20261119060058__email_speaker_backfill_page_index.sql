-- Integration first creates this index without blocking writes:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_message_speaker_backfill_page_v1
--   ON public.email_message (tenant_id, user_id, source_account_id, id)
--   WHERE deleted_at IS NULL;
-- Flyway runs transactionally; the integration step pre-creates the same index.
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_email_message_speaker_backfill_page_v1
  ON public.email_message (tenant_id, user_id, source_account_id, id)
  WHERE deleted_at IS NULL;
