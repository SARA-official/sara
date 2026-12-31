-- Additive W02 channel ownership. public.contact and the Schema V1 baseline stay untouched.
-- The existing contact_point remains the tenant-wide normalized value registry;
-- a shared mailbox is represented by separate person links, never by a merge.
-- Do not alter postgres-owned contact_point or external_contact. Their existing
-- primary keys are the FK targets; link triggers verify tenant and type.

CREATE TABLE public.contact_channel_link (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  person_id uuid NOT NULL,
  contact_point_id uuid NOT NULL,
  type text NOT NULL CHECK (type IN ('email', 'phone', 'url')),
  value_raw text NOT NULL CHECK (length(btrim(value_raw)) > 0),
  label text,
  is_primary boolean NOT NULL DEFAULT false,
  verified boolean,
  ambiguous boolean NOT NULL DEFAULT false,
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_to timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT contact_channel_link_valid_period CHECK (valid_to IS NULL OR valid_to > valid_from),
  FOREIGN KEY (person_id) REFERENCES public.person (id),
  FOREIGN KEY (contact_point_id) REFERENCES public.contact_point (id)
);
CREATE UNIQUE INDEX contact_channel_link_active_point_key
  ON public.contact_channel_link (tenant_id, person_id, contact_point_id) WHERE valid_to IS NULL;
CREATE UNIQUE INDEX contact_channel_link_active_primary_key
  ON public.contact_channel_link (tenant_id, person_id, type)
  WHERE valid_to IS NULL AND is_primary;
CREATE UNIQUE INDEX contact_channel_link_tenant_id_id_key
  ON public.contact_channel_link (tenant_id, id);
CREATE INDEX contact_channel_link_person_history_idx
  ON public.contact_channel_link (tenant_id, person_id, type, valid_from DESC);

CREATE TABLE public.contact_source_link (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  person_id uuid NOT NULL,
  external_contact_id uuid NOT NULL,
  source_account_id uuid NOT NULL,
  source_object_id text NOT NULL,
  source_provider text NOT NULL,
  name_quality text NOT NULL DEFAULT 'unknown',
  linked_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (person_id) REFERENCES public.person (id),
  FOREIGN KEY (external_contact_id) REFERENCES public.external_contact (id),
  UNIQUE (tenant_id, person_id, external_contact_id),
  UNIQUE (tenant_id, id)
);
CREATE INDEX contact_source_link_person_idx ON public.contact_source_link (tenant_id, person_id);

CREATE FUNCTION public.contacts_channel_scope_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.person p
    WHERE p.id = NEW.person_id AND p.tenant_id = NEW.tenant_id
  ) THEN
    RAISE EXCEPTION 'contact person scope mismatch' USING ERRCODE = '23514';
  END IF;
  IF TG_TABLE_NAME = 'contact_channel_link' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.contact_point p
      WHERE p.id = NEW.contact_point_id AND p.tenant_id = NEW.tenant_id AND p.type = NEW.type
    ) THEN
      RAISE EXCEPTION 'contact point scope/type mismatch' USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'contact_source_link' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.external_contact e
      JOIN public.integration_account a ON a.id = e.source_account_id
      WHERE e.id = NEW.external_contact_id AND e.tenant_id = NEW.tenant_id
        AND e.source_account_id = NEW.source_account_id
        AND e.source_object_id = NEW.source_object_id
        AND e.source_provider::text = NEW.source_provider
        AND a.tenant_id = NEW.tenant_id AND a.user_id = e.user_id
        AND a.provider = e.source_provider
    ) THEN
      RAISE EXCEPTION 'external contact scope/source mismatch' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER contact_channel_link_scope_guard BEFORE INSERT OR UPDATE
  ON public.contact_channel_link FOR EACH ROW EXECUTE FUNCTION public.contacts_channel_scope_guard();
CREATE TRIGGER contact_source_link_scope_guard BEFORE INSERT OR UPDATE
  ON public.contact_source_link FOR EACH ROW EXECUTE FUNCTION public.contacts_channel_scope_guard();

CREATE TABLE public.contact_postal_address (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  person_id uuid NOT NULL,
  value_raw text NOT NULL CHECK (length(btrim(value_raw)) > 0),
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
  CONSTRAINT contact_postal_address_valid_period CHECK (valid_to IS NULL OR valid_to > valid_from),
  FOREIGN KEY (person_id) REFERENCES public.person (id),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX contact_postal_address_active_value_key
  ON public.contact_postal_address (tenant_id, person_id, value_raw) WHERE valid_to IS NULL;
CREATE UNIQUE INDEX contact_postal_address_active_primary_key
  ON public.contact_postal_address (tenant_id, person_id) WHERE valid_to IS NULL AND is_primary;
CREATE INDEX contact_postal_address_person_history_idx
  ON public.contact_postal_address (tenant_id, person_id, valid_from DESC);
CREATE TRIGGER contact_postal_address_scope_guard BEFORE INSERT OR UPDATE
  ON public.contact_postal_address FOR EACH ROW EXECUTE FUNCTION public.contacts_channel_scope_guard();

-- Observations retain value presence and raw representation independently of
-- the selected current channel. No legacy import timestamp is backdated.
CREATE TABLE public.contact_field_observation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  person_id uuid NOT NULL,
  channel_link_id uuid,
  postal_address_id uuid,
  source_link_id uuid,
  field_path text NOT NULL CHECK (length(btrim(field_path)) > 0),
  source_type text NOT NULL CHECK (source_type IN ('manual', 'legacy_import', 'provider')),
  source_ref text NOT NULL CHECK (length(btrim(source_ref)) > 0),
  source_version text NOT NULL CHECK (length(btrim(source_version)) > 0),
  presence text NOT NULL CHECK (presence IN ('value', 'empty', 'missing')),
  value_raw jsonb,
  value_norm text,
  confidence numeric(5,4),
  authority text NOT NULL DEFAULT 'unknown' CHECK (authority IN ('unknown', 'imported', 'user_confirmed')),
  confirmation text NOT NULL DEFAULT 'unknown' CHECK (confirmation IN ('unknown', 'confirmed', 'rejected')),
  extraction_locator text,
  captured_at timestamptz NOT NULL DEFAULT now(),
  valid_at timestamptz,
  FOREIGN KEY (person_id) REFERENCES public.person (id),
  FOREIGN KEY (tenant_id, channel_link_id) REFERENCES public.contact_channel_link (tenant_id, id),
  FOREIGN KEY (tenant_id, postal_address_id) REFERENCES public.contact_postal_address (tenant_id, id),
  FOREIGN KEY (tenant_id, source_link_id) REFERENCES public.contact_source_link (tenant_id, id),
  CONSTRAINT contact_field_observation_confidence CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  CONSTRAINT contact_field_observation_presence CHECK
    ((presence = 'value' AND value_raw IS NOT NULL) OR
     (presence = 'empty') OR
     (presence = 'missing' AND value_raw IS NULL)),
  UNIQUE (tenant_id, person_id, field_path, source_type, source_ref, source_version)
);
CREATE INDEX contact_field_observation_person_idx
  ON public.contact_field_observation (tenant_id, person_id, captured_at DESC);

CREATE FUNCTION public.contacts_observation_scope_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.person p
    WHERE p.id = NEW.person_id AND p.tenant_id = NEW.tenant_id
  ) THEN RAISE EXCEPTION 'observation person scope mismatch' USING ERRCODE = '23514'; END IF;
  IF NEW.channel_link_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.contact_channel_link l
    WHERE l.id = NEW.channel_link_id AND l.tenant_id = NEW.tenant_id AND l.person_id = NEW.person_id
  ) THEN RAISE EXCEPTION 'channel observation scope mismatch' USING ERRCODE = '23514'; END IF;
  IF NEW.postal_address_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.contact_postal_address a
    WHERE a.id = NEW.postal_address_id AND a.tenant_id = NEW.tenant_id AND a.person_id = NEW.person_id
  ) THEN RAISE EXCEPTION 'postal observation scope mismatch' USING ERRCODE = '23514'; END IF;
  IF NEW.source_link_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.contact_source_link s
    WHERE s.id = NEW.source_link_id AND s.tenant_id = NEW.tenant_id AND s.person_id = NEW.person_id
  ) THEN RAISE EXCEPTION 'source observation scope mismatch' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER contact_field_observation_scope_guard BEFORE INSERT OR UPDATE
  ON public.contact_field_observation FOR EACH ROW EXECUTE FUNCTION public.contacts_observation_scope_guard();

CREATE TABLE public.contact_channel_backfill_checkpoint (
  tenant_id uuid NOT NULL REFERENCES public.tenant (id),
  source_ref text NOT NULL,
  source_version text NOT NULL,
  cursor_person_id uuid,
  completed_at timestamptz,
  scanned_count bigint NOT NULL DEFAULT 0,
  review_count bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, source_ref, source_version)
);

ALTER TABLE public.contact_channel_link OWNER TO sara_migration_admin;
ALTER TABLE public.contact_source_link OWNER TO sara_migration_admin;
ALTER TABLE public.contact_postal_address OWNER TO sara_migration_admin;
ALTER TABLE public.contact_field_observation OWNER TO sara_migration_admin;
ALTER TABLE public.contact_channel_backfill_checkpoint OWNER TO sara_migration_admin;

ALTER TABLE public.contact_channel_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_channel_link FORCE ROW LEVEL SECURITY;
ALTER TABLE public.contact_source_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_source_link FORCE ROW LEVEL SECURITY;
ALTER TABLE public.contact_postal_address ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_postal_address FORCE ROW LEVEL SECURITY;
ALTER TABLE public.contact_field_observation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_field_observation FORCE ROW LEVEL SECURITY;
ALTER TABLE public.contact_channel_backfill_checkpoint ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_channel_backfill_checkpoint FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.contact_channel_link, public.contact_source_link,
  public.contact_postal_address, public.contact_field_observation,
  public.contact_channel_backfill_checkpoint FROM PUBLIC, anon, authenticated;
CREATE POLICY sara_app_tenant_isolation ON public.contact_channel_link
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
CREATE POLICY sara_app_tenant_isolation ON public.contact_source_link
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
CREATE POLICY sara_app_tenant_isolation ON public.contact_postal_address
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
CREATE POLICY sara_app_tenant_isolation ON public.contact_field_observation
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
CREATE POLICY sara_app_tenant_isolation ON public.contact_channel_backfill_checkpoint
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
GRANT SELECT, INSERT, UPDATE ON public.contact_channel_link, public.contact_source_link,
  public.contact_postal_address, public.contact_field_observation,
  public.contact_channel_backfill_checkpoint TO sara_app, service_role;
