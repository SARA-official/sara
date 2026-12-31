/**
 * Phase 11 foundation tables for AI-Employees hat-aware runtime.
 */

export const up = `
ALTER TABLE agent
  ADD COLUMN IF NOT EXISTS department TEXT,
  ADD COLUMN IF NOT EXISTS role_name TEXT,
  ADD COLUMN IF NOT EXISTS reports_to_role_name TEXT,
  ADD COLUMN IF NOT EXISTS presence TEXT;

CREATE TABLE IF NOT EXISTS agent_user_override (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  agent_id UUID NOT NULL REFERENCES agent(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT true,
  display_name_override TEXT,
  avatar_override TEXT,
  overlay_prompt_fragment TEXT,
  model_config_override_id UUID,
  policy_override_id UUID REFERENCES ai_policy(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_agent_user_override_tenant
  ON agent_user_override (tenant_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_user_override_agent
  ON agent_user_override (agent_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS hat_agent_overlay (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  agent_id UUID NOT NULL REFERENCES agent(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT true,
  overlay_prompt_fragment TEXT,
  routing_overrides_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, hat_id, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_hat_agent_overlay_tenant_hat
  ON hat_agent_overlay (tenant_id, hat_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_hat_agent_overlay_agent
  ON hat_agent_overlay (agent_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS hat_injection_cache (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  hat_id UUID REFERENCES hats(id) ON DELETE CASCADE,
  injection_hash TEXT NOT NULL,
  injection_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, hat_id, injection_hash)
);

CREATE INDEX IF NOT EXISTS idx_hat_injection_cache_lookup
  ON hat_injection_cache (tenant_id, hat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hat_injection_cache_hash
  ON hat_injection_cache (injection_hash);
`

export const down = `
DROP INDEX IF EXISTS idx_hat_injection_cache_hash;
DROP INDEX IF EXISTS idx_hat_injection_cache_lookup;
DROP TABLE IF EXISTS hat_injection_cache;

DROP INDEX IF EXISTS idx_hat_agent_overlay_agent;
DROP INDEX IF EXISTS idx_hat_agent_overlay_tenant_hat;
DROP TABLE IF EXISTS hat_agent_overlay;

DROP INDEX IF EXISTS idx_agent_user_override_agent;
DROP INDEX IF EXISTS idx_agent_user_override_tenant;
DROP TABLE IF EXISTS agent_user_override;

ALTER TABLE agent
  DROP COLUMN IF EXISTS presence,
  DROP COLUMN IF EXISTS reports_to_role_name,
  DROP COLUMN IF EXISTS role_name,
  DROP COLUMN IF EXISTS department;
`
