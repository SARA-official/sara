-- ReadEmailIndexRecovery joins outcomes by attempt_id and reads tenant_id and
-- http_status. The existing primary-key index requires a heap visit for every outcome.
-- Integration creates this index CONCURRENTLY before applying the idempotent migration.
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_ai_attempt_outcome_inventory_cover_v1
  ON public.ai_provider_attempt_outcome (attempt_id) INCLUDE (tenant_id, http_status);
