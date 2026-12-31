-- One tenant has one capability graph head. Actors and releases with their own revision take turns
-- moving it, and each chat turn then rebuilt a graph that was already stored for its revision.
-- This index finds that snapshot. The table holds about 1,300 rows.
SET LOCAL ROLE sara_migration_admin;
CREATE INDEX tool_broker_capability_graph_snapshot_revision
  ON public.tool_broker_capability_graph_snapshot
  (tenant_id, (input_versions_json->>'cache_revision'), generated_at DESC);
