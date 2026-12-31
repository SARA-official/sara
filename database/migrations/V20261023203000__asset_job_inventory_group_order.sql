-- Preserve native group order for the complete process-overview job counts.
-- This avoids sorting every job; timestamps/error JSON stay in the existing heap.
SET LOCAL lock_timeout = '2s';

CREATE INDEX idx_asset_processing_jobs_inventory_group_order
  ON public.asset_processing_jobs (tenant_id, job_type, status);
