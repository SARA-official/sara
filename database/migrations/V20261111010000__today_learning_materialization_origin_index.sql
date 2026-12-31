-- 21.10: Today learning checks for a heartbeat origin by tenant/workspace/unit.
-- The existing materialization indexes are keyed by operation or candidate.
-- Match the anti-join's outcome predicate and cover its candidate join keys.
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_atomic_unit_materialization_learning_origin
  ON public.atomic_unit_materialization_operation (tenant_id, workspace_key, unit_id)
  INCLUDE (candidate_id, candidate_created_at)
  WHERE outcome <> 'duplicate_merged';
