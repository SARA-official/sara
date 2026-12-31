-- Find subject heads by contradiction group.
-- On Demo, prebuild this exact index CONCURRENTLY and verify its definition
-- and validity before registering the transactional migration.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS idx_atomic_unit_head_contradiction_v1
  ON public.atomic_unit_head (tenant_id, workspace_key, contradiction_group_id)
  WHERE contradiction_group_id IS NOT NULL;
