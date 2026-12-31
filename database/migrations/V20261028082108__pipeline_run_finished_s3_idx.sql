-- B-06 S-3: cover the rate reader's existing successful completion set.
-- Reopened logical jobs retain their creation time and are not new arrivals.
-- Additive access path approved by the maintainer 2026-10-28 at 08:20Z.
SET LOCAL lock_timeout = '2s';

CREATE INDEX idx_pipeline_run_tenant_lane_finished_s3
ON public.pipeline_run (tenant_id, lane, last_finished_at) INCLUDE (object_id)
WHERE status = 'success';
