/**
 * Migration: Hat Context Hub v1
 * Adds scalable hat links and metadata provenance tables.
 */

export const up = `
ALTER TABLE hats
  ADD COLUMN IF NOT EXISTS links JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS hat_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK (
    entity_type IN (
      'contact',
      'company',
      'project',
      'task',
      'note',
      'email_thread',
      'calendar_event',
      'interaction'
    )
  ),
  entity_id UUID NOT NULL,
  tag TEXT NULL,
  created_by UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_hat_links_hat
  ON hat_links (hat_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_hat_links_tenant_entity
  ON hat_links (tenant_id, entity_type, entity_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_hat_links_unique
  ON hat_links (hat_id, entity_type, entity_id, COALESCE(tag, ''));

CREATE TABLE IF NOT EXISTS hat_meta (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value_json JSONB NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('human', 'ai')),
  proposal_id UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_hat_meta_hat_key
  ON hat_meta (hat_id, key, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_hat_meta_tenant
  ON hat_meta (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS hat_enrichment_proposal (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  fields TEXT[] NOT NULL,
  proposal_json JSONB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('proposed', 'applied', 'discarded')),
  created_by UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  applied_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_hat_enrichment_proposal_hat
  ON hat_enrichment_proposal (hat_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_hat_enrichment_proposal_tenant
  ON hat_enrichment_proposal (tenant_id, created_at DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_hat_enrichment_proposal_tenant;
DROP INDEX IF EXISTS idx_hat_enrichment_proposal_hat;
DROP TABLE IF EXISTS hat_enrichment_proposal;

DROP INDEX IF EXISTS idx_hat_meta_tenant;
DROP INDEX IF EXISTS idx_hat_meta_hat_key;
DROP TABLE IF EXISTS hat_meta;

DROP INDEX IF EXISTS idx_hat_links_unique;
DROP INDEX IF EXISTS idx_hat_links_tenant_entity;
DROP INDEX IF EXISTS idx_hat_links_hat;
DROP TABLE IF EXISTS hat_links;

ALTER TABLE hats
  DROP COLUMN IF EXISTS links;
`
