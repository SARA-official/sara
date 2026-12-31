/**
 * Migration: Tool Router v1
 * Adds code-synced tool catalog, runtime health table, and router logs for Phase 9.
 */

export const up = `
CREATE EXTENSION IF NOT EXISTS unaccent;

CREATE TABLE IF NOT EXISTS tool_catalog (
  tool_key TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deprecated')),
  display_name TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL,
  tier_default TEXT NOT NULL CHECK (tier_default IN ('tier1', 'tier2')),
  risk_level TEXT NOT NULL CHECK (risk_level IN ('read_only', 'mutation', 'destructive')),
  intent_family TEXT NOT NULL,
  schema_json JSONB NOT NULL,
  schema_hash TEXT NOT NULL,
  keywords TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  negative_keywords TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  requires JSONB NOT NULL DEFAULT '{}'::jsonb,
  search_vector tsvector NOT NULL DEFAULT ''::tsvector,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION tool_catalog_set_search_vector()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.search_vector :=
      setweight(to_tsvector('english', unaccent(COALESCE(NEW.display_name, ''))), 'A')
    || setweight(to_tsvector('german', unaccent(COALESCE(NEW.display_name, ''))), 'A')
    || setweight(to_tsvector('english', unaccent(array_to_string(COALESCE(NEW.keywords, ARRAY[]::TEXT[]), ' '))), 'B')
    || setweight(to_tsvector('german', unaccent(array_to_string(COALESCE(NEW.keywords, ARRAY[]::TEXT[]), ' '))), 'B')
    || setweight(to_tsvector('english', unaccent(COALESCE(NEW.description, ''))), 'C')
    || setweight(to_tsvector('german', unaccent(COALESCE(NEW.description, ''))), 'C');

  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tool_catalog_search_vector_trg ON tool_catalog;
CREATE TRIGGER tool_catalog_search_vector_trg
BEFORE INSERT OR UPDATE OF display_name, description, keywords
ON tool_catalog
FOR EACH ROW
EXECUTE FUNCTION tool_catalog_set_search_vector();

UPDATE tool_catalog
SET updated_at = NOW()
WHERE TRUE;

CREATE INDEX IF NOT EXISTS idx_tool_catalog_search_vector
  ON tool_catalog USING GIN (search_vector);

CREATE INDEX IF NOT EXISTS idx_tool_catalog_status_tier
  ON tool_catalog (status, tier_default);

CREATE TABLE IF NOT EXISTS tool_health (
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  tool_key TEXT NOT NULL REFERENCES tool_catalog(tool_key) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('ok', 'degraded', 'down')),
  last_checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, tool_key)
);

CREATE INDEX IF NOT EXISTS idx_tool_health_tenant_status
  ON tool_health (tenant_id, status);

CREATE TABLE IF NOT EXISTS router_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL,
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  principal_type TEXT NULL CHECK (principal_type IN ('human', 'agent', 'system')),
  principal_id UUID NULL,
  hat_id UUID NULL REFERENCES hats(id) ON DELETE SET NULL,
  route TEXT NULL,
  user_query TEXT NOT NULL,
  user_query_raw TEXT NULL,
  signals JSONB NOT NULL DEFAULT '{}'::jsonb,
  candidates JSONB NOT NULL DEFAULT '[]'::jsonb,
  accepted JSONB NOT NULL DEFAULT '[]'::jsonb,
  injected_tools TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  tool_used TEXT NULL,
  latency_ms_total INTEGER NULL,
  latency_ms_fts INTEGER NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_router_logs_tenant_created
  ON router_logs (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_router_logs_request
  ON router_logs (request_id);
`

export const down = `
DROP INDEX IF EXISTS idx_router_logs_request;
DROP INDEX IF EXISTS idx_router_logs_tenant_created;
DROP TABLE IF EXISTS router_logs;

DROP INDEX IF EXISTS idx_tool_health_tenant_status;
DROP TABLE IF EXISTS tool_health;

DROP INDEX IF EXISTS idx_tool_catalog_status_tier;
DROP INDEX IF EXISTS idx_tool_catalog_search_vector;
DROP TRIGGER IF EXISTS tool_catalog_search_vector_trg ON tool_catalog;
DROP FUNCTION IF EXISTS tool_catalog_set_search_vector();
DROP TABLE IF EXISTS tool_catalog;
`
