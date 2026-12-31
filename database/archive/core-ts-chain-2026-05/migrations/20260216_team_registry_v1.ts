/**
 * Migration: Team Registry v1
 * Adds versioned team config, policy assignments, model config, and routing tables.
 */

export const up = `
CREATE TABLE IF NOT EXISTS team_config (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'active', 'archived')),
  hash TEXT NOT NULL,
  created_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  activated_at TIMESTAMPTZ NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_team_config_tenant_version
  ON team_config (tenant_id, version);

CREATE UNIQUE INDEX IF NOT EXISTS idx_team_config_tenant_active
  ON team_config (tenant_id)
  WHERE status = 'active';

ALTER TABLE agent
  ADD COLUMN IF NOT EXISTS agent_key TEXT,
  ADD COLUMN IF NOT EXISTS display_name TEXT,
  ADD COLUMN IF NOT EXISTS avatar_url TEXT,
  ADD COLUMN IF NOT EXISTS prompt_fragment TEXT;

UPDATE agent
SET
  agent_key = COALESCE(agent_key, id::text),
  display_name = COALESCE(display_name, name)
WHERE agent_key IS NULL OR display_name IS NULL;

ALTER TABLE agent
  ALTER COLUMN agent_key SET NOT NULL,
  ALTER COLUMN display_name SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'agent_tenant_agent_key_unique'
  ) THEN
    ALTER TABLE agent
      ADD CONSTRAINT agent_tenant_agent_key_unique UNIQUE (tenant_id, agent_key);
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS agent_team_membership (
  team_config_id UUID NOT NULL REFERENCES team_config(id) ON DELETE CASCADE,
  agent_id UUID NOT NULL REFERENCES agent(id) ON DELETE CASCADE,
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (team_config_id, agent_id)
);

CREATE TABLE IF NOT EXISTS policy_assignment (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  principal_type TEXT NOT NULL CHECK (principal_type IN ('human', 'agent')),
  principal_id UUID NOT NULL,
  policy_id UUID NOT NULL REFERENCES ai_policy(id) ON DELETE CASCADE,
  scope_hat_id UUID NULL REFERENCES hats(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_policy_assignment_unique
  ON policy_assignment (tenant_id, principal_type, principal_id, scope_hat_id);

CREATE TABLE IF NOT EXISTS agent_model_config (
  agent_id UUID PRIMARY KEY REFERENCES agent(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  temperature NUMERIC NULL,
  max_tokens INTEGER NULL,
  json_mode BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS team_routing (
  team_config_id UUID NOT NULL REFERENCES team_config(id) ON DELETE CASCADE,
  route_key TEXT NOT NULL,
  agent_id UUID NOT NULL REFERENCES agent(id) ON DELETE CASCADE,
  constraints_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (team_config_id, route_key)
);
`

export const down = `
DROP TABLE IF EXISTS team_routing;
DROP TABLE IF EXISTS agent_model_config;

DROP INDEX IF EXISTS idx_policy_assignment_unique;
DROP TABLE IF EXISTS policy_assignment;

DROP TABLE IF EXISTS agent_team_membership;

ALTER TABLE agent
  DROP COLUMN IF EXISTS prompt_fragment,
  DROP COLUMN IF EXISTS avatar_url,
  DROP COLUMN IF EXISTS display_name,
  DROP COLUMN IF EXISTS agent_key;

DROP INDEX IF EXISTS idx_team_config_tenant_active;
DROP INDEX IF EXISTS idx_team_config_tenant_version;
DROP TABLE IF EXISTS team_config;
`
