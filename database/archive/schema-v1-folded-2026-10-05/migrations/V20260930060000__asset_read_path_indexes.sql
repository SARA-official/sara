-- DAM read path: two narrow indexes for predicates that run on every asset read.
-- Measured 2026-09-30 (EXPLAIN ANALYZE, owner tenant, Demo): GET /api/assets spends 85-90 % of its
-- time in AssetService.list, dominated by two sequential scans inside the WHERE clause:
--   * internalToolBrokerResultExclusionPredicate (toolbroker/ToolBrokerPersistenceBudget.ts):
--     NOT EXISTS on asset_versions (asset_id, metadata->>'schema' = internal-tool-broker-result.v1)
--     -> ~98k rows scanned, 0 matches, ~270 ms.
--   * mailAttachmentAssetPredicate (prepared-metadata/PreparedObjectReadService.ts):
--     EXISTS on asset_sources (asset_id, source_parent_type IN (...)) -> ~91k rows, ~680 ms.
-- Additive only: two new indexes, no data or policy change. Rollback: DROP INDEX of both names.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

-- Partial index matching the exclusion predicate exactly; it is tiny (matches only internal
-- Broker backing versions) and turns the per-asset NOT EXISTS into an index probe.
CREATE INDEX IF NOT EXISTS idx_asset_versions_internal_tool_broker_result
  ON public.asset_versions USING btree (asset_id)
  WHERE (metadata ->> 'schema') = 'sara.asset.internal-tool-broker-result.v1';

-- Composite index so the mail-attachment source check is answered from the index.
CREATE INDEX IF NOT EXISTS idx_asset_sources_asset_parent_type
  ON public.asset_sources USING btree (asset_id, source_parent_type);
