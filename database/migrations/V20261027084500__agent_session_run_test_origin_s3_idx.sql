-- B-06 K5: the daily reader currently decompresses the run snapshot for every
-- candidate just to exclude acceptance/lane_test origins (about249ms on Demo).
-- Cover exactly that exclusion set; keep run existence and tenant checks in the reader.
-- Additive index approved by the maintainer 2026-10-27 at08:45Z. Flyway is transactional.
SET LOCAL lock_timeout = '2s';

CREATE INDEX idx_agent_session_run_test_origin_s3
ON public.agent_session_run (tenant_id, id)
WHERE tool_scope_snapshot_json->>'origin' IN ('acceptance', 'lane_test');
