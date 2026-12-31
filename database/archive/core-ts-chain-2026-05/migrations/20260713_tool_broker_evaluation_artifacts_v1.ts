/**
 * Migration: immutable Tool Broker evaluation artifacts v1
 *
 * Persists bounded, redacted representative suites, reproduction bundles, and
 * capability-local evaluation reports. These artifacts are evidence for a
 * scorecard; they never promote a capability by themselves.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
CREATE TABLE IF NOT EXISTS public.tool_broker_evaluation_artifact (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  capability_id TEXT NOT NULL,
  capability_version TEXT NOT NULL,
  eval_run_id UUID NULL,
  scorecard_id UUID NULL,
  artifact_kind TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  artifact_hash TEXT NOT NULL,
  artifact_json JSONB NOT NULL,
  provenance_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_broker_evaluation_artifact_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT tool_broker_evaluation_artifact_idempotency_unique
    UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT tool_broker_evaluation_artifact_eval_tenant_fkey
    FOREIGN KEY (tenant_id, eval_run_id)
    REFERENCES public.tool_broker_eval_run (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT tool_broker_evaluation_artifact_scorecard_tenant_fkey
    FOREIGN KEY (tenant_id, scorecard_id)
    REFERENCES public.tool_broker_capability_scorecard (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT tool_broker_evaluation_artifact_kind_check CHECK (
    artifact_kind ~ '^[a-z][a-z0-9_.-]{0,99}$'
  ),
  CONSTRAINT tool_broker_evaluation_artifact_hash_check CHECK (
    artifact_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT tool_broker_evaluation_artifact_payload_object CHECK (
    jsonb_typeof(artifact_json) = 'object'
  ),
  CONSTRAINT tool_broker_evaluation_artifact_provenance_object CHECK (
    jsonb_typeof(provenance_json) = 'object'
  ),
  CONSTRAINT tool_broker_evaluation_artifact_payload_size CHECK (
    octet_length(artifact_json::text) <= 33554432
  ),
  CONSTRAINT tool_broker_evaluation_artifact_provenance_size CHECK (
    octet_length(provenance_json::text) <= 65536
  )
);

CREATE INDEX IF NOT EXISTS idx_tool_broker_evaluation_artifact_capability
  ON public.tool_broker_evaluation_artifact (
    tenant_id, capability_id, capability_version, artifact_kind, created_at DESC
  );
CREATE INDEX IF NOT EXISTS idx_tool_broker_evaluation_artifact_scorecard
  ON public.tool_broker_evaluation_artifact (tenant_id, scorecard_id, created_at ASC)
  WHERE scorecard_id IS NOT NULL;

ALTER TABLE public.tool_broker_evaluation_artifact ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_evaluation_artifact FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.tool_broker_evaluation_artifact
  FROM PUBLIC, anon, authenticated, sara_app;
GRANT SELECT, INSERT ON TABLE public.tool_broker_evaluation_artifact TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation
  ON public.tool_broker_evaluation_artifact;
CREATE POLICY sara_app_tenant_isolation
  ON public.tool_broker_evaluation_artifact
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const rollbackSql = `
DROP POLICY IF EXISTS sara_app_tenant_isolation
  ON public.tool_broker_evaluation_artifact;
REVOKE ALL ON TABLE public.tool_broker_evaluation_artifact FROM sara_app;
DROP TABLE IF EXISTS public.tool_broker_evaluation_artifact;
`

export async function up(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(migrationSql).execute(trx)
  })
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(rollbackSql).execute(trx)
  })
}
