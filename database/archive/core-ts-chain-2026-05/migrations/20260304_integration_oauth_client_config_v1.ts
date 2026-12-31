/**
 * Migration: tenant/platform OAuth client config for integrations
 *
 * Adds encrypted OAuth app credentials storage for Google/Microsoft.
 * Hard-cutover foundation: no runtime requirement for provider creds in env.
 */

export const up = `
CREATE TABLE IF NOT EXISTS integration_oauth_client_config (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope TEXT NOT NULL CHECK (scope IN ('platform', 'tenant')),
  tenant_id UUID NULL REFERENCES tenant(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('google', 'microsoft')),
  client_id TEXT NOT NULL,
  client_secret_ciphertext TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  oauth_tenant_id TEXT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_by UUID NULL,
  updated_by UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((scope = 'platform' AND tenant_id IS NULL) OR (scope = 'tenant' AND tenant_id IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_integration_oauth_client_config_scope_tenant_provider
  ON integration_oauth_client_config (
    scope,
    COALESCE(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid),
    provider
  );

CREATE INDEX IF NOT EXISTS idx_integration_oauth_client_config_provider_scope
  ON integration_oauth_client_config (provider, scope, tenant_id, is_active);

ALTER TABLE integration_account
  ADD COLUMN IF NOT EXISTS oauth_client_config_id UUID NULL REFERENCES integration_oauth_client_config(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_integration_account_oauth_client_config
  ON integration_account (oauth_client_config_id);
`

export const down = `
DROP INDEX IF EXISTS idx_integration_account_oauth_client_config;
ALTER TABLE integration_account
  DROP COLUMN IF EXISTS oauth_client_config_id;

DROP INDEX IF EXISTS idx_integration_oauth_client_config_provider_scope;
DROP INDEX IF EXISTS uq_integration_oauth_client_config_scope_tenant_provider;
DROP TABLE IF EXISTS integration_oauth_client_config;
`
