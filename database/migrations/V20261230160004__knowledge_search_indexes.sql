-- Two indexes for the search preparation (V20261230160003), which works without them, only slower.
-- Runs outside a transaction (CONCURRENTLY), so no writer waits. Additive only.
--
-- If a build is interrupted it leaves an INVALID index that IF NOT EXISTS would skip. Check with
--   SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
-- drop that index CONCURRENTLY, then run the migration again.
--
-- 1. Which entries ended since the last run, and when the next one ends. valid_from has an index already.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_atomic_unit_valid_until
  ON public.atomic_unit (tenant_id, workspace_key, valid_until) WHERE valid_until IS NOT NULL;

-- 2. The sources of one member in the order of their IDs, for the embedding step that was missed without a key.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_object_ref_member_sources
  ON public.object_ref (tenant_id, (coalesce(owner_user_id, creator_user_id)), id)
  WHERE deleted_at IS NULL AND NOT no_ai_usage;
