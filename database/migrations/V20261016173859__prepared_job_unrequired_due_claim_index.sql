SET LOCAL lock_timeout = '2s';

-- The worker claim for jobs without a requirement (lane + due + priority order) had no fitting index:
-- every claim scanned all of prepared_job (1.77 M rows on Demo, 15 s average). Only due rows qualify,
-- so the index is partial on the claimable statuses and stays small.
CREATE INDEX IF NOT EXISTS idx_prepared_job_unrequired_due_claim
  ON public.prepared_job (tenant_id, lane, priority_class, run_after, created_at, id)
  WHERE requirement_id IS NULL AND status IN ('pending', 'retry_scheduled');
