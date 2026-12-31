-- Add the canonical identity fields used by generic connector connections.
-- Existing native account inserts remain valid: scope_type defaults to user,
-- connector_key and definition pin remain nullable, and native provider values
-- are unchanged.
ALTER TABLE public.integration_account
  ADD COLUMN scope_type text NOT NULL DEFAULT 'user',
  ADD COLUMN connector_key text,
  ADD COLUMN connector_definition_revision_id uuid,
  ADD COLUMN config_revision integer NOT NULL DEFAULT 1;

ALTER TABLE public.integration_account
  ALTER COLUMN user_id DROP NOT NULL,
  ALTER COLUMN provider DROP NOT NULL,
  ALTER COLUMN provider_account_id DROP NOT NULL;

ALTER TABLE public.integration_account
  ADD CONSTRAINT integration_account_scope_owner_check
    CHECK (
      (scope_type = 'user' AND user_id IS NOT NULL)
      OR (scope_type = 'tenant' AND user_id IS NULL)
    ),
  ADD CONSTRAINT integration_account_connector_identity_check
    CHECK (
      (provider IS NULL AND connector_key IS NOT NULL AND btrim(connector_key) <> '')
      OR (
        provider IS NOT NULL
        AND provider_account_id IS NOT NULL
        AND (connector_key IS NULL OR connector_key = provider::text)
      )
    ),
  ADD CONSTRAINT integration_account_generic_native_flags_check
    CHECK (
      provider IS NOT NULL
      OR (
        is_primary = false
        AND heartbeat_sync_enabled = false
        AND enabled_products @> '{"mail": false, "contacts": false, "calendar": false}'::jsonb
      )
    ),
  ADD CONSTRAINT integration_account_config_revision_positive_check
    CHECK (config_revision > 0),
  ADD CONSTRAINT integration_account_tenant_id_id_key UNIQUE (tenant_id, id);

-- A generic external account may be unique within its tenant/connector when
-- the provider supplied a stable account identifier. No identity is invented
-- from display data when that identifier is absent.
CREATE UNIQUE INDEX integration_account_tenant_connector_external_id_uq
  ON public.integration_account (tenant_id, connector_key, provider_account_id)
  WHERE provider IS NULL AND provider_account_id IS NOT NULL AND scope_type = 'tenant';

CREATE UNIQUE INDEX integration_account_user_connector_external_id_uq
  ON public.integration_account (tenant_id, user_id, connector_key, provider_account_id)
  WHERE provider IS NULL AND provider_account_id IS NOT NULL AND scope_type = 'user';

-- Preserve all existing uConnector IDs and child references. The nullable,
-- composite FK is only populated by the later tenant-authorized backfill.
ALTER TABLE public.uconnector_connection
  ADD COLUMN canonical_account_id uuid;

CREATE UNIQUE INDEX uconnector_connection_tenant_canonical_account_uq
  ON public.uconnector_connection (tenant_id, canonical_account_id)
  WHERE canonical_account_id IS NOT NULL;

ALTER TABLE public.uconnector_connection
  ADD CONSTRAINT uconnector_connection_canonical_account_tenant_fk
  FOREIGN KEY (tenant_id, canonical_account_id)
  REFERENCES public.integration_account (tenant_id, id);
