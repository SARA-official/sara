-- Integration creates this index CONCURRENTLY before Flyway applies
-- this idempotent migration:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_message_ms_inbox_identity_v1 ON public.email_message (tenant_id, user_id, source_account_id) WHERE deleted_at IS NULL AND source_provider = 'microsoft' AND folder_role = 'inbox';
SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS idx_email_message_ms_inbox_identity_v1
  ON public.email_message (tenant_id, user_id, source_account_id)
  WHERE deleted_at IS NULL AND source_provider = 'microsoft' AND folder_role = 'inbox';
