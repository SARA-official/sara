-- Allow the RLS-protected source lookup to seek by source object.
-- The maintainer creates this index CONCURRENTLY on Demo before migration.
-- The existing lookup, authorization, and uniqueness constraints remain unchanged.
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_asset_sources_source_object_lookup_v1
  ON public.asset_sources (source_object_id);
