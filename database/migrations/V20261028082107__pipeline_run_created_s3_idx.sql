-- B-06 S-3: the measured owner-tenant/lane rate scan read 224647 rows and
-- discarded 224546 by time. Cover the logical job's real creation time.
-- Additive access path approved by the maintainer 2026-10-28 at 08:20Z.
SET LOCAL lock_timeout = '2s';

CREATE INDEX idx_pipeline_run_tenant_lane_created_s3
ON public.pipeline_run (tenant_id, lane, created_at) INCLUDE (object_id);
