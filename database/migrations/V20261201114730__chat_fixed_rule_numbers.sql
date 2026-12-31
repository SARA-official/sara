-- Immutable display numbers for owner-confirmed Chat rules.
SET LOCAL lock_timeout = '2s';

CREATE TABLE public.chat_fixed_rule_number (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  workspace_key uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'
    CHECK (workspace_key = '00000000-0000-0000-0000-000000000000'),
  unit_id uuid NOT NULL,
  rule_number bigint NOT NULL CHECK (rule_number > 0),
  PRIMARY KEY (tenant_id, user_id, unit_id),
  UNIQUE (tenant_id, user_id, rule_number),
  FOREIGN KEY (tenant_id, workspace_key, unit_id)
    REFERENCES public.atomic_unit (tenant_id, workspace_key, id) ON DELETE CASCADE
);

ALTER TABLE public.chat_fixed_rule_number OWNER TO sara_migration_admin;
ALTER TABLE public.chat_fixed_rule_number ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_fixed_rule_number FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.chat_fixed_rule_number FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT, INSERT ON public.chat_fixed_rule_number TO sara_app;

-- The allocator also sees its own retired numbers so a later rule cannot claim one.
-- Values and source evidence are still read through the authorized Atomic Unit reader.
CREATE POLICY chat_fixed_rule_number_owner ON public.chat_fixed_rule_number TO sara_app
  USING (tenant_id = public.app_current_tenant_id() AND public.app_can_access_tenant(tenant_id)
    AND user_id = public.app_current_user_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id() AND public.app_can_access_tenant(tenant_id)
    AND user_id = public.app_current_user_id() AND public.atomic_unit_visible_v1(tenant_id, workspace_key, unit_id));
