-- Detached Evidence Research W1.1 foundation — unit C: P10 same-employee subprocess dispatch.
--
-- This migration creates inactive, additive-only storage. Productive dispatch creation stays
-- disabled until the canonical child-session factory plus P11 result delivery and P12
-- cancellation/recovery are verified — see AgentSubprocessDispatchTable's own comment in
-- apps/core/src/config/database.ts ("Schema staging remains deferred; productive creation stays
-- disabled until P11/P12 and the canonical child-session seam land"). No route, capability, or
-- runtime writer is activated by this migration.
--
-- Source: derived from the Kysely `AgentSubprocessDispatchTable` interface in
-- apps/core/src/config/database.ts and the real call sites that already read/write this relation —
-- apps/core/src/coreengine/subprocessPersistencePorts.ts (findParentSpawnSnapshotInTransaction,
-- persistSubprocessSpawnInTransaction's `insertInto('agent_subprocess_dispatch')`,
-- loadSubprocessCancellationSnapshotInTransaction) and
-- apps/core/src/ai-employees/canonical/sources/research/context.ts (loadDispatchRow, the new
-- detached-research context source this schema gap blocks) — plus
-- apps/core/src/ai-employees/canonical/runtime/schemaReadiness.ts
-- (AGENT_RUNTIME_DURABILITY_REQUIRED_COLUMNS.agent_subprocess_dispatch and
-- AGENT_RUNTIME_DURABILITY_REQUIRED_UNIQUE_INDEXES), which is the code's own authoritative
-- column/type/index census. Column-for-column identical to the existing engineering draft at
-- docs/agent0826/draft-sql/DRAFT_agent_subprocess_dispatch_v1.sql ("INERT DRAFT ONLY. Do not
-- stage, register, calibrate, or apply this file."); this migration assigns it the real
-- timestamped name and re-derives every column against the Kysely contract rather than trusting
-- the draft on its own.
--
-- UNDETERMINED, STATED HERE (not derivable from the code): the four CREATE UNIQUE INDEX
-- statements below add composite-column uniqueness on four tables this migration does not
-- otherwise touch (agent, agent_session, agent_session_run, agent_session_step), purely so this
-- table's FOREIGN KEY constraints have a matching unique target. `public.agent` already carries
-- `uq_agent_id_tenant ON (id, tenant_id)` — the same two columns in reversed order — and whether
-- PostgreSQL would accept that existing index as the FK target instead (making
-- `agent_tenant_id_id_uq` redundant) is a decision the prior investigation left explicitly open
-- (docs/agent0826/activation/10-required-schema.md, decision D6; docs/agent0826/activation/
-- 50-risks.md, R3) and that verifying requires creating the FK — DDL outside this task's boundary.
-- This migration keeps all four indexes, matching the existing draft's own choice; it does not
-- resolve D6.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE UNIQUE INDEX IF NOT EXISTS agent_tenant_id_id_uq
  ON public.agent (tenant_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS agent_session_tenant_id_id_uq
  ON public.agent_session (tenant_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS agent_session_run_tenant_session_id_id_uq
  ON public.agent_session_run (tenant_id, session_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS agent_session_step_tenant_run_id_id_uq
  ON public.agent_session_step (tenant_id, run_id, id);

CREATE TABLE IF NOT EXISTS public.agent_subprocess_dispatch (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  owner_employee_id UUID NOT NULL,
  root_session_id UUID NOT NULL,
  parent_session_id UUID NOT NULL,
  parent_run_id UUID NOT NULL,
  parent_step_id UUID NOT NULL,
  parent_tool_call_id TEXT NOT NULL,
  child_session_id UUID NOT NULL,
  objective TEXT NOT NULL CHECK (length(btrim(objective)) BETWEEN 1 AND 8000),
  expected_output_schema_json JSONB NOT NULL
    CHECK (jsonb_typeof(expected_output_schema_json) = 'object'),
  context_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(context_refs_json) = 'array'),
  evidence_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(evidence_refs_json) = 'array'),
  allowed_tools_json JSONB NOT NULL
    CHECK (jsonb_typeof(allowed_tools_json) = 'array'),
  denied_tools_json JSONB NOT NULL
    CHECK (jsonb_typeof(denied_tools_json) = 'array'),
  -- Exact effective-authority shape. Both data and write scopes are durable; neither exists only
  -- in an in-memory policy decision.
  write_scope_json JSONB NOT NULL
    CHECK (
      jsonb_typeof(write_scope_json) = 'object'
      AND jsonb_typeof(write_scope_json -> 'data_scopes') = 'array'
      AND jsonb_typeof(write_scope_json -> 'write_scopes') = 'array'
      AND write_scope_json - 'data_scopes' - 'write_scopes' = '{}'::jsonb
    ),
  budget_reserved_json JSONB NOT NULL
    CHECK (
      jsonb_typeof(budget_reserved_json) = 'object'
      AND budget_reserved_json ?& ARRAY[
        'input_tokens',
        'output_tokens',
        'tool_calls',
        'cost_micros'
      ]
    ),
  policy_snapshot_ref TEXT NOT NULL CHECK (length(btrim(policy_snapshot_ref)) BETWEEN 1 AND 512),
  idempotency_key TEXT NOT NULL CHECK (length(btrim(idempotency_key)) BETWEEN 1 AND 256),
  deadline_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp(),
  CONSTRAINT agent_subprocess_dispatch_tenant_fk
    FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE,
  CONSTRAINT agent_subprocess_dispatch_owner_fk
    FOREIGN KEY (tenant_id, owner_employee_id)
    REFERENCES public.agent(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_subprocess_dispatch_root_session_fk
    FOREIGN KEY (tenant_id, root_session_id)
    REFERENCES public.agent_session(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_subprocess_dispatch_parent_session_fk
    FOREIGN KEY (tenant_id, parent_session_id)
    REFERENCES public.agent_session(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_subprocess_dispatch_parent_run_fk
    FOREIGN KEY (tenant_id, parent_session_id, parent_run_id)
    REFERENCES public.agent_session_run(tenant_id, session_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_subprocess_dispatch_parent_step_fk
    FOREIGN KEY (tenant_id, parent_run_id, parent_step_id)
    REFERENCES public.agent_session_step(tenant_id, run_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_subprocess_dispatch_child_session_fk
    FOREIGN KEY (tenant_id, child_session_id)
    REFERENCES public.agent_session(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_subprocess_dispatch_child_session_uq UNIQUE (tenant_id, child_session_id),
  CONSTRAINT agent_subprocess_dispatch_idempotency_uq UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT agent_subprocess_dispatch_tool_call_uq
    UNIQUE (tenant_id, parent_run_id, parent_tool_call_id)
);

ALTER TABLE public.agent_subprocess_dispatch OWNER TO sara_migration_admin;

ALTER TABLE public.agent_subprocess_dispatch ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_subprocess_dispatch FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.agent_subprocess_dispatch FROM PUBLIC, anon, authenticated, sara_app, service_role;
GRANT SELECT, INSERT ON TABLE public.agent_subprocess_dispatch TO sara_app;

CREATE POLICY agent_subprocess_dispatch_tenant_select_v1
  ON public.agent_subprocess_dispatch
  FOR SELECT
  TO sara_app
  USING (tenant_id = public.app_current_tenant_id());

CREATE POLICY agent_subprocess_dispatch_tenant_insert_v1
  ON public.agent_subprocess_dispatch
  FOR INSERT
  TO sara_app
  WITH CHECK (tenant_id = public.app_current_tenant_id());

-- P10 dispatch is immutable end to end (see the AgentSubprocessDispatchTable comment): no UPDATE
-- or DELETE grant is issued to sara_app above, and this trigger fails closed even for a role that
-- somehow acquires one later (e.g. a future GRANT ALL) or connects with owner privilege directly.
CREATE FUNCTION public.reject_agent_subprocess_dispatch_mutation_v1()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'agent_subprocess_dispatch is immutable';
END;
$$;

REVOKE ALL ON FUNCTION public.reject_agent_subprocess_dispatch_mutation_v1() FROM PUBLIC;

CREATE TRIGGER agent_subprocess_dispatch_immutable_v1
  BEFORE UPDATE OR DELETE ON public.agent_subprocess_dispatch
  FOR EACH ROW
  EXECUTE FUNCTION public.reject_agent_subprocess_dispatch_mutation_v1();
