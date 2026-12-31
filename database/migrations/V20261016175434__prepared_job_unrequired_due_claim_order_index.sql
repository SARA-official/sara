SET LOCAL lock_timeout = '2s';

-- Replace the lane-leading claim index: with several lanes in one claim the lane column sat before the
-- sort columns, so Postgres fell back to idx_prepared_job_tenant_due and scanned for 19.5 s (swap 104).
-- This order delivers rows in the claim's ORDER BY for any lane mix; lane stays an index filter column.
CREATE INDEX IF NOT EXISTS idx_prepared_job_unrequired_due_claim_order
  ON public.prepared_job (tenant_id, priority_class, run_after, created_at, id)
  INCLUDE (lane)
  WHERE requirement_id IS NULL AND status IN ('pending', 'retry_scheduled');

DROP INDEX IF EXISTS public.idx_prepared_job_unrequired_due_claim;
