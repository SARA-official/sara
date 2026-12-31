SET LOCAL lock_timeout = '2s';
CREATE TABLE public.decision_option_set (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  user_id uuid NOT NULL,
  target_type text NOT NULL CHECK (target_type = 'outbound_draft'),
  target_id uuid NOT NULL REFERENCES public.outbound_draft(id),
  target_version integer NOT NULL CHECK (target_version > 0),
  alternatives jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(alternatives) = 'array' AND jsonb_array_length(alternatives) <= 2),
  rejection_reasons jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(rejection_reasons) = 'array' AND jsonb_array_length(rejection_reasons) <= 3),
  producer text NOT NULL CHECK (producer IN ('chat', 'background')),
  prompt_id text NOT NULL,
  trace_id uuid,
  model text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, target_type, target_id, target_version)
);
ALTER TABLE public.decision_option_set OWNER TO sara_migration_admin;
ALTER TABLE public.decision_option_set ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.decision_option_set FORCE ROW LEVEL SECURITY;
CREATE POLICY decision_option_set_owner ON public.decision_option_set TO sara_app
  USING (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id())
  WITH CHECK (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id()
    AND EXISTS (SELECT 1 FROM public.outbound_draft d WHERE d.id = target_id
      AND d.tenant_id = decision_option_set.tenant_id AND d.user_id = decision_option_set.user_id
      AND d.version = target_version));
GRANT SELECT, INSERT ON public.decision_option_set TO sara_app;
