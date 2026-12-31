-- Allow tenant-owned Pipedrive OAuth client configuration and generic
-- connector-bound connect intents without widening the native provider enum.

ALTER TABLE public.integration_oauth_client_config
  DROP CONSTRAINT integration_oauth_client_config_provider_check,
  ADD CONSTRAINT integration_oauth_client_config_provider_check
    CHECK (provider = ANY (ARRAY['google'::text, 'microsoft'::text, 'pipedrive'::text]));

-- Pipedrive OAuth application credentials are tenant-configured. Platform
-- credentials remain unavailable until a separate platform owner is approved.
ALTER TABLE public.integration_oauth_client_config
  ADD CONSTRAINT integration_oauth_client_config_pipedrive_tenant_check
    CHECK (provider <> 'pipedrive' OR scope = 'tenant');

ALTER TABLE public.integration_connect_intent
  ALTER COLUMN provider DROP NOT NULL,
  ADD COLUMN connector_key text,
  ADD CONSTRAINT integration_connect_intent_identity_shape_check
    CHECK (
      (provider IS NOT NULL AND connector_key IS NULL)
      OR
      (provider IS NULL
        AND connector_key IS NOT NULL
        AND connector_key ~ '^[a-z][a-z0-9_.-]{0,127}$')
    );

CREATE INDEX idx_integration_connect_intent_connector_lookup
  ON public.integration_connect_intent
    (tenant_id, user_id, connector_key, status, expires_at DESC)
  WHERE provider IS NULL;
