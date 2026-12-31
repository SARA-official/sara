-- Match the hot table without moving or deleting history.
-- Flyway runs this migration in a transaction. Keep the shared enum types.
SET LOCAL lock_timeout = '5s';

-- Hold the lock through the conversion so an archive writer cannot race the check.
LOCK TABLE public.asset_processing_jobs_archive IN ACCESS EXCLUSIVE MODE;
-- The table owner is subject to FORCE ROW LEVEL SECURITY, so without a tenant context the check below would
-- see zero rows whatever the table holds. Lift FORCE for the owner inside this transaction, count, restore it.
ALTER TABLE public.asset_processing_jobs_archive NO FORCE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.asset_processing_jobs_archive) THEN
    RAISE EXCEPTION 'asset_processing_jobs_archive is not empty; a new decision is required';
  END IF;
END
$$;
ALTER TABLE public.asset_processing_jobs_archive FORCE ROW LEVEL SECURITY;

ALTER TABLE public.asset_processing_jobs_archive
  ALTER COLUMN status DROP DEFAULT,
  ALTER COLUMN job_type TYPE text USING job_type::text,
  ALTER COLUMN status TYPE text USING status::text,
  ALTER COLUMN status SET DEFAULT 'pending',
  ADD CONSTRAINT asset_processing_jobs_archive_job_type_check
    CHECK (job_type IN ('image_transform', 'pdf_preview', 'text_extract', 'ocr', 'attachment_ingest')),
  ADD CONSTRAINT asset_processing_jobs_archive_status_check
    CHECK (status IN ('pending', 'running', 'completed', 'failed', 'dead_letter', 'skipped'));
