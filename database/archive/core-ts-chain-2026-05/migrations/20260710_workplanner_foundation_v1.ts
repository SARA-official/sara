/**
 * Migration: WorkPlanner foundation v1
 *
 * Adds the tenant-scoped, durable DAG ledger used for long-running Broker
 * research. Existing chat, Evidence Research, and PreparedEvidence tables
 * remain their own canonical owners. WorkPlanner stores only bounded plan,
 * node, progress, and result metadata; raw source/provider payloads do not
 * belong in this ledger.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
CREATE TABLE IF NOT EXISTS public.workplanner_run (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  requested_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  parent_broker_run_id UUID NULL REFERENCES public.tool_broker_run(id) ON DELETE SET NULL,
  idempotency_key TEXT NOT NULL,
  trace_id UUID NOT NULL DEFAULT gen_random_uuid(),
  capability_id TEXT NOT NULL,
  capability_version TEXT NOT NULL,
  plan_version TEXT NOT NULL,
  budget_profile TEXT NOT NULL DEFAULT 'balanced',
  status TEXT NOT NULL DEFAULT 'queued',
  status_message TEXT NULL,
  plan_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  partial_result_json JSONB NULL,
  final_result_json JSONB NULL,
  error_json JSONB NULL,
  coverage_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  metrics_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  cancel_requested_at TIMESTAMPTZ NULL,
  semantic_progress_at TIMESTAMPTZ NULL,
  lease_owner TEXT NULL,
  lease_until TIMESTAMPTZ NULL,
  lease_generation BIGINT NOT NULL DEFAULT 0,
  started_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT workplanner_run_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT workplanner_run_idempotency_unique UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT workplanner_run_budget_profile_check CHECK (
    budget_profile IN ('fast', 'balanced', 'deep', 'forensic', 'background_exhaustive')
  ),
  CONSTRAINT workplanner_run_status_check CHECK (
    status IN (
      'queued',
      'planning',
      'running',
      'partial',
      'waiting_for_background',
      'waiting_for_user',
      'completed',
      'failed',
      'cancel_requested',
      'cancelled',
      'timed_out'
    )
  ),
  CONSTRAINT workplanner_run_plan_object CHECK (jsonb_typeof(plan_json) = 'object'),
  CONSTRAINT workplanner_run_partial_object CHECK (
    partial_result_json IS NULL OR jsonb_typeof(partial_result_json) = 'object'
  ),
  CONSTRAINT workplanner_run_final_object CHECK (
    final_result_json IS NULL OR jsonb_typeof(final_result_json) = 'object'
  ),
  CONSTRAINT workplanner_run_error_object CHECK (
    error_json IS NULL OR jsonb_typeof(error_json) = 'object'
  ),
  CONSTRAINT workplanner_run_coverage_object CHECK (jsonb_typeof(coverage_json) = 'object'),
  CONSTRAINT workplanner_run_metrics_object CHECK (jsonb_typeof(metrics_json) = 'object')
);

CREATE TABLE IF NOT EXISTS public.workplanner_node (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  run_id UUID NOT NULL,
  node_key TEXT NOT NULL,
  node_type TEXT NOT NULL,
  depends_on_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  input_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  output_json JSONB NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  required BOOLEAN NOT NULL DEFAULT TRUE,
  priority INTEGER NOT NULL DEFAULT 100,
  cost_class TEXT NOT NULL DEFAULT 'low',
  latency_class TEXT NOT NULL DEFAULT 'fast',
  parallelizable BOOLEAN NOT NULL DEFAULT TRUE,
  timeout_ms INTEGER NOT NULL DEFAULT 10000,
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  run_after TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_owner TEXT NULL,
  lease_until TIMESTAMPTZ NULL,
  lease_generation BIGINT NOT NULL DEFAULT 0,
  error_json JSONB NULL,
  metrics_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  started_at TIMESTAMPTZ NULL,
  finished_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT workplanner_node_run_tenant_fkey
    FOREIGN KEY (tenant_id, run_id)
    REFERENCES public.workplanner_run (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT workplanner_node_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT workplanner_node_key_unique UNIQUE (run_id, node_key),
  CONSTRAINT workplanner_node_depends_array CHECK (jsonb_typeof(depends_on_json) = 'array'),
  CONSTRAINT workplanner_node_input_object CHECK (jsonb_typeof(input_json) = 'object'),
  CONSTRAINT workplanner_node_output_object CHECK (
    output_json IS NULL OR jsonb_typeof(output_json) = 'object'
  ),
  CONSTRAINT workplanner_node_status_check CHECK (
    status IN (
      'queued',
      'running',
      'retry_scheduled',
      'waiting_for_background',
      'waiting_for_user',
      'completed',
      'failed',
      'cancelled',
      'skipped'
    )
  ),
  CONSTRAINT workplanner_node_cost_class_check CHECK (
    cost_class IN ('low', 'medium', 'high')
  ),
  CONSTRAINT workplanner_node_latency_class_check CHECK (
    latency_class IN ('fast', 'medium', 'slow', 'background')
  ),
  CONSTRAINT workplanner_node_priority_check CHECK (priority BETWEEN 0 AND 1000),
  CONSTRAINT workplanner_node_timeout_check CHECK (timeout_ms BETWEEN 100 AND 3600000),
  CONSTRAINT workplanner_node_attempt_check CHECK (attempt >= 0 AND max_attempts > 0),
  CONSTRAINT workplanner_node_error_object CHECK (
    error_json IS NULL OR jsonb_typeof(error_json) = 'object'
  ),
  CONSTRAINT workplanner_node_metrics_object CHECK (jsonb_typeof(metrics_json) = 'object')
);

CREATE TABLE IF NOT EXISTS public.workplanner_event (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  run_id UUID NOT NULL,
  node_id UUID NULL,
  sequence BIGINT GENERATED ALWAYS AS IDENTITY,
  category TEXT NOT NULL,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL,
  safe_detail_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  coverage_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT workplanner_event_run_tenant_fkey
    FOREIGN KEY (tenant_id, run_id)
    REFERENCES public.workplanner_run (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT workplanner_event_node_tenant_fkey
    FOREIGN KEY (tenant_id, node_id)
    REFERENCES public.workplanner_node(tenant_id, id)
    ON DELETE SET NULL,
  CONSTRAINT workplanner_event_category_check CHECK (
    category IN ('liveness', 'semantic_progress', 'diagnostic', 'terminal')
  ),
  CONSTRAINT workplanner_event_safe_detail_object CHECK (
    jsonb_typeof(safe_detail_json) = 'object'
  ),
  CONSTRAINT workplanner_event_coverage_object CHECK (
    jsonb_typeof(coverage_json) = 'object'
  ),
  CONSTRAINT workplanner_event_sequence_unique UNIQUE (run_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_workplanner_run_tenant_status_created
  ON public.workplanner_run (tenant_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_workplanner_run_lease
  ON public.workplanner_run (lease_until ASC)
  WHERE status IN ('planning', 'running', 'partial', 'waiting_for_background');

CREATE INDEX IF NOT EXISTS idx_workplanner_run_parent_broker
  ON public.workplanner_run (tenant_id, parent_broker_run_id, created_at ASC)
  WHERE parent_broker_run_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_workplanner_node_ready
  ON public.workplanner_node (tenant_id, run_id, priority DESC, run_after ASC, created_at ASC)
  WHERE status IN ('queued', 'retry_scheduled');

CREATE INDEX IF NOT EXISTS idx_workplanner_node_lease
  ON public.workplanner_node (lease_until ASC)
  WHERE status = 'running';

CREATE INDEX IF NOT EXISTS idx_workplanner_event_run_sequence
  ON public.workplanner_event (tenant_id, run_id, sequence ASC);

CREATE OR REPLACE FUNCTION public.workplanner_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS workplanner_run_set_updated_at ON public.workplanner_run;
CREATE TRIGGER workplanner_run_set_updated_at
BEFORE UPDATE ON public.workplanner_run
FOR EACH ROW
EXECUTE FUNCTION public.workplanner_touch_updated_at();

DROP TRIGGER IF EXISTS workplanner_node_set_updated_at ON public.workplanner_node;
CREATE TRIGGER workplanner_node_set_updated_at
BEFORE UPDATE ON public.workplanner_node
FOR EACH ROW
EXECUTE FUNCTION public.workplanner_touch_updated_at();

ALTER TABLE public.workplanner_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workplanner_run FORCE ROW LEVEL SECURITY;
ALTER TABLE public.workplanner_node ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workplanner_node FORCE ROW LEVEL SECURITY;
ALTER TABLE public.workplanner_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workplanner_event FORCE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.workplanner_run TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.workplanner_node TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.workplanner_event TO sara_app;
GRANT USAGE, SELECT ON SEQUENCE public.workplanner_event_sequence_seq TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.workplanner_run;
CREATE POLICY sara_app_tenant_isolation ON public.workplanner_run
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.workplanner_node;
CREATE POLICY sara_app_tenant_isolation ON public.workplanner_node
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.workplanner_event;
CREATE POLICY sara_app_tenant_isolation ON public.workplanner_event
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const rollbackSql = `
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.workplanner_event;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.workplanner_node;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.workplanner_run;

REVOKE USAGE, SELECT ON SEQUENCE public.workplanner_event_sequence_seq FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.workplanner_event FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.workplanner_node FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.workplanner_run FROM sara_app;

DROP TRIGGER IF EXISTS workplanner_node_set_updated_at ON public.workplanner_node;
DROP TRIGGER IF EXISTS workplanner_run_set_updated_at ON public.workplanner_run;
DROP FUNCTION IF EXISTS public.workplanner_touch_updated_at();

DROP INDEX IF EXISTS public.idx_workplanner_event_run_sequence;
DROP INDEX IF EXISTS public.idx_workplanner_node_lease;
DROP INDEX IF EXISTS public.idx_workplanner_node_ready;
DROP INDEX IF EXISTS public.idx_workplanner_run_parent_broker;
DROP INDEX IF EXISTS public.idx_workplanner_run_lease;
DROP INDEX IF EXISTS public.idx_workplanner_run_tenant_status_created;

DROP TABLE IF EXISTS public.workplanner_event;
DROP TABLE IF EXISTS public.workplanner_node;
DROP TABLE IF EXISTS public.workplanner_run;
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
