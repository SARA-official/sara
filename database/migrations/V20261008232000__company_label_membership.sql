-- Company memberships use the existing tenant label catalogue. The `contact_label` table name is
-- historical; it remains the single catalogue for both contacts and companies.

SET LOCAL lock_timeout = '2s';

CREATE TABLE public.company_label_membership (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  label_id uuid NOT NULL,
  source text NOT NULL,
  actor_id uuid NOT NULL,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT company_label_membership_source_check
    CHECK (source IN ('manual', 'bulk')),
  CONSTRAINT company_label_membership_pkey
    PRIMARY KEY (tenant_id, company_id, label_id),
  CONSTRAINT company_label_membership_company_id_tenant_id_fkey
    FOREIGN KEY (tenant_id, company_id)
    REFERENCES public.company (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT company_label_membership_tenant_id_label_id_fkey
    FOREIGN KEY (tenant_id, label_id)
    REFERENCES public.contact_label (tenant_id, id)
);

ALTER TABLE public.company_label_membership OWNER TO sara_migration_admin;
ALTER TABLE public.company_label_membership ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_label_membership FORCE ROW LEVEL SECURITY;

CREATE INDEX company_label_membership_label_idx
  ON public.company_label_membership (tenant_id, label_id, company_id);

CREATE POLICY sara_app_tenant_isolation
  ON public.company_label_membership
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE public.company_label_membership TO sara_app;
GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE public.company_label_membership TO service_role;

COMMENT ON TABLE public.company_label_membership IS
  'Company assignments to the shared tenant label catalogue in contact_label (historical table name).';
