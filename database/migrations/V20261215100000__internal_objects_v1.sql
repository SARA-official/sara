-- object_ref.object_type is open text. Services use 'service' with the service row id.
ALTER TABLE public.initiative ADD COLUMN is_active boolean NOT NULL DEFAULT true;

CREATE TABLE public.service (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  name text NOT NULL,
  vendor_company_id uuid,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, vendor_company_id) REFERENCES public.company(tenant_id, id)
);

CREATE TABLE public.object_identity_candidate (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  source_object_ref_id uuid NOT NULL,
  target_object_ref_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'rejected', 'confirmed')),
  reason text NOT NULL,
  source text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (source_object_ref_id <> target_object_ref_id),
  FOREIGN KEY (tenant_id, source_object_ref_id) REFERENCES public.object_ref(tenant_id, id),
  FOREIGN KEY (tenant_id, target_object_ref_id) REFERENCES public.object_ref(tenant_id, id),
  UNIQUE (tenant_id, source_object_ref_id, target_object_ref_id)
);

CREATE TABLE public.object_ref_alias (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  object_ref_id uuid NOT NULL,
  normalized_form text NOT NULL,
  confirmed_by text NOT NULL,
  source text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, object_ref_id) REFERENCES public.object_ref(tenant_id, id),
  UNIQUE (tenant_id, normalized_form, object_ref_id)
);

DO $$
DECLARE
  relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY['service', 'object_identity_candidate', 'object_ref_alias'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('CREATE POLICY sara_app_tenant_isolation ON public.%I TO sara_app
      USING ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))
      WITH CHECK ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))',
      relation_name);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO sara_app', relation_name);
    EXECUTE format('GRANT ALL ON public.%I TO service_role', relation_name);
  END LOOP;
END $$;
