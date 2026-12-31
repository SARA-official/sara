-- Index skipped attachment-ingest jobs for tenant-scoped history repair.
-- No owner, grant, RLS, policy, or data changes.
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_asset_processing_jobs_attachment_history_v1
  ON public.asset_processing_jobs (tenant_id, asset_id, asset_version_id)
  WHERE job_type = 'attachment_ingest' AND status = 'skipped';
