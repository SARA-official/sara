-- Product provenance. Routine approvals continue to require a real Chat turn.
SET LOCAL lock_timeout = '2s';

CREATE TABLE public.prepared_user_approval (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  run_id uuid NOT NULL,
  entry_ref text NOT NULL,
  entry_revision text NOT NULL,
  source_key text NOT NULL,
  revision text NOT NULL,
  effects jsonb NOT NULL CHECK (jsonb_typeof(effects) = 'array' AND jsonb_array_length(effects) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  selected_ids text[],
  decided_at timestamptz,
  results jsonb,
  context_turn_id uuid,
  UNIQUE (tenant_id, user_id, source_key),
  FOREIGN KEY (tenant_id, user_id, run_id) REFERENCES public.today_system_c_run(tenant_id, user_id, id),
  FOREIGN KEY (tenant_id, context_turn_id) REFERENCES public.chat_turn(tenant_id, id) ON DELETE SET NULL (context_turn_id),
  CHECK ((selected_ids IS NULL AND decided_at IS NULL AND results IS NULL AND context_turn_id IS NULL)
    OR (selected_ids IS NOT NULL AND decided_at IS NOT NULL AND results IS NOT NULL
      AND jsonb_typeof(results) = 'array' AND jsonb_array_length(results) = jsonb_array_length(effects)))
);

ALTER TABLE public.prepared_user_approval OWNER TO sara_migration_admin;
ALTER TABLE public.prepared_user_approval ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_user_approval FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.prepared_user_approval FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT, INSERT ON public.prepared_user_approval TO sara_app;
GRANT UPDATE (selected_ids, decided_at, results, context_turn_id) ON public.prepared_user_approval TO sara_app;
CREATE POLICY prepared_user_approval_owner ON public.prepared_user_approval TO sara_app
  USING (tenant_id = public.app_current_tenant_id() AND public.app_can_access_tenant(tenant_id)
    AND user_id = public.app_current_user_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id() AND public.app_can_access_tenant(tenant_id)
    AND user_id = public.app_current_user_id());
