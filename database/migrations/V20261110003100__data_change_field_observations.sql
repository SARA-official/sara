SET LOCAL lock_timeout = '2s';

-- 1.78: source observations are business evidence, separate from execution/audit receipts.
-- This ledger is append-only for the application. No existing business-table rights change.
CREATE TABLE public.data_change_field_observation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  user_id uuid,
  agent_id uuid NOT NULL,
  run_id uuid NOT NULL,
  step_id uuid NOT NULL,
  tool_call_id text NOT NULL CHECK (length(btrim(tool_call_id)) > 0),
  entity text NOT NULL CHECK (entity IN ('task', 'contact', 'contact_company', 'company', 'initiative', 'note', 'custom_entity_record')),
  record_ref text NOT NULL CHECK (length(btrim(record_ref)) > 0),
  field_path text NOT NULL CHECK (length(btrim(field_path)) > 0),
  value_json jsonb NOT NULL,
  source_status text NOT NULL CHECK (source_status IN ('sourced', 'no_source')),
  source_ref text,
  source_version text,
  quote_or_reason text,
  observation_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT data_change_field_observation_source CHECK (
    (source_status = 'no_source' AND source_ref IS NULL AND source_version IS NULL AND quote_or_reason IS NULL)
    OR (source_status = 'sourced' AND source_ref IS NOT NULL AND source_version IS NOT NULL
      AND quote_or_reason IS NOT NULL AND length(btrim(source_ref)) BETWEEN 1 AND 2048
      AND length(btrim(source_version)) > 0 AND length(btrim(quote_or_reason)) BETWEEN 1 AND 1500)),
  UNIQUE (tenant_id, run_id, step_id, tool_call_id, entity, record_ref, field_path)
);
ALTER TABLE public.data_change_field_observation OWNER TO sara_migration_admin;
ALTER TABLE public.data_change_field_observation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.data_change_field_observation FORCE ROW LEVEL SECURITY;
CREATE POLICY data_change_field_observation_read ON public.data_change_field_observation
  FOR SELECT TO sara_app USING (public.app_can_access_tenant(tenant_id)
    AND (user_id = public.app_current_user_id()
      OR (user_id IS NULL AND public.app_current_tenant_role() = 'worker')));
CREATE POLICY data_change_field_observation_append ON public.data_change_field_observation
  FOR INSERT TO sara_app WITH CHECK (public.app_can_access_tenant(tenant_id)
    AND (user_id = public.app_current_user_id()
      OR (user_id IS NULL AND public.app_current_tenant_role() = 'worker'))
    AND EXISTS (SELECT 1 FROM public.agent_session_run run
      JOIN public.agent_session session ON session.id = run.session_id
        AND session.tenant_id = run.tenant_id
      WHERE run.id = data_change_field_observation.run_id
        AND run.tenant_id = data_change_field_observation.tenant_id
        AND session.agent_id = data_change_field_observation.agent_id
        AND (run.chat_turn_id IS NULL OR EXISTS (
          SELECT 1 FROM public.chat_turn turn WHERE turn.id = run.chat_turn_id
            AND turn.tenant_id = data_change_field_observation.tenant_id
            AND turn.agent_id = data_change_field_observation.agent_id
            AND turn.requested_by_user_id = data_change_field_observation.user_id)))
    AND EXISTS (SELECT 1 FROM public.agent_session_step step
      WHERE step.id = data_change_field_observation.step_id
        AND step.run_id = data_change_field_observation.run_id
        AND step.tenant_id = data_change_field_observation.tenant_id));
REVOKE ALL ON public.data_change_field_observation FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.data_change_field_observation TO sara_app;
CREATE INDEX data_change_field_observation_record ON public.data_change_field_observation
  (tenant_id, entity, record_ref, created_at);
COMMENT ON TABLE public.data_change_field_observation IS
  'Field observations of admitted data.change writes. A missing carrier is explicit no_source; execution identity is server-owned. Private source quotes remain principal-scoped.';
