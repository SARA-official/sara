SET LOCAL lock_timeout = '2s';

-- 5.45 G: diagnostic attempts, never business records. No changes to existing data/grants.
CREATE TABLE public.tool_argument_repair_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  run_id uuid NOT NULL REFERENCES public.agent_session_run(id) ON DELETE CASCADE,
  step_id uuid REFERENCES public.agent_session_step(id) ON DELETE CASCADE,
  tool_call_id text,
  attempted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  model text,
  tool text NOT NULL,
  operation text,
  stage text NOT NULL CHECK (stage IN ('A', 'B', 'C')),
  field_paths jsonb NOT NULL,
  before_json jsonb NOT NULL,
  after_json jsonb NOT NULL,
  reason text NOT NULL,
  confidence double precision CHECK (confidence BETWEEN 0 AND 1),
  duration_ms integer NOT NULL CHECK (duration_ms >= 0),
  outcome text NOT NULL CHECK (outcome IN ('pending', 'executed_ok', 'rejected', 'to_model')),
  result_error_code text,
  corrective_action text
);
ALTER TABLE public.tool_argument_repair_log OWNER TO sara_migration_admin;
ALTER TABLE public.tool_argument_repair_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_argument_repair_log FORCE ROW LEVEL SECURITY;
-- The row's run/step must belong to its tenant; an id alone never establishes authority.
CREATE POLICY sara_app_tenant_isolation ON public.tool_argument_repair_log FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id)
    AND EXISTS (SELECT 1 FROM public.agent_session_run r
      WHERE r.id = run_id AND r.tenant_id = tool_argument_repair_log.tenant_id)
    AND (step_id IS NULL OR EXISTS (SELECT 1 FROM public.agent_session_step s
      WHERE s.id = step_id AND s.run_id = tool_argument_repair_log.run_id
        AND s.tenant_id = tool_argument_repair_log.tenant_id)));
REVOKE ALL ON public.tool_argument_repair_log FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.tool_argument_repair_log TO sara_app;
CREATE INDEX tool_argument_repair_log_tenant_time ON public.tool_argument_repair_log (tenant_id, attempted_at);

-- SECURITY INVOKER preserves forced RLS, including when the view is queried directly.
-- Attempts, not changed fields, are the denominator. Pending attempts remain visible.
CREATE VIEW public.tool_argument_repair_daily WITH (security_invoker = true) AS
  SELECT tenant_id, (attempted_at AT TIME ZONE 'Europe/Vienna')::date AS day, model, tool,
    count(*) FILTER (WHERE stage = 'A') AS a,
    count(*) FILTER (WHERE stage = 'B') AS b,
    count(*) FILTER (WHERE stage = 'C') AS c,
    count(*) FILTER (WHERE stage = 'B' AND outcome = 'executed_ok')::numeric
      / NULLIF(count(*) FILTER (WHERE stage = 'B'), 0) AS b_hit_rate,
    count(*) FILTER (WHERE outcome = 'pending') AS pending
  FROM public.tool_argument_repair_log GROUP BY tenant_id, day, model, tool;
ALTER VIEW public.tool_argument_repair_daily OWNER TO sara_migration_admin;
GRANT SELECT ON public.tool_argument_repair_daily TO sara_app;
CREATE VIEW public.tool_argument_repair_daily_reasons WITH (security_invoker = true) AS
  WITH reasons AS (
    SELECT tenant_id, (attempted_at AT TIME ZONE 'Europe/Vienna')::date AS day, model, tool, reason, count(*) AS attempts
    FROM public.tool_argument_repair_log GROUP BY tenant_id, day, model, tool, reason
  ) SELECT *, dense_rank() OVER (PARTITION BY tenant_id, day, model, tool ORDER BY attempts DESC) AS reason_rank
    FROM reasons;
ALTER VIEW public.tool_argument_repair_daily_reasons OWNER TO sara_migration_admin;
GRANT SELECT ON public.tool_argument_repair_daily_reasons TO sara_app;
COMMENT ON VIEW public.tool_argument_repair_daily_reasons IS
  'All reasons remain reachable; top ten: WHERE reason_rank <= 10. Ties are retained.';
