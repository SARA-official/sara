-- Integration creates this index without blocking writes first:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ai_attempt_inventory_recovery_v1
--   ON public.ai_provider_attempt (tenant_id, actor_user_id, workload, started_at DESC)
--   INCLUDE (id);
-- Flyway records the pre-created index transactionally.
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_ai_attempt_inventory_recovery_v1
  ON public.ai_provider_attempt (tenant_id, actor_user_id, workload, started_at DESC)
  INCLUDE (id);
