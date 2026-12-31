export const up = `
CREATE TABLE IF NOT EXISTS integration_sync_profile (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  provider provider_enum NOT NULL,
  default_account_scope TEXT NOT NULL DEFAULT 'primary' CHECK (default_account_scope IN ('primary', 'all')),
  initial_sync_products JSONB NOT NULL DEFAULT '[]'::jsonb,
  periodic_sync_products JSONB NOT NULL DEFAULT '[]'::jsonb,
  calendar_preferences JSONB NOT NULL DEFAULT '{"range_mode":"months","months_back":6}'::jsonb,
  contacts_preferences JSONB NOT NULL DEFAULT '{"limit_mode":"number","limit":500}'::jsonb,
  email_preferences JSONB NOT NULL DEFAULT '{"range_mode":"months","months_back":6,"max_results":20000}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, user_id, provider)
);

CREATE INDEX IF NOT EXISTS idx_integration_sync_profile_lookup
  ON integration_sync_profile (tenant_id, user_id, provider);

DROP TRIGGER IF EXISTS integration_sync_profile_set_updated_at ON integration_sync_profile;
CREATE TRIGGER integration_sync_profile_set_updated_at
  BEFORE UPDATE ON integration_sync_profile
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS integration_connect_intent (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  provider provider_enum NOT NULL,
  redirect_url TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'consumed', 'expired', 'cancelled')),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_integration_connect_intent_lookup
  ON integration_connect_intent (tenant_id, user_id, provider, status, expires_at DESC);

DROP TRIGGER IF EXISTS integration_connect_intent_set_updated_at ON integration_connect_intent;
CREATE TRIGGER integration_connect_intent_set_updated_at
  BEFORE UPDATE ON integration_connect_intent
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE sync_run
  ADD COLUMN IF NOT EXISTS run_trigger TEXT NOT NULL DEFAULT 'manual'
    CHECK (run_trigger IN ('initial_connect', 'manual', 'heartbeat', 'reconnect_resume')),
  ADD COLUMN IF NOT EXISTS request_profile JSONB NOT NULL DEFAULT '{}'::jsonb;
`

export const down = `
ALTER TABLE sync_run
  DROP COLUMN IF EXISTS request_profile,
  DROP COLUMN IF EXISTS run_trigger;

DROP TRIGGER IF EXISTS integration_connect_intent_set_updated_at ON integration_connect_intent;
DROP INDEX IF EXISTS idx_integration_connect_intent_lookup;
DROP TABLE IF EXISTS integration_connect_intent;

DROP TRIGGER IF EXISTS integration_sync_profile_set_updated_at ON integration_sync_profile;
DROP INDEX IF EXISTS idx_integration_sync_profile_lookup;
DROP TABLE IF EXISTS integration_sync_profile;
`
