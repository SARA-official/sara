SET LOCAL lock_timeout = '2s';

CREATE TABLE public.company_favourite (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  company_id uuid NOT NULL,
  is_favourite boolean NOT NULL,
  record_version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT company_favourite_pkey PRIMARY KEY (tenant_id, user_id, company_id),
  CONSTRAINT company_favourite_record_version_check CHECK (record_version > 0),
  CONSTRAINT company_favourite_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES public.tenant(id),
  CONSTRAINT company_favourite_company_tenant_fkey
    FOREIGN KEY (tenant_id, company_id)
    REFERENCES public.company(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX company_favourite_read_idx
  ON public.company_favourite (tenant_id, user_id, company_id)
  WHERE is_favourite;

ALTER TABLE public.company_favourite ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_favourite FORCE ROW LEVEL SECURITY;

CREATE POLICY sara_app_tenant_isolation ON public.company_favourite
  TO sara_app
  USING (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id())
  WITH CHECK (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_favourite TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_favourite TO service_role;
