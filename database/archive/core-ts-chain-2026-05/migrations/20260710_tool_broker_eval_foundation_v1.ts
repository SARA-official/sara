/**
 * Migration: Tool Broker evaluation and rollout foundation v1
 *
 * Stores tenant-scoped fixture metadata, bounded evaluation artifacts, shadow
 * diffs, scorecards, and immutable rollout decisions. Repository fixtures stay
 * canonical; raw prompts, message bodies, provider payloads, and credentials do
 * not belong in these tables.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_tool_broker_run_tenant_id_unique
  ON public.tool_broker_run (tenant_id, id);

ALTER TABLE public.tool_broker_progress_event
  DROP CONSTRAINT IF EXISTS tool_broker_progress_event_broker_run_id_fkey;
ALTER TABLE public.tool_broker_progress_event
  DROP CONSTRAINT IF EXISTS tool_broker_progress_run_tenant_fkey;
ALTER TABLE public.tool_broker_progress_event
  ADD CONSTRAINT tool_broker_progress_run_tenant_fkey
  FOREIGN KEY (tenant_id, broker_run_id)
  REFERENCES public.tool_broker_run (tenant_id, id)
  ON DELETE CASCADE;

ALTER TABLE public.workplanner_run
  DROP CONSTRAINT IF EXISTS workplanner_run_parent_broker_run_id_fkey;
ALTER TABLE public.workplanner_run
  DROP CONSTRAINT IF EXISTS workplanner_run_parent_broker_tenant_fkey;
ALTER TABLE public.workplanner_run
  ADD CONSTRAINT workplanner_run_parent_broker_tenant_fkey
  FOREIGN KEY (tenant_id, parent_broker_run_id)
  REFERENCES public.tool_broker_run (tenant_id, id)
  ON DELETE SET NULL (parent_broker_run_id);

CREATE TABLE IF NOT EXISTS public.tool_broker_eval_fixture (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  fixture_key TEXT NOT NULL,
  fixture_version TEXT NOT NULL,
  fixture_hash TEXT NOT NULL,
  pack_key TEXT NOT NULL,
  pack_version TEXT NOT NULL,
  pack_hash TEXT NOT NULL,
  scenario_class TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  capability_version TEXT NOT NULL,
  fixture_schema_version TEXT NOT NULL,
  lock_schema_version TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  redaction_state TEXT NOT NULL DEFAULT 'redacted',
  retention_class TEXT NOT NULL DEFAULT 'audit_required',
  retain_until TIMESTAMPTZ NULL,
  invalidated_at TIMESTAMPTZ NULL,
  invalidation_reason TEXT NULL,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_broker_eval_fixture_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT tool_broker_eval_fixture_identity_unique
    UNIQUE (tenant_id, fixture_key, fixture_version),
  CONSTRAINT tool_broker_eval_fixture_hash_length CHECK (fixture_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT tool_broker_eval_fixture_pack_hash_length CHECK (
    pack_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT tool_broker_eval_fixture_redaction_check CHECK (
    redaction_state IN ('redacted', 'synthetic')
  ),
  CONSTRAINT tool_broker_eval_fixture_retention_check CHECK (
    retention_class IN (
      'ephemeral',
      'session_bound',
      'project_bound',
      'tenant_long_term',
      'audit_required',
      'delete_on_source_delete'
    )
  ),
  CONSTRAINT tool_broker_eval_fixture_retain_until_check CHECK (
    retain_until IS NULL OR retain_until > created_at
  ),
  CONSTRAINT tool_broker_eval_fixture_invalidation_check CHECK (
    (invalidated_at IS NULL AND invalidation_reason IS NULL)
    OR (
      invalidated_at IS NOT NULL
      AND invalidation_reason IS NOT NULL
      AND length(btrim(invalidation_reason)) > 0
    )
  ),
  CONSTRAINT tool_broker_eval_fixture_metadata_object CHECK (
    jsonb_typeof(metadata_json) = 'object'
  )
);

CREATE TABLE IF NOT EXISTS public.tool_broker_eval_run (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  fixture_id UUID NOT NULL,
  broker_run_id UUID NULL,
  idempotency_key TEXT NOT NULL,
  eval_name TEXT NOT NULL,
  mode TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  capability_version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'created',
  verdict TEXT NULL,
  trace_id UUID NOT NULL DEFAULT gen_random_uuid(),
  version_bundle_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  result_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  metrics_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  thresholds_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_json JSONB NULL,
  started_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_broker_eval_run_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT tool_broker_eval_run_case_parent_unique UNIQUE (tenant_id, id, fixture_id),
  CONSTRAINT tool_broker_eval_run_idempotency_unique UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT tool_broker_eval_run_fixture_tenant_fkey
    FOREIGN KEY (tenant_id, fixture_id)
    REFERENCES public.tool_broker_eval_fixture (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT tool_broker_eval_run_broker_tenant_fkey
    FOREIGN KEY (tenant_id, broker_run_id)
    REFERENCES public.tool_broker_run (tenant_id, id)
    ON DELETE SET NULL (broker_run_id),
  CONSTRAINT tool_broker_eval_run_mode_check CHECK (
    mode IN ('fixture', 'replay', 'shadow', 'live_smoke', 'chaos')
  ),
  CONSTRAINT tool_broker_eval_run_status_check CHECK (
    status IN ('created', 'running', 'completed', 'failed', 'cancelled')
  ),
  CONSTRAINT tool_broker_eval_run_verdict_check CHECK (
    verdict IS NULL OR verdict IN ('passed', 'failed', 'warning', 'inconclusive')
  ),
  CONSTRAINT tool_broker_eval_run_version_bundle_object CHECK (
    jsonb_typeof(version_bundle_json) = 'object'
  ),
  CONSTRAINT tool_broker_eval_run_result_object CHECK (jsonb_typeof(result_json) = 'object'),
  CONSTRAINT tool_broker_eval_run_metrics_object CHECK (jsonb_typeof(metrics_json) = 'object'),
  CONSTRAINT tool_broker_eval_run_thresholds_object CHECK (
    jsonb_typeof(thresholds_json) = 'object'
  ),
  CONSTRAINT tool_broker_eval_run_error_object CHECK (
    error_json IS NULL OR jsonb_typeof(error_json) = 'object'
  )
);

CREATE TABLE IF NOT EXISTS public.tool_broker_eval_case_result (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  eval_run_id UUID NOT NULL,
  fixture_id UUID NOT NULL,
  case_key TEXT NOT NULL,
  case_version TEXT NOT NULL,
  artifact_schema_version TEXT NOT NULL,
  result_hash TEXT NOT NULL,
  verdict TEXT NOT NULL,
  critical_regression BOOLEAN NOT NULL DEFAULT FALSE,
  artifact_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  metrics_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  failures_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_broker_eval_case_result_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT tool_broker_eval_case_result_parent_unique
    UNIQUE (tenant_id, id, eval_run_id),
  CONSTRAINT tool_broker_eval_case_result_identity_unique
    UNIQUE (tenant_id, eval_run_id, case_key, case_version),
  CONSTRAINT tool_broker_eval_case_result_run_tenant_fkey
    FOREIGN KEY (tenant_id, eval_run_id, fixture_id)
    REFERENCES public.tool_broker_eval_run (tenant_id, id, fixture_id)
    ON DELETE CASCADE,
  CONSTRAINT tool_broker_eval_case_result_hash_length CHECK (
    result_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT tool_broker_eval_case_result_verdict_check CHECK (
    verdict IN ('passed', 'failed', 'warning', 'inconclusive')
  ),
  CONSTRAINT tool_broker_eval_case_result_artifact_object CHECK (
    jsonb_typeof(artifact_json) = 'object'
  ),
  CONSTRAINT tool_broker_eval_case_result_metrics_object CHECK (
    jsonb_typeof(metrics_json) = 'object'
  ),
  CONSTRAINT tool_broker_eval_case_result_failures_array CHECK (
    jsonb_typeof(failures_json) = 'array'
  )
);

CREATE TABLE IF NOT EXISTS public.tool_broker_shadow_diff (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  eval_run_id UUID NOT NULL,
  case_result_id UUID NOT NULL,
  baseline_hash TEXT NOT NULL,
  candidate_hash TEXT NOT NULL,
  diff_hash TEXT NOT NULL,
  baseline_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  candidate_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  diff_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  verdict TEXT NOT NULL,
  critical_regression BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_broker_shadow_diff_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT tool_broker_shadow_diff_case_unique UNIQUE (tenant_id, case_result_id),
  CONSTRAINT tool_broker_shadow_diff_case_tenant_fkey
    FOREIGN KEY (tenant_id, case_result_id, eval_run_id)
    REFERENCES public.tool_broker_eval_case_result (tenant_id, id, eval_run_id)
    ON DELETE CASCADE,
  CONSTRAINT tool_broker_shadow_diff_baseline_hash_length CHECK (
    baseline_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT tool_broker_shadow_diff_candidate_hash_length CHECK (
    candidate_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT tool_broker_shadow_diff_diff_hash_length CHECK (
    diff_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT tool_broker_shadow_diff_verdict_check CHECK (
    verdict IN ('improved', 'equivalent', 'regressed', 'inconclusive')
  ),
  CONSTRAINT tool_broker_shadow_diff_baseline_object CHECK (
    jsonb_typeof(baseline_summary_json) = 'object'
  ),
  CONSTRAINT tool_broker_shadow_diff_candidate_object CHECK (
    jsonb_typeof(candidate_summary_json) = 'object'
  ),
  CONSTRAINT tool_broker_shadow_diff_diff_object CHECK (jsonb_typeof(diff_json) = 'object')
);

CREATE TABLE IF NOT EXISTS public.tool_broker_capability_scorecard (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  capability_id TEXT NOT NULL,
  capability_version TEXT NOT NULL,
  eval_run_id UUID NULL,
  idempotency_key TEXT NOT NULL,
  scorecard_schema_version TEXT NOT NULL,
  scorecard_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  sample_size INTEGER NOT NULL DEFAULT 0,
  critical_regression_count INTEGER NOT NULL DEFAULT 0,
  metrics_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  gates_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  failures_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_broker_capability_scorecard_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT tool_broker_capability_scorecard_idempotency_unique
    UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT tool_broker_capability_scorecard_eval_tenant_fkey
    FOREIGN KEY (tenant_id, eval_run_id)
    REFERENCES public.tool_broker_eval_run (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT tool_broker_capability_scorecard_hash_length CHECK (
    scorecard_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT tool_broker_capability_scorecard_status_check CHECK (
    status IN ('passed', 'failed', 'incomplete')
  ),
  CONSTRAINT tool_broker_capability_scorecard_sample_check CHECK (sample_size >= 0),
  CONSTRAINT tool_broker_capability_scorecard_critical_check CHECK (
    critical_regression_count >= 0
  ),
  CONSTRAINT tool_broker_capability_scorecard_metrics_object CHECK (
    jsonb_typeof(metrics_json) = 'object'
  ),
  CONSTRAINT tool_broker_capability_scorecard_gates_array CHECK (
    jsonb_typeof(gates_json) = 'array'
  ),
  CONSTRAINT tool_broker_capability_scorecard_failures_array CHECK (
    jsonb_typeof(failures_json) = 'array'
  )
);

CREATE TABLE IF NOT EXISTS public.tool_broker_capability_rollout_decision (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  decision_sequence BIGINT GENERATED ALWAYS AS IDENTITY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  capability_id TEXT NOT NULL,
  capability_version TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  from_stage TEXT NULL,
  to_stage TEXT NOT NULL,
  decision TEXT NOT NULL,
  emergency_disabled BOOLEAN NOT NULL DEFAULT FALSE,
  scorecard_id UUID NULL,
  reason TEXT NOT NULL,
  decided_by UUID NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  evidence_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  decision_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_broker_capability_rollout_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT tool_broker_capability_rollout_idempotency_unique
    UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT tool_broker_capability_rollout_scorecard_tenant_fkey
    FOREIGN KEY (tenant_id, scorecard_id)
    REFERENCES public.tool_broker_capability_scorecard (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT tool_broker_capability_rollout_from_stage_check CHECK (
    from_stage IS NULL OR from_stage IN ('disabled', 'shadow', 'canary', 'preferred', 'default')
  ),
  CONSTRAINT tool_broker_capability_rollout_to_stage_check CHECK (
    to_stage IN ('disabled', 'shadow', 'canary', 'preferred', 'default')
  ),
  CONSTRAINT tool_broker_capability_rollout_decision_check CHECK (
    decision IN ('applied', 'rejected')
  ),
  CONSTRAINT tool_broker_capability_rollout_emergency_stage_check CHECK (
    NOT emergency_disabled OR to_stage = 'disabled'
  ),
  CONSTRAINT tool_broker_capability_rollout_scorecard_required_check CHECK (
    decision = 'rejected'
    OR emergency_disabled
    OR to_stage IN ('disabled', 'shadow')
    OR scorecard_id IS NOT NULL
  ),
  CONSTRAINT tool_broker_capability_rollout_decision_hash_length CHECK (
    decision_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT tool_broker_capability_rollout_evidence_object CHECK (
    jsonb_typeof(evidence_json) = 'object'
  )
);

ALTER TABLE public.tool_broker_capability_rollout_decision
  ADD COLUMN IF NOT EXISTS decision_sequence BIGINT GENERATED ALWAYS AS IDENTITY;

CREATE INDEX IF NOT EXISTS idx_tool_broker_eval_fixture_tenant_capability
  ON public.tool_broker_eval_fixture (
    tenant_id, capability_id, capability_version, created_at DESC
  );
CREATE INDEX IF NOT EXISTS idx_tool_broker_eval_run_tenant_capability_created
  ON public.tool_broker_eval_run (
    tenant_id, capability_id, capability_version, created_at DESC
  );
CREATE INDEX IF NOT EXISTS idx_tool_broker_eval_run_tenant_status_created
  ON public.tool_broker_eval_run (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tool_broker_eval_case_run_created
  ON public.tool_broker_eval_case_result (tenant_id, eval_run_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_tool_broker_eval_case_fixture_created
  ON public.tool_broker_eval_case_result (tenant_id, fixture_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tool_broker_shadow_diff_tenant_verdict
  ON public.tool_broker_shadow_diff (tenant_id, verdict, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tool_broker_scorecard_tenant_capability_created
  ON public.tool_broker_capability_scorecard (
    tenant_id, capability_id, capability_version, created_at DESC
  );
CREATE INDEX IF NOT EXISTS idx_tool_broker_rollout_tenant_capability_created
  ON public.tool_broker_capability_rollout_decision (
    tenant_id, capability_id, capability_version, created_at DESC
  );
CREATE UNIQUE INDEX IF NOT EXISTS idx_tool_broker_rollout_tenant_sequence_unique
  ON public.tool_broker_capability_rollout_decision (tenant_id, decision_sequence);

CREATE OR REPLACE FUNCTION public.tool_broker_eval_run_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tool_broker_eval_run_set_updated_at ON public.tool_broker_eval_run;
CREATE TRIGGER tool_broker_eval_run_set_updated_at
BEFORE UPDATE ON public.tool_broker_eval_run
FOR EACH ROW EXECUTE FUNCTION public.tool_broker_eval_run_touch_updated_at();

ALTER TABLE public.tool_broker_eval_fixture ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_eval_fixture FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_eval_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_eval_run FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_eval_case_result ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_eval_case_result FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_shadow_diff ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_shadow_diff FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_capability_scorecard ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_capability_scorecard FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_capability_rollout_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_capability_rollout_decision FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.tool_broker_eval_fixture FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.tool_broker_eval_run FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.tool_broker_eval_case_result FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.tool_broker_shadow_diff FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.tool_broker_capability_scorecard FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.tool_broker_capability_rollout_decision
  FROM PUBLIC, anon, authenticated, sara_app;

GRANT SELECT, INSERT, DELETE ON public.tool_broker_eval_fixture TO sara_app;
GRANT UPDATE (retention_class, retain_until, invalidated_at, invalidation_reason)
  ON public.tool_broker_eval_fixture TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.tool_broker_eval_run TO sara_app;
GRANT SELECT, INSERT ON public.tool_broker_eval_case_result TO sara_app;
GRANT SELECT, INSERT ON public.tool_broker_shadow_diff TO sara_app;
GRANT SELECT, INSERT ON public.tool_broker_capability_scorecard TO sara_app;
GRANT SELECT, INSERT ON public.tool_broker_capability_rollout_decision TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_eval_fixture;
CREATE POLICY sara_app_tenant_isolation ON public.tool_broker_eval_fixture
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_eval_run;
CREATE POLICY sara_app_tenant_isolation ON public.tool_broker_eval_run
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_eval_case_result;
CREATE POLICY sara_app_tenant_isolation ON public.tool_broker_eval_case_result
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_shadow_diff;
CREATE POLICY sara_app_tenant_isolation ON public.tool_broker_shadow_diff
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_capability_scorecard;
CREATE POLICY sara_app_tenant_isolation ON public.tool_broker_capability_scorecard
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_capability_rollout_decision;
CREATE POLICY sara_app_tenant_isolation ON public.tool_broker_capability_rollout_decision
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const rollbackSql = `
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_capability_rollout_decision;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_capability_scorecard;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_shadow_diff;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_eval_case_result;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_eval_run;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_eval_fixture;

REVOKE ALL ON public.tool_broker_capability_rollout_decision FROM sara_app;
REVOKE ALL ON public.tool_broker_capability_scorecard FROM sara_app;
REVOKE ALL ON public.tool_broker_shadow_diff FROM sara_app;
REVOKE ALL ON public.tool_broker_eval_case_result FROM sara_app;
REVOKE ALL ON public.tool_broker_eval_run FROM sara_app;
REVOKE UPDATE (retention_class, retain_until, invalidated_at, invalidation_reason)
  ON public.tool_broker_eval_fixture FROM sara_app;
REVOKE ALL ON public.tool_broker_eval_fixture FROM sara_app;

DROP TRIGGER IF EXISTS tool_broker_eval_run_set_updated_at ON public.tool_broker_eval_run;
DROP FUNCTION IF EXISTS public.tool_broker_eval_run_touch_updated_at();

DROP TABLE IF EXISTS public.tool_broker_capability_rollout_decision;
DROP TABLE IF EXISTS public.tool_broker_capability_scorecard;
DROP TABLE IF EXISTS public.tool_broker_shadow_diff;
DROP TABLE IF EXISTS public.tool_broker_eval_case_result;
DROP TABLE IF EXISTS public.tool_broker_eval_run;
DROP TABLE IF EXISTS public.tool_broker_eval_fixture;

ALTER TABLE public.tool_broker_progress_event
  DROP CONSTRAINT IF EXISTS tool_broker_progress_run_tenant_fkey;
ALTER TABLE public.tool_broker_progress_event
  DROP CONSTRAINT IF EXISTS tool_broker_progress_event_broker_run_id_fkey;
ALTER TABLE public.tool_broker_progress_event
  ADD CONSTRAINT tool_broker_progress_event_broker_run_id_fkey
  FOREIGN KEY (broker_run_id)
  REFERENCES public.tool_broker_run (id)
  ON DELETE CASCADE;

ALTER TABLE public.workplanner_run
  DROP CONSTRAINT IF EXISTS workplanner_run_parent_broker_tenant_fkey;
ALTER TABLE public.workplanner_run
  DROP CONSTRAINT IF EXISTS workplanner_run_parent_broker_run_id_fkey;
ALTER TABLE public.workplanner_run
  ADD CONSTRAINT workplanner_run_parent_broker_run_id_fkey
  FOREIGN KEY (parent_broker_run_id)
  REFERENCES public.tool_broker_run (id)
  ON DELETE SET NULL;

DROP INDEX IF EXISTS public.idx_tool_broker_run_tenant_id_unique;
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
