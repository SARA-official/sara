SET LOCAL lock_timeout = '2s';

-- Last-instance outbound policy. Default absence retains normal delivery; Demo's explicit
-- own_addresses_only row is a separately authorized the maintainer data operation.
CREATE TABLE public.outbound_hard_gate_setting (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenant(id) ON DELETE CASCADE,
  mode text NOT NULL CHECK (mode IN ('off', 'own_addresses_only', 'normal')),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.outbound_hard_gate_setting OWNER TO sara_migration_admin;
ALTER TABLE public.outbound_hard_gate_setting ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outbound_hard_gate_setting FORCE ROW LEVEL SECURITY;
CREATE POLICY sara_app_tenant_isolation ON public.outbound_hard_gate_setting
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
REVOKE ALL ON TABLE public.outbound_hard_gate_setting FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.outbound_hard_gate_setting TO sara_app;
COMMENT ON TABLE public.outbound_hard_gate_setting IS
  'Human Settings-only last-instance mail gate; not a proposal, worker patch, or agent tool setting.';

CREATE TABLE public.outbound_hard_gate_setting_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  old_mode text NOT NULL CHECK (old_mode IN ('off', 'own_addresses_only', 'normal')),
  new_mode text NOT NULL CHECK (new_mode IN ('off', 'own_addresses_only', 'normal')),
  changed_by uuid NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbound_hard_gate_setting_audit_tenant_time_idx
  ON public.outbound_hard_gate_setting_audit (tenant_id, changed_at DESC, id DESC);
ALTER TABLE public.outbound_hard_gate_setting_audit OWNER TO sara_migration_admin;
ALTER TABLE public.outbound_hard_gate_setting_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outbound_hard_gate_setting_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY sara_app_tenant_isolation ON public.outbound_hard_gate_setting_audit
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
REVOKE ALL ON TABLE public.outbound_hard_gate_setting_audit FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON TABLE public.outbound_hard_gate_setting_audit TO sara_app;

ALTER TYPE public.outbound_send_status_enum ADD VALUE IF NOT EXISTS 'blocked';
ALTER TABLE public.outbound_send_attempt ADD COLUMN reason_code text;
ALTER TABLE public.outbound_draft ADD COLUMN blocked_reason text;
COMMENT ON COLUMN public.outbound_send_attempt.reason_code IS
  'Last-instance policy refusal reason; a blocked attempt remains not_accepted and is never retried.';
COMMENT ON COLUMN public.outbound_draft.blocked_reason IS
  'Human-readable outbound policy refusal; draft content, attachments, and history are retained.';
