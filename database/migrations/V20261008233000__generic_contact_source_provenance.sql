-- Bind canonical contacts to a generic connector record without widening provider_enum or
-- creating a parallel contact/source store. Existing native external_contact links remain valid.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.uconnector_record
  ADD CONSTRAINT uconnector_record_tenant_id_id_key UNIQUE (tenant_id, id);

ALTER TABLE public.contact_source_link
  ALTER COLUMN external_contact_id DROP NOT NULL,
  ADD COLUMN uconnector_record_id uuid;

ALTER TABLE public.contact_source_link
  ADD CONSTRAINT contact_source_link_exactly_one_source_check
  CHECK ((external_contact_id IS NOT NULL) <> (uconnector_record_id IS NOT NULL));

ALTER TABLE public.contact_source_link
  ADD CONSTRAINT contact_source_link_uconnector_record_tenant_fkey
  FOREIGN KEY (tenant_id, uconnector_record_id)
  REFERENCES public.uconnector_record (tenant_id, id);

-- A generic synced row has one canonical Contact projection. This makes retries converge on
-- that source mapping while leaving the historical native external-contact uniqueness intact.
CREATE UNIQUE INDEX contact_source_link_uconnector_record_unique
  ON public.contact_source_link (tenant_id, uconnector_record_id)
  WHERE uconnector_record_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.contacts_channel_scope_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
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
    IF NEW.external_contact_id IS NOT NULL AND NOT EXISTS (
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
    ELSIF NEW.uconnector_record_id IS NOT NULL AND NOT EXISTS (
      SELECT 1
      FROM public.uconnector_record r
      JOIN public.uconnector_connection legacy
        ON legacy.tenant_id = r.tenant_id AND legacy.id = r.connection_id
        AND legacy.status = 'connected'
      JOIN public.uconnector_resource_activation activation
        ON activation.tenant_id = r.tenant_id
        AND activation.connection_id = r.connection_id
        AND activation.id = r.activation_id
        AND activation.resource_key = r.resource_key
        AND activation.status = 'active'
      JOIN public.integration_account account
        ON account.tenant_id = legacy.tenant_id AND account.id = legacy.canonical_account_id
      WHERE r.id = NEW.uconnector_record_id AND r.tenant_id = NEW.tenant_id
        AND r.external_id = NEW.source_object_id AND r.deleted_remote_at IS NULL
        AND account.id = NEW.source_account_id AND account.provider IS NULL
        AND account.scope_type = 'tenant' AND account.user_id IS NULL
        AND account.status = 'active' AND account.deleted_at IS NULL
        AND COALESCE(account.connector_key, 'uconnector') = NEW.source_provider
        AND ((account.connector_key = 'legacy.uconnector'
          AND account.connector_definition_revision_id IS NULL)
          OR (account.connector_key IS NOT NULL
            AND account.connector_key <> 'legacy.uconnector'
            AND account.connector_definition_revision_id IS NOT NULL))
    ) THEN
      RAISE EXCEPTION 'generic connector contact scope/source mismatch' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.contacts_channel_scope_guard() OWNER TO sara_migration_admin;

COMMENT ON COLUMN public.contact_source_link.uconnector_record_id IS
  'Exact generic connector source row for a canonical Contact provenance link; mutually exclusive with external_contact_id.';
