SET LOCAL lock_timeout = '2s';

-- 9.13: a model assessment accompanies the existing email extraction, never an Atomic Unit.
-- Ownership, runtime grants and forced tenant RLS match email_lane_e_result.
CREATE TABLE public.email_message_assessment (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  email_message_id uuid NOT NULL,
  user_id uuid NOT NULL,
  important boolean,
  urgent boolean,
  reason text CHECK (char_length(reason) BETWEEN 1 AND 160),
  needs_decision boolean,
  decision_question text,
  due_at timestamptz,
  provider text,
  model text,
  source_hash text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  assessed_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL CHECK (status IN ('complete','unavailable')),
  info_notification_id uuid,
  PRIMARY KEY (tenant_id,email_message_id,source_hash),
  CONSTRAINT email_message_assessment_message_tenant_fkey
    FOREIGN KEY (tenant_id,email_message_id) REFERENCES public.email_message(tenant_id,id) ON DELETE CASCADE,
  CONSTRAINT email_message_assessment_user_tenant_fkey
    FOREIGN KEY (user_id,tenant_id) REFERENCES public.user_roles(user_id,tenant_id) ON DELETE CASCADE,
  CONSTRAINT email_message_assessment_payload_check CHECK (
    (status='complete' AND important IS NOT NULL AND urgent IS NOT NULL
      AND reason IS NOT NULL AND needs_decision IS NOT NULL)
    OR (status='unavailable' AND important IS NULL AND urgent IS NULL AND reason IS NULL
      AND needs_decision IS NULL AND decision_question IS NULL AND due_at IS NULL)
  )
);
ALTER TABLE public.email_message_assessment OWNER TO sara_migration_admin;
ALTER TABLE public.email_message_assessment ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_message_assessment FORCE ROW LEVEL SECURITY;
CREATE POLICY sara_app_tenant_isolation ON public.email_message_assessment
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
GRANT SELECT, INSERT, UPDATE ON TABLE public.email_message_assessment TO sara_app, service_role;
COMMENT ON TABLE public.email_message_assessment IS
  'Importance/urgency from the same email_message knowledge.generation call, separate from extracted facts. One result per tenant, mail and source hash; unavailable never notifies.';
