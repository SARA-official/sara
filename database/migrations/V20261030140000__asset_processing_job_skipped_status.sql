SET lock_timeout = '2s';

-- Metadata retirement is an outcome, not a processing failure. Existing values remain valid.
ALTER TYPE public.asset_processing_job_status_enum ADD VALUE IF NOT EXISTS 'skipped';
