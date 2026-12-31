CREATE TABLE public.subject_last_contact (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  object_ref_id uuid NOT NULL,
  last_turn_id uuid NOT NULL,
  last_contact_at timestamptz NOT NULL,
  delivered_state jsonb NOT NULL CHECK (jsonb_typeof(delivered_state) = 'object'),
  is_test boolean NOT NULL,
  PRIMARY KEY (tenant_id, user_id, object_ref_id),
  FOREIGN KEY (tenant_id, object_ref_id) REFERENCES public.object_ref (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, last_turn_id) REFERENCES public.chat_turn (tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE public.subject_last_contact ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subject_last_contact FORCE ROW LEVEL SECURITY;
CREATE POLICY subject_contact_owner ON public.subject_last_contact TO sara_app
  USING (tenant_id = (SELECT public.app_current_tenant_id()) AND user_id = (SELECT public.app_current_user_id()))
  WITH CHECK (tenant_id = (SELECT public.app_current_tenant_id()) AND user_id = (SELECT public.app_current_user_id()));
GRANT SELECT, INSERT, UPDATE ON public.subject_last_contact TO sara_app;
