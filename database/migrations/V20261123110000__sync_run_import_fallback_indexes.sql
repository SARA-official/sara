-- Integration creates these concurrently before the transactional Flyway migration:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sync_run_import_job_fallback_v1 ON public.sync_run (tenant_id, user_id) WHERE import_job_id IS NULL AND request_profile ? 'mail_import_job_id';
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sync_run_import_asset_fallback_v1 ON public.sync_run (tenant_id, user_id) WHERE import_asset_id IS NULL AND request_profile ? 'asset_id';
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_sync_run_import_job_fallback_v1
  ON public.sync_run (tenant_id, user_id)
  WHERE import_job_id IS NULL AND request_profile ? 'mail_import_job_id';
CREATE INDEX IF NOT EXISTS idx_sync_run_import_asset_fallback_v1
  ON public.sync_run (tenant_id, user_id)
  WHERE import_asset_id IS NULL AND request_profile ? 'asset_id';
