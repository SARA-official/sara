-- Support tenant keyset scans and equivalent-work keeper lookups.
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_asset_jobs_retirement_page_v1
  ON public.asset_processing_jobs (tenant_id, id);
CREATE INDEX IF NOT EXISTS idx_asset_jobs_retirement_keeper_v1
  ON public.asset_processing_jobs (tenant_id, asset_id, asset_version_id, job_type);
