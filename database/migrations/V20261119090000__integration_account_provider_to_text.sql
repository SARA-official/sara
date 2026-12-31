-- 20.8 S3: keep the exact provider vocabulary while making equality leakproof under RLS.
-- Flyway runs this migration in one transaction. DM applies it in the 02:00-07:00 Vienna
-- window, with a fresh restore-proven backup and no concurrent publish or worker swap.
-- Owners, grants, ENABLE/FORCE RLS and provider NULL semantics remain unchanged.
-- Keep provider_enum: all other provider columns retain their existing enum type.
SET LOCAL lock_timeout = '5s';

DROP POLICY contact_overview_projection_select_v1 ON public.contact_overview_projection;
DROP TRIGGER contact_overview_projection_account_change ON public.integration_account;
DROP TRIGGER integration_account_oauth_credential_scope ON public.integration_account;

ALTER TABLE public.integration_account
  ALTER COLUMN provider TYPE text USING provider::text,
  ADD CONSTRAINT integration_account_provider_check
    CHECK (provider IN ('sara', 'google', 'microsoft', 'imap', 'telegram', 'caldav', 'mail_import'));

-- Restore the measured constraint triggers, including event columns and deferral modes.
CREATE CONSTRAINT TRIGGER contact_overview_projection_account_change AFTER INSERT OR DELETE OR UPDATE OF tenant_id, user_id, status, provider ON public.integration_account DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION contact_overview_projection_account_change_v1();
CREATE CONSTRAINT TRIGGER integration_account_oauth_credential_scope AFTER INSERT OR UPDATE OF oauth_client_config_id, tenant_id, provider ON public.integration_account DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION enforce_integration_account_oauth_credential_scope();

-- Restore the measured permissive SELECT policy for sara_app without changing its scope.
CREATE POLICY contact_overview_projection_select_v1
  ON public.contact_overview_projection AS PERMISSIVE FOR SELECT TO sara_app
  USING ((app_can_access_tenant(tenant_id) AND (EXISTS ( SELECT 1
   FROM contact person
  WHERE ((person.id = contact_overview_projection.contact_id) AND (person.tenant_id = contact_overview_projection.tenant_id) AND (person.deleted_at IS NULL)))) AND ((app_current_tenant_role() = 'worker'::text) OR ((app_current_tenant_role() = 'platform_worker'::text) AND app_is_platform_admin()) OR ((principal_id = app_current_user_id()) AND (NOT (EXISTS ( SELECT 1
   FROM unnest(contact_overview_projection.account_ids) stored(account_id)
  WHERE (NOT (EXISTS ( SELECT 1
           FROM integration_account account
          WHERE ((account.id = stored.account_id) AND (account.tenant_id = contact_overview_projection.tenant_id) AND (account.user_id = contact_overview_projection.principal_id) AND (account.status = 'active'::text) AND ((account.provider)::text = ANY (ARRAY['google'::text, 'microsoft'::text, 'imap'::text])))))))))))));

-- The enum side alone is cast; every source identity and tenant/user guard stays intact.
CREATE OR REPLACE FUNCTION public.contacts_channel_scope_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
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
        AND a.provider = e.source_provider::text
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
$function$;
