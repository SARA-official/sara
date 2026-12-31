-- 11.8 S1: tenant-owned HubSpot OAuth applications; no grants, owners or RLS changes.
ALTER TABLE public.integration_oauth_client_config
  DROP CONSTRAINT integration_oauth_client_config_provider_check,
  ADD CONSTRAINT integration_oauth_client_config_provider_check
    CHECK (provider = ANY (ARRAY['google'::text, 'microsoft'::text, 'pipedrive'::text, 'hubspot'::text])),
  ADD CONSTRAINT integration_oauth_client_config_hubspot_tenant_check
    CHECK (provider <> 'hubspot' OR scope = 'tenant');
