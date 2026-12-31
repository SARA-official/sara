/**
 * Migration: explicit Tool Broker fallback retirement decisions v1
 *
 * Retirement and restore are append-only, exact-version operator decisions.
 * A default rollout stage alone never changes fallback lifecycle.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
CREATE TABLE IF NOT EXISTS public.tool_broker_fallback_retirement_decision (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  decision_sequence BIGINT GENERATED ALWAYS AS IDENTITY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  capability_id TEXT NOT NULL,
  capability_version TEXT NOT NULL,
  fallback_capability_id TEXT NOT NULL,
  fallback_capability_version TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  action TEXT NOT NULL,
  prior_decision_id UUID NULL,
  rollout_decision_id UUID NULL,
  scorecard_id UUID NULL,
  representative_suite_artifact_id UUID NULL,
  scorecard_reproduction_artifact_id UUID NULL,
  zero_reader_artifact_id UUID NULL,
  restore_rehearsal_artifact_id UUID NULL,
  evidence_json JSONB NOT NULL,
  reason TEXT NOT NULL,
  decided_by UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  decision_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_broker_fallback_retirement_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT tool_broker_fallback_retirement_idempotency_unique
    UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT tool_broker_fallback_retirement_action_check
    CHECK (action IN ('retire', 'restore')),
  CONSTRAINT tool_broker_fallback_retirement_hash_check
    CHECK (decision_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT tool_broker_fallback_retirement_evidence_object
    CHECK (jsonb_typeof(evidence_json) = 'object'),
  CONSTRAINT tool_broker_fallback_retirement_evidence_check CHECK (
    (
      action = 'retire'
      AND rollout_decision_id IS NOT NULL
      AND scorecard_id IS NOT NULL
      AND representative_suite_artifact_id IS NOT NULL
      AND scorecard_reproduction_artifact_id IS NOT NULL
      AND zero_reader_artifact_id IS NOT NULL
      AND restore_rehearsal_artifact_id IS NOT NULL
    ) OR (
      action = 'restore'
      AND rollout_decision_id IS NULL
      AND scorecard_id IS NULL
      AND representative_suite_artifact_id IS NULL
      AND scorecard_reproduction_artifact_id IS NULL
      AND zero_reader_artifact_id IS NULL
      AND restore_rehearsal_artifact_id IS NULL
    )
  ),
  CONSTRAINT tool_broker_fallback_retirement_prior_tenant_fkey
    FOREIGN KEY (tenant_id, prior_decision_id)
    REFERENCES public.tool_broker_fallback_retirement_decision(tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT tool_broker_fallback_retirement_rollout_tenant_fkey
    FOREIGN KEY (tenant_id, rollout_decision_id)
    REFERENCES public.tool_broker_capability_rollout_decision(tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT tool_broker_fallback_retirement_scorecard_tenant_fkey
    FOREIGN KEY (tenant_id, scorecard_id)
    REFERENCES public.tool_broker_capability_scorecard(tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT tool_broker_fallback_retirement_representative_tenant_fkey
    FOREIGN KEY (tenant_id, representative_suite_artifact_id)
    REFERENCES public.tool_broker_evaluation_artifact(tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT tool_broker_fallback_retirement_reproduction_tenant_fkey
    FOREIGN KEY (tenant_id, scorecard_reproduction_artifact_id)
    REFERENCES public.tool_broker_evaluation_artifact(tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT tool_broker_fallback_retirement_zero_reader_tenant_fkey
    FOREIGN KEY (tenant_id, zero_reader_artifact_id)
    REFERENCES public.tool_broker_evaluation_artifact(tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT tool_broker_fallback_retirement_restore_tenant_fkey
    FOREIGN KEY (tenant_id, restore_rehearsal_artifact_id)
    REFERENCES public.tool_broker_evaluation_artifact(tenant_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_tool_broker_fallback_retirement_effective
  ON public.tool_broker_fallback_retirement_decision (
    tenant_id, capability_id, capability_version, decision_sequence DESC
  );
CREATE UNIQUE INDEX IF NOT EXISTS idx_tool_broker_fallback_retirement_tenant_sequence
  ON public.tool_broker_fallback_retirement_decision (tenant_id, decision_sequence);

ALTER TABLE public.tool_broker_fallback_retirement_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_fallback_retirement_decision FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.tool_broker_fallback_retirement_decision
  FROM PUBLIC, anon, authenticated, sara_app;
GRANT SELECT, INSERT ON TABLE public.tool_broker_fallback_retirement_decision TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation
  ON public.tool_broker_fallback_retirement_decision;
CREATE POLICY sara_app_tenant_isolation
  ON public.tool_broker_fallback_retirement_decision
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const rollbackSql = `
DROP POLICY IF EXISTS sara_app_tenant_isolation
  ON public.tool_broker_fallback_retirement_decision;
REVOKE ALL ON TABLE public.tool_broker_fallback_retirement_decision FROM sara_app;
DROP TABLE IF EXISTS public.tool_broker_fallback_retirement_decision;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.transaction().execute(async (transaction) => {
    await sql.raw(migrationSql).execute(transaction)
  })
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.transaction().execute(async (transaction) => {
    await sql.raw(rollbackSql).execute(transaction)
  })
}
