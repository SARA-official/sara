-- Integration creates this index without blocking writes first:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_message_gate_candidate_order_v1
--   ON public.email_message (tenant_id, gate_state, sync_state, received_at, id)
--   WHERE deleted_at IS NULL;
-- Flyway records the pre-created index transactionally.
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_email_message_gate_candidate_order_v1
  ON public.email_message (tenant_id, gate_state, sync_state, received_at, id)
  WHERE deleted_at IS NULL;
