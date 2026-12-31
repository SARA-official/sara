-- Integration first creates this index without blocking writes:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_message_semantic_discovery_time_v1
--   ON public.email_message (tenant_id, (GREATEST(COALESCE(sent_at, received_at, ingested_at), updated_at)))
--   WHERE deleted_at IS NULL;
-- Flyway records the pre-created index transactionally.
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_email_message_semantic_discovery_time_v1
  ON public.email_message (tenant_id, (GREATEST(COALESCE(sent_at, received_at, ingested_at), updated_at)))
  WHERE deleted_at IS NULL;
