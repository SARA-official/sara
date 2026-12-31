-- 20.8 S1: text equality can remain an index condition under sara_app RLS.
-- The maintainer applies this table rewrite in the 02:00-07:00 Vienna window,
-- with a fresh restore-proven backup and no concurrent publish or worker swap.
-- Flyway runs the migration in one transaction; retain the shared enum types.
SET LOCAL lock_timeout='5s';

DROP INDEX public.idx_asset_processing_jobs_one_active_extract;
DROP INDEX public.idx_asset_processing_jobs_pending;
-- Added after the lane wrote this file: its predicate compares both columns with enum literals and would block the type change.
DROP INDEX public.idx_asset_processing_jobs_attachment_history_v1;

-- Convert both columns and validate their existing value sets in one rewrite.
ALTER TABLE public.asset_processing_jobs
  ALTER COLUMN status DROP DEFAULT,
  ALTER COLUMN job_type TYPE text USING job_type::text,
  ALTER COLUMN status TYPE text USING status::text,
  ALTER COLUMN status SET DEFAULT 'pending',
  ADD CONSTRAINT asset_processing_jobs_job_type_check
    CHECK (job_type IN ('image_transform', 'pdf_preview', 'text_extract', 'ocr', 'attachment_ingest')),
  ADD CONSTRAINT asset_processing_jobs_status_check
    CHECK (status IN ('pending', 'running', 'completed', 'failed', 'dead_letter', 'skipped'));

CREATE UNIQUE INDEX idx_asset_processing_jobs_one_active_extract
  ON public.asset_processing_jobs USING btree (tenant_id, asset_version_id, job_type)
  WHERE status IN ('pending', 'running') AND job_type IN ('text_extract', 'ocr');

CREATE INDEX idx_asset_processing_jobs_pending
  ON public.asset_processing_jobs USING btree (status, not_before, priority, created_at)
  WHERE status = 'pending';

CREATE INDEX idx_asset_processing_jobs_attachment_history_v1
  ON public.asset_processing_jobs USING btree (tenant_id, asset_id, asset_version_id)
  WHERE job_type = 'attachment_ingest' AND status = 'skipped';
