-- N4: index exact legacy filename candidates before checking current-version size.
-- Additive only; tenant/owner authority remains on assets and its existing RLS policy.
--
-- The required probable-match lookup has no full-file checksum for older and large uploads.
-- Its exact predicate is tenant_id + owner_id + normalized original_filename on assets;
-- size, status, deletion and current-version checks remain on the joined asset_versions row.
-- The baseline (tenant_id, owner_id, created_at DESC) index cannot seek by filename. In an
-- isolated representative fixture of 20,000 same-owner assets, the exact lookup chose a full
-- assets Seq Scan (estimated cost 803.32). This partial index changed it to an indexed lookup
-- (cost 16.76). Do not add head/tail metadata indexing: older rows do not have that metadata,
-- and the Core path does not persist it.
--
-- Flyway uses transactions here, so CREATE INDEX CONCURRENTLY is unavailable. The ordinary
-- index build holds SHARE on assets; lock_timeout bounds acquisition to 2 seconds only.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

CREATE INDEX idx_assets_tenant_owner_filename_current
ON public.assets USING btree (tenant_id, owner_id, original_filename)
INCLUDE (id, current_version, created_at)
WHERE deleted_at IS NULL;

COMMENT ON INDEX public.idx_assets_tenant_owner_filename_current IS
  'Indexes owner-scoped exact filename candidates; current-version size and status remain checked on asset_versions.';
