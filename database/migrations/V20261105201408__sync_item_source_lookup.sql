-- 10.20 measured Demo DB load: EmailAssessmentInfoBridge.prepareSource first-sync LATERAL equality lookup.
-- Additive, non-unique index only; no row, function, policy or grant changes.
-- Existing V1 Flyway path is transactional and rejects .sql.conf sidecars.
-- On Demo, the governed operator prebuilds this exact index CONCURRENTLY;
-- the V1 wrapper then records this IF NOT EXISTS migration without rebuilding it.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS idx_sync_item_source_lookup_v1
ON public.sync_item USING btree (source_object_id, entity_type) WHERE action = 'upsert';
