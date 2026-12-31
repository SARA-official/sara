-- Structured Company postal addresses and phone channels mirror the canonical
-- Contact storage shape without changing Contact tables or behavior.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.company
  ADD COLUMN logo_asset_id uuid;

ALTER TABLE public.company
  ADD CONSTRAINT company_logo_asset_tenant_fkey
  FOREIGN KEY (tenant_id, logo_asset_id)
  REFERENCES public.assets (tenant_id, id)
  ON DELETE SET NULL (logo_asset_id);

CREATE TABLE public.company_postal_address (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  value_raw text NOT NULL,
  line_1 text,
  line_2 text,
  locality text,
  region text,
  postal_code text,
  country_code text,
  label text,
  is_primary boolean NOT NULL DEFAULT false,
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_to timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT company_postal_address_company_tenant_fkey
    FOREIGN KEY (company_id)
    REFERENCES public.company (id) ON DELETE CASCADE,
  CONSTRAINT company_postal_address_valid_period
    CHECK (valid_to IS NULL OR valid_to > valid_from),
  CONSTRAINT company_postal_address_value_raw_check
    CHECK (length(btrim(value_raw)) > 0)
);

ALTER TABLE public.company_postal_address OWNER TO sara_migration_admin;
ALTER TABLE public.company_postal_address ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_postal_address FORCE ROW LEVEL SECURITY;

CREATE UNIQUE INDEX company_postal_address_active_primary_key
  ON public.company_postal_address (tenant_id, company_id)
  WHERE valid_to IS NULL AND is_primary;
CREATE UNIQUE INDEX company_postal_address_active_value_key
  ON public.company_postal_address (tenant_id, company_id, value_raw)
  WHERE valid_to IS NULL;
CREATE INDEX company_postal_address_company_history_idx
  ON public.company_postal_address (tenant_id, company_id, valid_from DESC);

CREATE POLICY company_postal_address_sara_app_tenant
  ON public.company_postal_address FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_postal_address TO sara_app;
GRANT SELECT, INSERT, UPDATE ON public.company_postal_address TO service_role;
REVOKE ALL ON public.company_postal_address FROM PUBLIC;

CREATE TABLE public.company_channel_link (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  contact_point_id uuid NOT NULL,
  type text NOT NULL DEFAULT 'phone',
  value_raw text NOT NULL,
  label text,
  is_primary boolean NOT NULL DEFAULT false,
  verified boolean,
  ambiguous boolean NOT NULL DEFAULT false,
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_to timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT company_channel_link_type_check CHECK (type = 'phone'),
  CONSTRAINT company_channel_link_company_tenant_fkey
    FOREIGN KEY (company_id)
    REFERENCES public.company (id) ON DELETE CASCADE,
  CONSTRAINT company_channel_link_point_tenant_fkey
    FOREIGN KEY (contact_point_id)
    REFERENCES public.contact_point (id),
  CONSTRAINT company_channel_link_valid_period
    CHECK (valid_to IS NULL OR valid_to > valid_from),
  CONSTRAINT company_channel_link_value_raw_check
    CHECK (length(btrim(value_raw)) > 0)
);

ALTER TABLE public.company_channel_link OWNER TO sara_migration_admin;
ALTER TABLE public.company_channel_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_channel_link FORCE ROW LEVEL SECURITY;

CREATE UNIQUE INDEX company_channel_link_active_point_key
  ON public.company_channel_link (tenant_id, company_id, contact_point_id)
  WHERE valid_to IS NULL;
CREATE UNIQUE INDEX company_channel_link_active_primary_key
  ON public.company_channel_link (tenant_id, company_id, type)
  WHERE valid_to IS NULL AND is_primary;
CREATE INDEX company_channel_link_company_history_idx
  ON public.company_channel_link (tenant_id, company_id, valid_from DESC);

CREATE OR REPLACE FUNCTION public.company_profile_scope_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.company c
    WHERE c.id = NEW.company_id AND c.tenant_id = NEW.tenant_id
  ) THEN
    RAISE EXCEPTION 'company profile parent scope mismatch' USING ERRCODE = '23514';
  END IF;
  IF TG_TABLE_NAME = 'company_channel_link' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.contact_point p
      WHERE p.id = NEW.contact_point_id AND p.tenant_id = NEW.tenant_id AND p.type = 'phone'
    ) THEN
      RAISE EXCEPTION 'company channel point scope/type mismatch' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.company_profile_scope_guard() OWNER TO sara_migration_admin;

CREATE TRIGGER company_postal_address_scope_guard
  BEFORE INSERT OR UPDATE ON public.company_postal_address
  FOR EACH ROW EXECUTE FUNCTION public.company_profile_scope_guard();
CREATE TRIGGER company_channel_link_scope_guard
  BEFORE INSERT OR UPDATE ON public.company_channel_link
  FOR EACH ROW EXECUTE FUNCTION public.company_profile_scope_guard();

CREATE POLICY company_channel_link_sara_app_tenant
  ON public.company_channel_link FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_channel_link TO sara_app;
GRANT SELECT, INSERT, UPDATE ON public.company_channel_link TO service_role;
REVOKE ALL ON public.company_channel_link FROM PUBLIC;

COMMENT ON COLUMN public.company.logo_asset_id IS
  'Tenant-bound canonical asset used as the company avatar; null uses the company name initials.';
