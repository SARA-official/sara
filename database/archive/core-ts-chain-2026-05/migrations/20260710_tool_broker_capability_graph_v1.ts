/**
 * Migration: Tool Broker capability graph v1
 *
 * Adds immutable, tenant-scoped graph snapshots and safe Broker-run provenance.
 * Snapshot payloads intentionally exclude credentials, raw provider responses,
 * raw documentation, external bodies, and auth headers.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
CREATE TABLE IF NOT EXISTS public.tool_broker_capability_graph_snapshot (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  schema_version TEXT NOT NULL,
  source_fingerprint TEXT NOT NULL,
  graph_hash TEXT NOT NULL,
  manifest_hash TEXT NOT NULL,
  snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  model_manifest_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  input_versions_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_broker_capability_graph_snapshot_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT tool_broker_capability_graph_snapshot_fingerprint_unique
    UNIQUE (tenant_id, source_fingerprint),
  CONSTRAINT tool_broker_capability_graph_snapshot_source_fingerprint_check
    CHECK (source_fingerprint ~ '^[a-f0-9]{64}$'),
  CONSTRAINT tool_broker_capability_graph_snapshot_graph_hash_check
    CHECK (graph_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT tool_broker_capability_graph_snapshot_manifest_hash_check
    CHECK (manifest_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT tool_broker_capability_graph_snapshot_snapshot_object
    CHECK (jsonb_typeof(snapshot_json) = 'object'),
  CONSTRAINT tool_broker_capability_graph_snapshot_manifest_object
    CHECK (jsonb_typeof(model_manifest_json) = 'object'),
  CONSTRAINT tool_broker_capability_graph_snapshot_versions_object
    CHECK (jsonb_typeof(input_versions_json) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_tool_broker_capability_graph_snapshot_tenant_generated
  ON public.tool_broker_capability_graph_snapshot (tenant_id, generated_at DESC);

CREATE TABLE IF NOT EXISTS public.tool_broker_capability_graph_node (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  snapshot_id UUID NOT NULL,
  node_key TEXT NOT NULL,
  node_type TEXT NOT NULL,
  node_version TEXT NULL,
  safe_attributes_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_broker_capability_graph_node_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT tool_broker_capability_graph_node_snapshot_fkey
    FOREIGN KEY (tenant_id, snapshot_id)
    REFERENCES public.tool_broker_capability_graph_snapshot (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT tool_broker_capability_graph_node_identity_unique
    UNIQUE (tenant_id, snapshot_id, node_key),
  CONSTRAINT tool_broker_capability_graph_node_type_check CHECK (
    node_type IN (
      'tool', 'provider', 'connection', 'resource', 'operation',
      'semantic_entity', 'semantic_mode', 'field', 'adapter', 'manifest',
      'policy', 'identity', 'coverage', 'risk', 'output_schema'
    )
  ),
  CONSTRAINT tool_broker_capability_graph_node_attributes_object
    CHECK (jsonb_typeof(safe_attributes_json) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_tool_broker_capability_graph_node_snapshot
  ON public.tool_broker_capability_graph_node (tenant_id, snapshot_id, node_type, node_key);

CREATE TABLE IF NOT EXISTS public.tool_broker_capability_graph_edge (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  snapshot_id UUID NOT NULL,
  from_node_id UUID NOT NULL,
  to_node_id UUID NOT NULL,
  edge_type TEXT NOT NULL,
  safe_attributes_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_broker_capability_graph_edge_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT tool_broker_capability_graph_edge_snapshot_fkey
    FOREIGN KEY (tenant_id, snapshot_id)
    REFERENCES public.tool_broker_capability_graph_snapshot (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT tool_broker_capability_graph_edge_from_fkey
    FOREIGN KEY (tenant_id, from_node_id)
    REFERENCES public.tool_broker_capability_graph_node (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT tool_broker_capability_graph_edge_to_fkey
    FOREIGN KEY (tenant_id, to_node_id)
    REFERENCES public.tool_broker_capability_graph_node (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT tool_broker_capability_graph_edge_identity_unique
    UNIQUE (tenant_id, snapshot_id, from_node_id, to_node_id, edge_type),
  CONSTRAINT tool_broker_capability_graph_edge_type_check CHECK (
    edge_type IN (
      'tool_exposes_entity', 'tool_supports_mode', 'provider_supports_resource',
      'connection_exposes_resource', 'resource_supports_operation',
      'operation_reads_entity', 'operation_writes_entity',
      'field_maps_to_semantic_field', 'requires_policy',
      'requires_confirmation', 'requires_identity', 'has_synced_coverage',
      'supports_live_read', 'supports_pagination', 'supports_sort',
      'supports_filter', 'adapter_handles_provider', 'manifest_describes_adapter'
    )
  ),
  CONSTRAINT tool_broker_capability_graph_edge_attributes_object
    CHECK (jsonb_typeof(safe_attributes_json) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_tool_broker_capability_graph_edge_snapshot
  ON public.tool_broker_capability_graph_edge (tenant_id, snapshot_id, edge_type);

CREATE TABLE IF NOT EXISTS public.tool_broker_capability_graph_head (
  tenant_id UUID PRIMARY KEY REFERENCES public.tenant(id) ON DELETE CASCADE,
  snapshot_id UUID NOT NULL,
  source_fingerprint TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_broker_capability_graph_head_snapshot_fkey
    FOREIGN KEY (tenant_id, snapshot_id)
    REFERENCES public.tool_broker_capability_graph_snapshot (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT tool_broker_capability_graph_head_fingerprint_check
    CHECK (source_fingerprint ~ '^[a-f0-9]{64}$')
);

ALTER TABLE public.tool_broker_run
  ADD COLUMN IF NOT EXISTS capability_graph_snapshot_id UUID NULL,
  ADD COLUMN IF NOT EXISTS execution_snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS retries_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS fallbacks_json JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.tool_broker_run
  DROP CONSTRAINT IF EXISTS tool_broker_run_graph_snapshot_tenant_fkey;
ALTER TABLE public.tool_broker_run
  ADD CONSTRAINT tool_broker_run_graph_snapshot_tenant_fkey
  FOREIGN KEY (tenant_id, capability_graph_snapshot_id)
  REFERENCES public.tool_broker_capability_graph_snapshot (tenant_id, id)
  ON DELETE RESTRICT;

ALTER TABLE public.tool_broker_run
  DROP CONSTRAINT IF EXISTS tool_broker_run_execution_snapshot_object;
ALTER TABLE public.tool_broker_run
  ADD CONSTRAINT tool_broker_run_execution_snapshot_object
  CHECK (jsonb_typeof(execution_snapshot_json) = 'object');
ALTER TABLE public.tool_broker_run
  DROP CONSTRAINT IF EXISTS tool_broker_run_retries_array;
ALTER TABLE public.tool_broker_run
  ADD CONSTRAINT tool_broker_run_retries_array
  CHECK (jsonb_typeof(retries_json) = 'array');
ALTER TABLE public.tool_broker_run
  DROP CONSTRAINT IF EXISTS tool_broker_run_fallbacks_array;
ALTER TABLE public.tool_broker_run
  ADD CONSTRAINT tool_broker_run_fallbacks_array
  CHECK (jsonb_typeof(fallbacks_json) = 'array');

CREATE INDEX IF NOT EXISTS idx_tool_broker_run_graph_snapshot
  ON public.tool_broker_run (tenant_id, capability_graph_snapshot_id)
  WHERE capability_graph_snapshot_id IS NOT NULL;

ALTER TABLE public.tool_broker_capability_graph_snapshot ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_capability_graph_snapshot FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_capability_graph_node ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_capability_graph_node FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_capability_graph_edge ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_capability_graph_edge FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_capability_graph_head ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_capability_graph_head FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.tool_broker_capability_graph_snapshot
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.tool_broker_capability_graph_node
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.tool_broker_capability_graph_edge
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.tool_broker_capability_graph_head
  FROM PUBLIC, anon, authenticated, sara_app;

-- Immutable snapshots and graph members are append-only for the application role.
GRANT SELECT, INSERT ON public.tool_broker_capability_graph_snapshot TO sara_app;
GRANT SELECT, INSERT ON public.tool_broker_capability_graph_node TO sara_app;
GRANT SELECT, INSERT ON public.tool_broker_capability_graph_edge TO sara_app;
-- The head is the only mutable pointer and may advance to a newer immutable snapshot.
GRANT SELECT, INSERT, UPDATE ON public.tool_broker_capability_graph_head TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_capability_graph_snapshot;
CREATE POLICY sara_app_tenant_isolation ON public.tool_broker_capability_graph_snapshot
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_capability_graph_node;
CREATE POLICY sara_app_tenant_isolation ON public.tool_broker_capability_graph_node
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_capability_graph_edge;
CREATE POLICY sara_app_tenant_isolation ON public.tool_broker_capability_graph_edge
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_capability_graph_head;
CREATE POLICY sara_app_tenant_isolation ON public.tool_broker_capability_graph_head
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const rollbackSql = `
ALTER TABLE public.tool_broker_run
  DROP CONSTRAINT IF EXISTS tool_broker_run_graph_snapshot_tenant_fkey;
ALTER TABLE public.tool_broker_run
  DROP CONSTRAINT IF EXISTS tool_broker_run_execution_snapshot_object;
ALTER TABLE public.tool_broker_run
  DROP CONSTRAINT IF EXISTS tool_broker_run_retries_array;
ALTER TABLE public.tool_broker_run
  DROP CONSTRAINT IF EXISTS tool_broker_run_fallbacks_array;
DROP INDEX IF EXISTS public.idx_tool_broker_run_graph_snapshot;
ALTER TABLE public.tool_broker_run
  DROP COLUMN IF EXISTS fallbacks_json,
  DROP COLUMN IF EXISTS retries_json,
  DROP COLUMN IF EXISTS execution_snapshot_json,
  DROP COLUMN IF EXISTS capability_graph_snapshot_id;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_capability_graph_head;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_capability_graph_edge;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_capability_graph_node;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_capability_graph_snapshot;
REVOKE ALL ON TABLE public.tool_broker_capability_graph_head FROM sara_app;
REVOKE ALL ON TABLE public.tool_broker_capability_graph_edge FROM sara_app;
REVOKE ALL ON TABLE public.tool_broker_capability_graph_node FROM sara_app;
REVOKE ALL ON TABLE public.tool_broker_capability_graph_snapshot FROM sara_app;
DROP TABLE IF EXISTS public.tool_broker_capability_graph_head;
DROP TABLE IF EXISTS public.tool_broker_capability_graph_edge;
DROP TABLE IF EXISTS public.tool_broker_capability_graph_node;
DROP TABLE IF EXISTS public.tool_broker_capability_graph_snapshot;
`

export async function up(db: Kysely<any>): Promise<void> {
  await sql.raw(migrationSql).execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql.raw(rollbackSql).execute(db)
}
