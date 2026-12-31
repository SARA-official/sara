-- Integration creates the small open-status index without blocking writers:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sync_run_open_v1
--   ON public.sync_run (tenant_id, status)
--   WHERE status IN ('pending', 'queued', 'waiting');
-- Flyway records the pre-created index transactionally.
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_sync_run_open_v1
  ON public.sync_run (tenant_id, status)
  WHERE status IN ('pending', 'queued', 'waiting');
