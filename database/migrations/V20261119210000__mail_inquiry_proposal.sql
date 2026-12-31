SET LOCAL lock_timeout = '2s';

CREATE TABLE public.mail_inquiry_proposal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  user_id uuid NOT NULL,
  email_message_id uuid NOT NULL,
  thread_id uuid NOT NULL,
  reason text,
  confidence numeric NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'confirmed', 'rejected')),
  decided_by uuid,
  decided_at timestamptz,
  lead_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id, email_message_id),
  UNIQUE (tenant_id, user_id, thread_id)
);
CREATE INDEX mail_inquiry_proposal_daily_idx ON public.mail_inquiry_proposal (tenant_id, created_at);
ALTER TABLE public.mail_inquiry_proposal ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mail_inquiry_proposal FORCE ROW LEVEL SECURITY;
CREATE POLICY sara_app_tenant_isolation ON public.mail_inquiry_proposal TO sara_app
  USING (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id())
  WITH CHECK (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id());
GRANT SELECT, INSERT, UPDATE ON public.mail_inquiry_proposal TO sara_app, service_role;
