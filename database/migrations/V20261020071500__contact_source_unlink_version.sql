-- Keep each source mapping's identity, uniqueness and provenance when it is unlinked.
-- Relinking still passes the canonical active-source checks; no FK or RLS policy changes.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.contact_source_link
  ADD COLUMN unlinked_at timestamptz,
  ADD COLUMN link_version integer NOT NULL DEFAULT 1,
  ADD CONSTRAINT contact_source_link_positive_link_version CHECK (link_version > 0);

CREATE OR REPLACE FUNCTION public.contacts_channel_scope_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  same_source_reassignment boolean := false;
  unlink_source_row public.contact_source_link%ROWTYPE;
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
    -- Removing an existing link may proceed after its provider was revoked. Compare the
    -- entire row's binary values after restoring ONLY the two permitted lifecycle fields;
    -- changing identity, person or any source metadata never receives this exception.
    IF TG_OP = 'UPDATE'
      AND OLD.unlinked_at IS NULL AND NEW.unlinked_at IS NOT NULL
      AND NEW.link_version = OLD.link_version + 1 THEN
      unlink_source_row := NEW;
      unlink_source_row.unlinked_at := OLD.unlinked_at;
      unlink_source_row.link_version := OLD.link_version;
      IF pg_catalog.record_send(unlink_source_row) = pg_catalog.record_send(OLD) THEN
        RETURN NEW;
      END IF;
    END IF;

    IF TG_OP = 'UPDATE' AND NEW.uconnector_record_id IS NOT NULL THEN
      same_source_reassignment :=
        NEW.person_id IS DISTINCT FROM OLD.person_id
        AND NEW.id = OLD.id
        AND NEW.tenant_id = OLD.tenant_id
        AND NEW.external_contact_id IS NULL
        AND OLD.external_contact_id IS NULL
        AND NEW.uconnector_record_id = OLD.uconnector_record_id
        AND NEW.source_account_id IS NOT DISTINCT FROM OLD.source_account_id
        AND NEW.source_object_id IS NOT DISTINCT FROM OLD.source_object_id
        AND NEW.source_provider IS NOT DISTINCT FROM OLD.source_provider
        AND NEW.name_quality IS NOT DISTINCT FROM OLD.name_quality
        AND NEW.linked_at IS NOT DISTINCT FROM OLD.linked_at
        AND NEW.unlinked_at IS NOT DISTINCT FROM OLD.unlinked_at
        AND NEW.link_version IS NOT DISTINCT FROM OLD.link_version;
    END IF;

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
    ELSIF NEW.uconnector_record_id IS NOT NULL
      AND NOT same_source_reassignment
      AND NOT EXISTS (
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
