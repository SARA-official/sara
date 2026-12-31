-- Integration creates this index concurrently before Flyway records it:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_message_enrich_gate_state_v1
--   ON public.email_message (tenant_id, ai_processing_state)
--   WHERE deleted_at IS NULL AND sync_state = 'active' AND spam_state = 'done' AND gate_state = 'done';
SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS idx_email_message_enrich_gate_state_v1
  ON public.email_message (tenant_id, ai_processing_state)
  WHERE deleted_at IS NULL AND sync_state = 'active' AND spam_state = 'done' AND gate_state = 'done';
