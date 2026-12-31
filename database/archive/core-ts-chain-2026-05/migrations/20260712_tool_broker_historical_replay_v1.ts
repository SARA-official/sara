/**
 * Migration: Tool Broker historical replay v1
 *
 * Adds an append-only, tenant-scoped integrity capsule for successful semantic
 * Broker runs. The capsule stores hashes and immutable references only; raw
 * provider payloads, credentials, headers, and file content are forbidden.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_tool_broker_run_replay_identity_unique
  ON public.tool_broker_run (tenant_id, id, capability_graph_snapshot_id);

CREATE TABLE IF NOT EXISTS public.tool_broker_run_replay_artifact (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  broker_run_id UUID NOT NULL,
  capability_graph_snapshot_id UUID NOT NULL,
  schema_version TEXT NOT NULL,
  adapter_manifest_hash TEXT NOT NULL,
  execution_contract_hash TEXT NOT NULL,
  replay_input_schema_version TEXT NOT NULL,
  replay_input_json JSONB NOT NULL,
  replay_input_hash TEXT NOT NULL,
  normalization_output_hash TEXT NOT NULL,
  expected_artifact_schema_version TEXT NOT NULL,
  expected_artifact_json JSONB NOT NULL,
  expected_artifact_hash TEXT NOT NULL,
  persisted_result_hash TEXT NOT NULL,
  version_bundle_json JSONB NOT NULL,
  version_bundle_hash TEXT NOT NULL,
  redaction_state TEXT NOT NULL,
  replay_mode TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_broker_run_replay_artifact_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT tool_broker_run_replay_artifact_run_unique UNIQUE (tenant_id, broker_run_id),
  CONSTRAINT tool_broker_run_replay_artifact_run_snapshot_fkey
    FOREIGN KEY (tenant_id, broker_run_id, capability_graph_snapshot_id)
    REFERENCES public.tool_broker_run (tenant_id, id, capability_graph_snapshot_id)
    ON DELETE CASCADE,
  CONSTRAINT tool_broker_run_replay_artifact_manifest_hash_check
    CHECK (adapter_manifest_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT tool_broker_run_replay_artifact_execution_hash_check
    CHECK (execution_contract_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT tool_broker_run_replay_artifact_input_object_check
    CHECK (jsonb_typeof(replay_input_json) = 'object'),
  CONSTRAINT tool_broker_run_replay_artifact_expected_object_check
    CHECK (jsonb_typeof(expected_artifact_json) = 'object'),
  CONSTRAINT tool_broker_run_replay_artifact_version_object_check
    CHECK (jsonb_typeof(version_bundle_json) = 'object'),
  CONSTRAINT tool_broker_run_replay_artifact_input_bytes_check
    CHECK (octet_length(replay_input_json::text) <= 65536),
  CONSTRAINT tool_broker_run_replay_artifact_expected_bytes_check
    CHECK (octet_length(expected_artifact_json::text) <= 65536),
  CONSTRAINT tool_broker_run_replay_artifact_version_bytes_check
    CHECK (octet_length(version_bundle_json::text) <= 32768),
  CONSTRAINT tool_broker_run_replay_artifact_input_hash_check
    CHECK (replay_input_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT tool_broker_run_replay_artifact_normalization_hash_check
    CHECK (normalization_output_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT tool_broker_run_replay_artifact_expected_hash_check
    CHECK (expected_artifact_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT tool_broker_run_replay_artifact_result_hash_check
    CHECK (persisted_result_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT tool_broker_run_replay_artifact_version_hash_check
    CHECK (version_bundle_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT tool_broker_run_replay_artifact_redaction_check
    CHECK (redaction_state = 'adapter_allowlisted_projection'),
  CONSTRAINT tool_broker_run_replay_artifact_mode_check
    CHECK (replay_mode = 'historical_contract_and_artifact_verification')
);

CREATE INDEX IF NOT EXISTS idx_tool_broker_run_replay_artifact_snapshot
  ON public.tool_broker_run_replay_artifact
  (tenant_id, capability_graph_snapshot_id, created_at DESC);

ALTER TABLE public.tool_broker_run_replay_artifact ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_run_replay_artifact FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.tool_broker_run_replay_artifact
  FROM PUBLIC, anon, authenticated, sara_app;
GRANT SELECT, INSERT ON public.tool_broker_run_replay_artifact TO sara_app;
REVOKE DELETE ON TABLE public.tool_broker_run FROM sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_run_replay_artifact;
CREATE POLICY sara_app_tenant_isolation ON public.tool_broker_run_replay_artifact
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const rollbackSql = `
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_run_replay_artifact;
REVOKE ALL ON TABLE public.tool_broker_run_replay_artifact FROM sara_app;
DROP INDEX IF EXISTS public.idx_tool_broker_run_replay_artifact_snapshot;
DROP TABLE IF EXISTS public.tool_broker_run_replay_artifact;
DROP INDEX IF EXISTS public.idx_tool_broker_run_replay_identity_unique;
GRANT DELETE ON TABLE public.tool_broker_run TO sara_app;
`

export async function up(db: Kysely<any>): Promise<void> {
  await sql.raw(migrationSql).execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql.raw(rollbackSql).execute(db)
}
