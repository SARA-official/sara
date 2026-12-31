-- Integration first creates the index without blocking writes:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sync_run_failure_lookup_v1
--   ON public.sync_run (tenant_id, user_id, integration_account_id, product, started_at DESC)
--   WHERE status = 'error' OR error IS NOT NULL;
-- Flyway runs transactionally and records the pre-created index.
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_sync_run_failure_lookup_v1
  ON public.sync_run (tenant_id, user_id, integration_account_id, product, started_at DESC)
  WHERE status = 'error' OR error IS NOT NULL;
