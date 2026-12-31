-- 1.65 U1: scan_sources' required pending branch walks the full tenant/id index
-- through ~1.9M mostly terminal jobs to find ~23 open jobs on Demo.
-- Preserve its exact predicate and id cursor/order; other branches have partial indexes.
-- Additive, non-unique index only; no row, function, policy or grant changes.
-- As in V20261105201407, the governed operator prebuilds this exact index
-- CONCURRENTLY on Demo; transactional Flyway then records IF NOT EXISTS.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS idx_prepared_job_required_open_scan_v1
ON public.prepared_job USING btree (tenant_id, id)
WHERE requirement_id IS NOT NULL AND status IN ('pending', 'retry_scheduled');
