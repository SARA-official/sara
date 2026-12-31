-- Project management, step 1 of 2: indexes on two existing tables that are written all day.
-- Runs outside a transaction (CONCURRENTLY), so no writer waits. Additive only.
--
-- If a build is interrupted it leaves an INVALID index that IF NOT EXISTS would skip. Check with
--   SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
-- drop that index CONCURRENTLY, then run the migration again.
--
-- 1. Target of the tenant-bound foreign key "in which attempt was this evidence delivered".
--    Reversal: DROP INDEX CONCURRENTLY IF EXISTS public.agent_session_run_tenant_id_id_uq;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS agent_session_run_tenant_id_id_uq
  ON public.agent_session_run (tenant_id, id);

-- 2. Orders of a milestone. Read by every Thema and milestone view; there is no index today.
--    Reversal: DROP INDEX CONCURRENTLY IF EXISTS public.idx_task_tenant_milestone;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_task_tenant_milestone
  ON public.task (tenant_id, milestone_id)
  WHERE milestone_id IS NOT NULL;
