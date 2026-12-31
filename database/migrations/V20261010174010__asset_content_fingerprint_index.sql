-- Schema V1 / N4: indexed content-fingerprint side of the owner-scoped duplicate and transcript lookups.
-- Additive only. No column, row, grant, owner, RLS policy, or existing data is changed or backfilled.
--
-- asset_versions.checksum is the full-content SHA-256 hex observed from stored bytes on upload;
-- the existing upload/finalize path compares its client digest with the storage-observed digest.
-- Therefore the existing checksum is the exact-match key and no second digest column is needed.
-- Tenant and owner authority live on assets, not asset_versions. The immutable baseline already
-- indexes assets by (tenant_id, owner_id, created_at DESC) and versions by (asset_id, version_number DESC).
-- Keep those authority/current-version lookups on assets; do not denormalize tenant or owner onto
-- asset_versions. This partial covering index supplies the checksum+size candidate set and the join
-- keys for current, non-deleted versions. Existing RLS and query predicates still decide
-- which assets the actor may read and own.
--
-- Empty content is not excluded: exact full-content comparison applies to every upload size.
-- Including the version id, asset id, version number, MIME and status covers both lookup projections
-- and their current-version/status filters on asset_versions. Transcript bytes still come from the
-- separate asset_text row after this candidate lookup.
--
-- Flyway applies migrations transactionally in this repository. CREATE INDEX CONCURRENTLY cannot
-- run in that transaction (see V20261007120000__agent_work_review_action_index.sql). Ordinary
-- CREATE INDEX takes SHARE on asset_versions and blocks writes during build; lock_timeout bounds
-- acquisition to 2 seconds. This index is partial on checksum-present, non-deleted rows. Verify build size/population and plans
-- on isolated Schema V1 before the maintainer applies the train to Demo.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

CREATE INDEX idx_asset_versions_content_fingerprint
ON public.asset_versions USING btree (checksum, size_bytes)
INCLUDE (id, asset_id, version_number, mime, status)
WHERE checksum IS NOT NULL AND deleted_at IS NULL;

COMMENT ON INDEX public.idx_asset_versions_content_fingerprint IS
  'Indexes full-content fingerprints and asset/version join keys; tenant and owner authority remain on assets under existing RLS.';
