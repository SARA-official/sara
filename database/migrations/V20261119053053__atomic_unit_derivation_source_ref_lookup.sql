-- Find derivation sources by tenant and source across all workspaces.
-- The maintainer first creates this index CONCURRENTLY on Demo:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_atomic_derivation_source_ref_v1
--   ON public.atomic_unit_derivation_source (tenant_id, source_object_ref_id, workspace_key);
-- No data, policy, grant, or visibility changes.
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_atomic_derivation_source_ref_v1
  ON public.atomic_unit_derivation_source (tenant_id, source_object_ref_id, workspace_key);
