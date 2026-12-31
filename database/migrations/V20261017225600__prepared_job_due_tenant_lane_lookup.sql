SET LOCAL lock_timeout = '2s';

-- Runnable discovery filters tenant/lane/due status before joining current requirements.
-- The admission indexes put registry_hash before lane, but this reader intentionally includes
-- supported older registry envelopes and cannot add that equality without dropping work.
-- Measured without a usable tenant/lane prefix: 30,750 requirement-driven prepared_job probes
-- to return18 rows. This partial index lets the existing predicate start from due selected lanes.
-- Admission, source visibility/cutoff, current-generation equality and ordering stay in the query.
CREATE INDEX idx_prepared_job_due_tenant_lane_lookup
  ON public.prepared_job (tenant_id, lane, priority_class, run_after, created_at, id)
  WHERE requirement_id IS NOT NULL
    AND status IN ('pending', 'retry_scheduled');
