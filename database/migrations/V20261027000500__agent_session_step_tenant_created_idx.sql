-- B-06 K5: platform-wide daily tool-error metrics filter steps by event time.
-- DM 2026-10-26 23:50Z: created_at first; tenant/run/status are covering values.
-- Additive only: sara_migration_admin ownership, grants, and forced RLS stay unchanged.
SET LOCAL lock_timeout = '2s';

CREATE INDEX idx_agent_session_step_created_s3
  ON public.agent_session_step (created_at)
  INCLUDE (tenant_id, run_id, result_status);
