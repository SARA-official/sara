-- ACT-03 gate 1: the governed server-owned source for the subprocess parent budget snapshot.
--
-- This is NOT part of the ai_budget_* family. Those tables are provider cost-liability
-- projections: ai_budget_reservation is keyed by (tenant_id, attempt_id) and holds one immutable
-- per-provider-attempt cost estimate, and ai_budget_policy_version is a tenant/platform spend
-- ceiling per day or month. Neither carries a session, a subprocess, or the four dimensions
-- (input_tokens, output_tokens, tool_calls, cost_micros) that agent_subprocess_dispatch already
-- requires at write time. This table is the session-scoped subprocess budget authority and nothing
-- else reads or writes it.
--
-- Two governed quantities per row:
--   * per_subprocess_* is the ceiling a single spawned subprocess may reserve
--     (CoreEngineSubprocessParentSnapshot.policyBudgetCeiling).
--   * parent_session_* is the total pool one parent session may hand out across all of its
--     subprocesses. The loader derives parentPreReservationRemainingBudget from it by subtracting
--     what this parent session's already-terminal dispatches reserved; active siblings are
--     deducted separately by the authority from live dispatch rows, so nothing is counted twice.
--
-- Scope resolution mirrors ai_budget_policy_version: an enabled tenant row wins over the platform
-- row. enabled = false is the governed stop switch for new spawns under that scope; the loader
-- then returns no state and the authority fails closed without writing anything.
--
-- Integer (not bigint) columns are deliberate: the four dimensions travel through JSON as
-- JavaScript numbers, and node-postgres returns bigint columns as strings, which would silently
-- read every budget as NaN. The 2147483647 ceiling is ~2147 USD per parent session in micros,
-- far above any per-session subprocess budget this contract is meant to hand out.
CREATE TABLE public.agent_subprocess_budget_policy (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope text NOT NULL,
  tenant_id uuid REFERENCES public.tenant(id),
  enabled boolean NOT NULL DEFAULT true,
  per_subprocess_input_tokens integer NOT NULL,
  per_subprocess_output_tokens integer NOT NULL,
  per_subprocess_tool_calls integer NOT NULL,
  per_subprocess_cost_micros integer NOT NULL,
  parent_session_input_tokens integer NOT NULL,
  parent_session_output_tokens integer NOT NULL,
  parent_session_tool_calls integer NOT NULL,
  parent_session_cost_micros integer NOT NULL,
  source_revision text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_subprocess_budget_policy_scope_check
    CHECK (scope IN ('platform', 'tenant')),
  CONSTRAINT agent_subprocess_budget_policy_tenant_scope_check
    CHECK (
      (scope = 'platform' AND tenant_id IS NULL)
      OR (scope = 'tenant' AND tenant_id IS NOT NULL)
    ),
  CONSTRAINT agent_subprocess_budget_policy_nonnegative_check
    CHECK (
      per_subprocess_input_tokens >= 0
      AND per_subprocess_output_tokens >= 0
      AND per_subprocess_tool_calls >= 0
      AND per_subprocess_cost_micros >= 0
      AND parent_session_input_tokens >= 0
      AND parent_session_output_tokens >= 0
      AND parent_session_tool_calls >= 0
      AND parent_session_cost_micros >= 0
    ),
  CONSTRAINT agent_subprocess_budget_policy_ceiling_within_pool_check
    CHECK (
      per_subprocess_input_tokens <= parent_session_input_tokens
      AND per_subprocess_output_tokens <= parent_session_output_tokens
      AND per_subprocess_tool_calls <= parent_session_tool_calls
      AND per_subprocess_cost_micros <= parent_session_cost_micros
    ),
  CONSTRAINT agent_subprocess_budget_policy_source_revision_check
    CHECK (char_length(source_revision) BETWEEN 1 AND 200),
  CONSTRAINT agent_subprocess_budget_policy_created_by_check
    CHECK (char_length(created_by) BETWEEN 1 AND 200)
);

CREATE UNIQUE INDEX agent_subprocess_budget_policy_platform_uq
  ON public.agent_subprocess_budget_policy (scope)
  WHERE scope = 'platform';
CREATE UNIQUE INDEX agent_subprocess_budget_policy_tenant_uq
  ON public.agent_subprocess_budget_policy (tenant_id)
  WHERE scope = 'tenant';

-- The platform default. The pool is exactly four times the per-subprocess ceiling because
-- DEFAULT_MAX_ACTIVE_SUBPROCESS_SIBLINGS is 4: a parent may hold four ceiling-sized children at
-- once and no more, so the pool neither strands budget nor hands out a fifth reservation. The
-- ceiling itself is one deliberately conservative delegated turn; it is data, not code, and an
-- owner can retune it per tenant without a deploy.
--
-- Seeded before the table is locked down on purpose: FORCE ROW LEVEL SECURITY applies to the table
-- owner as well, and the only policy this migration installs is a SELECT policy, so an INSERT after
-- that point fails with 42501 even as sara_migration_admin. Ordering is the fix, not an INSERT
-- policy that would also grant the runtime a write path it must not have.
INSERT INTO public.agent_subprocess_budget_policy (
  scope,
  tenant_id,
  enabled,
  per_subprocess_input_tokens,
  per_subprocess_output_tokens,
  per_subprocess_tool_calls,
  per_subprocess_cost_micros,
  parent_session_input_tokens,
  parent_session_output_tokens,
  parent_session_tool_calls,
  parent_session_cost_micros,
  source_revision,
  created_by
) VALUES (
  'platform',
  NULL,
  true,
  120000,
  24000,
  32,
  250000,
  480000,
  96000,
  128,
  1000000,
  'act-03-gate-1-subprocess-parent-budget-v1',
  'migration:V20260921011000__agent_subprocess_budget_policy'
);

ALTER TABLE public.agent_subprocess_budget_policy OWNER TO sara_migration_admin;
ALTER TABLE public.agent_subprocess_budget_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_subprocess_budget_policy FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.agent_subprocess_budget_policy FROM PUBLIC, anon, authenticated;
CREATE POLICY agent_subprocess_budget_policy_tenant_select_v1
  ON public.agent_subprocess_budget_policy FOR SELECT TO sara_app
  USING (
    scope = 'platform'
    OR tenant_id = public.app_current_tenant_id()
    OR public.app_is_platform_admin()
  );
GRANT SELECT ON public.agent_subprocess_budget_policy TO sara_app, service_role;
