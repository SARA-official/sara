-- 1.65 M2: repairMissingSkipReasons exhausted the tenant/id index looking for
-- skipped jobs without a reason (Demo: 231.4 s / 183.1 s / 38.1 s).
-- Match the existing eligibility predicate exactly and retain id page order.
-- Additive, non-unique; no rows, policies, grants or recovery semantics change.
-- The Demo operator prebuilds this exact index CONCURRENTLY, then apply-demo.sh
-- records this transactional IF NOT EXISTS migration without rebuilding it.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS idx_prepared_job_missing_skip_reason_v1
ON public.prepared_job USING btree (tenant_id, id)
WHERE status = 'skipped'
  AND NULLIF(btrim(error_json->>'reason'), '') IS NULL
  AND (error_json IS NULL OR jsonb_typeof(error_json) IN ('object', 'null'));
