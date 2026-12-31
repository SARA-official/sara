/**
 * Migration: Tool Broker foundation v1
 *
 * Adds the authoritative tenant-scoped Broker run and progress ledger. Raw
 * provider payloads and credentials must never be stored in these tables.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
CREATE TABLE IF NOT EXISTS public.tool_broker_run (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  requested_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  agent_session_id UUID NULL REFERENCES public.agent_session(id) ON DELETE SET NULL,
  agent_session_run_id UUID NULL REFERENCES public.agent_session_run(id) ON DELETE SET NULL,
  idempotency_key TEXT NOT NULL,
  trace_id UUID NOT NULL DEFAULT gen_random_uuid(),
  surface TEXT NOT NULL DEFAULT 'chat',
  capability_id TEXT NOT NULL,
  capability_version TEXT NOT NULL,
  adapter_key TEXT NULL,
  adapter_version TEXT NULL,
  normalized_schema_version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'created',
  status_message TEXT NULL,
  intent_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  plan_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  result_json JSONB NULL,
  error_json JSONB NULL,
  coverage_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  policy_decision_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  metrics_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  started_at TIMESTAMPTZ NULL,
  semantic_progress_at TIMESTAMPTZ NULL,
  cancel_requested_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_broker_run_surface_check CHECK (
    surface IN ('chat', 'task', 'chore', 'api', 'worker')
  ),
  CONSTRAINT tool_broker_run_status_check CHECK (
    status IN (
      'created',
      'planning',
      'executing',
      'waiting_for_provider',
      'paginating',
      'partial',
      'completed',
      'failed',
      'cancel_requested',
      'cancelled',
      'timed_out'
    )
  ),
  CONSTRAINT tool_broker_run_intent_object CHECK (jsonb_typeof(intent_json) = 'object'),
  CONSTRAINT tool_broker_run_plan_object CHECK (jsonb_typeof(plan_json) = 'object'),
  CONSTRAINT tool_broker_run_result_object CHECK (
    result_json IS NULL OR jsonb_typeof(result_json) = 'object'
  ),
  CONSTRAINT tool_broker_run_error_object CHECK (
    error_json IS NULL OR jsonb_typeof(error_json) = 'object'
  ),
  CONSTRAINT tool_broker_run_coverage_object CHECK (jsonb_typeof(coverage_json) = 'object'),
  CONSTRAINT tool_broker_run_policy_object CHECK (jsonb_typeof(policy_decision_json) = 'object'),
  CONSTRAINT tool_broker_run_metrics_object CHECK (jsonb_typeof(metrics_json) = 'object'),
  CONSTRAINT tool_broker_run_idempotency_unique UNIQUE (tenant_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS public.tool_broker_progress_event (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  broker_run_id UUID NOT NULL REFERENCES public.tool_broker_run(id) ON DELETE CASCADE,
  sequence BIGINT GENERATED ALWAYS AS IDENTITY,
  category TEXT NOT NULL,
  event_type TEXT NOT NULL,
  phase TEXT NULL,
  status TEXT NOT NULL,
  safe_detail_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  coverage_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_broker_progress_category_check CHECK (
    category IN ('liveness', 'semantic_progress', 'diagnostic', 'terminal')
  ),
  CONSTRAINT tool_broker_progress_detail_object CHECK (
    jsonb_typeof(safe_detail_json) = 'object'
  ),
  CONSTRAINT tool_broker_progress_coverage_object CHECK (
    jsonb_typeof(coverage_json) = 'object'
  ),
  CONSTRAINT tool_broker_progress_sequence_unique UNIQUE (broker_run_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_tool_broker_run_tenant_status_created
  ON public.tool_broker_run (tenant_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_tool_broker_run_agent_attempt
  ON public.tool_broker_run (tenant_id, agent_session_run_id, created_at ASC)
  WHERE agent_session_run_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tool_broker_progress_run_sequence
  ON public.tool_broker_progress_event (tenant_id, broker_run_id, sequence ASC);

CREATE OR REPLACE FUNCTION public.tool_broker_run_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tool_broker_run_set_updated_at ON public.tool_broker_run;
CREATE TRIGGER tool_broker_run_set_updated_at
BEFORE UPDATE ON public.tool_broker_run
FOR EACH ROW
EXECUTE FUNCTION public.tool_broker_run_touch_updated_at();

ALTER TABLE public.tool_broker_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_run FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_progress_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_progress_event FORCE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.tool_broker_run TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.tool_broker_progress_event TO sara_app;
GRANT USAGE, SELECT ON SEQUENCE public.tool_broker_progress_event_sequence_seq TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_run;
CREATE POLICY sara_app_tenant_isolation ON public.tool_broker_run
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_progress_event;
CREATE POLICY sara_app_tenant_isolation ON public.tool_broker_progress_event
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const rollbackSql = `
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_progress_event;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_run;

REVOKE USAGE, SELECT ON SEQUENCE public.tool_broker_progress_event_sequence_seq FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.tool_broker_progress_event FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.tool_broker_run FROM sara_app;

DROP TRIGGER IF EXISTS tool_broker_run_set_updated_at ON public.tool_broker_run;
DROP FUNCTION IF EXISTS public.tool_broker_run_touch_updated_at();

DROP INDEX IF EXISTS public.idx_tool_broker_progress_run_sequence;
DROP INDEX IF EXISTS public.idx_tool_broker_run_agent_attempt;
DROP INDEX IF EXISTS public.idx_tool_broker_run_tenant_status_created;

DROP TABLE IF EXISTS public.tool_broker_progress_event;
DROP TABLE IF EXISTS public.tool_broker_run;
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
