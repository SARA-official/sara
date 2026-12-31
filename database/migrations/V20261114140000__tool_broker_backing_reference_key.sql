-- Exact derived JSON text key, never source admission or execution authority.
-- STORED generation rewrites this table once; existing timestamps and JSON remain unchanged.
SET LOCAL lock_timeout = '2s';
SET LOCAL ROLE sara_migration_admin;

ALTER TABLE public.tool_broker_run
  ADD COLUMN result_backing_asset_version_id text
  GENERATED ALWAYS AS (result_json #>> '{backing,asset_version_id}') STORED;

CREATE INDEX idx_tool_broker_run_backing_asset_version
  ON public.tool_broker_run (tenant_id, result_backing_asset_version_id)
  WHERE result_backing_asset_version_id IS NOT NULL;

COMMENT ON COLUMN public.tool_broker_run.result_backing_asset_version_id IS
  'Exact generated result_json backing asset_version_id text for the existing cleanup reference check; not source admission authority.';
