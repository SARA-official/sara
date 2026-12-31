SET LOCAL lock_timeout = '2s';

-- Personal corrections and one-time sender questions; workspace reasons retain stable references.
-- Runtime owner/mailbox authorization supplements tenant RLS. No backfill or existing-row rewrite.
CREATE TABLE public.email_classification_reason (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  label text NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  archived_at timestamptz,
  created_by_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id)
);
CREATE TABLE public.email_classification_correction (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  email_id uuid NOT NULL,
  user_id uuid NOT NULL,
  actor_user_id uuid NOT NULL,
  field text NOT NULL CHECK (field IN ('importance','urgency')),
  action text NOT NULL CHECK (action IN ('correct','confirm')),
  previous_value text CHECK (previous_value IN ('low','normal','high')),
  value text NOT NULL CHECK (value IN ('low','normal','high')),
  reason_ids uuid[] NOT NULL DEFAULT '{}',
  free_text text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id,email_id) REFERENCES public.email_message(tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX idx_email_classification_correction_owner_email
  ON public.email_classification_correction (tenant_id,user_id,email_id,field,created_at DESC,id DESC);
CREATE TABLE public.email_classification_rule (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  actor_user_id uuid NOT NULL,
  sender_email_norm text NOT NULL,
  scope text NOT NULL CHECK (scope IN ('sender','domain')),
  match_value text NOT NULL,
  field text NOT NULL CHECK (field IN ('importance','urgency')),
  value text NOT NULL CHECK (value IN ('low','normal','high')),
  status text NOT NULL CHECK (status IN ('pending','active','declined','revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz,
  revoked_at timestamptz,
  UNIQUE (tenant_id,user_id,sender_email_norm)
);
ALTER TABLE public.email_classification_reason OWNER TO sara_migration_admin;
ALTER TABLE public.email_classification_reason ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_classification_reason FORCE ROW LEVEL SECURITY;
CREATE POLICY sara_app_tenant_isolation ON public.email_classification_reason
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
GRANT SELECT, INSERT, UPDATE ON TABLE public.email_classification_reason TO sara_app, service_role;
ALTER TABLE public.email_classification_correction OWNER TO sara_migration_admin;
ALTER TABLE public.email_classification_correction ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_classification_correction FORCE ROW LEVEL SECURITY;
CREATE POLICY sara_app_tenant_isolation ON public.email_classification_correction
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
GRANT SELECT, INSERT, UPDATE ON TABLE public.email_classification_correction TO sara_app, service_role;
ALTER TABLE public.email_classification_rule OWNER TO sara_migration_admin;
ALTER TABLE public.email_classification_rule ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_classification_rule FORCE ROW LEVEL SECURITY;
CREATE POLICY sara_app_tenant_isolation ON public.email_classification_rule
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
GRANT SELECT, INSERT, UPDATE ON TABLE public.email_classification_rule TO sara_app, service_role;
COMMENT ON TABLE public.email_classification_correction IS
  'Append-only owner feedback; reason_ids are validated and hydrated within tenant by Core. Confirmations never override or train sender rules.';
COMMENT ON TABLE public.email_classification_rule IS
  'One question per owner and sender, retained as pending/active/declined/revoked. Only explicitly accepted active rules apply.';
