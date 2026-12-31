SET LOCAL lock_timeout = '2s';

-- Workbench candidate pages must sort a tenant's live object references through an index,
-- before the existing source/mailbox visibility predicates and projection joins run.
-- The ID tie-breaker makes continuation safe when multiple objects have the same timestamp.
CREATE INDEX idx_object_ref_workbench_recent
  ON public.object_ref (tenant_id, updated_at DESC, id DESC)
  WHERE deleted_at IS NULL;
