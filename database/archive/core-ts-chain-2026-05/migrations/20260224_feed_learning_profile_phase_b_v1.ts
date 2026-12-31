/**
 * Migration: Feed learning profile lifecycle (phase B)
 *
 * Adds versioned ranking profiles that compact learning events into
 * explicit, activatable weighting policies per tenant+hat.
 */

export const up = `
CREATE TABLE IF NOT EXISTS feed_learning_profile (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  profile_type TEXT NOT NULL DEFAULT 'feed_ranking',
  version INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  source_event_count INTEGER NOT NULL DEFAULT 0,
  weights_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  calibration_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  metrics_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  trained_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  activated_at TIMESTAMPTZ NULL,
  created_by_user_id UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (version > 0),
  CHECK (status IN ('draft', 'active', 'archived'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_feed_learning_profile_version
  ON feed_learning_profile (tenant_id, hat_id, profile_type, version);

CREATE UNIQUE INDEX IF NOT EXISTS uq_feed_learning_profile_active
  ON feed_learning_profile (tenant_id, hat_id, profile_type)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_feed_learning_profile_tenant_hat_created
  ON feed_learning_profile (tenant_id, hat_id, created_at DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_feed_learning_profile_tenant_hat_created;
DROP INDEX IF EXISTS uq_feed_learning_profile_active;
DROP INDEX IF EXISTS uq_feed_learning_profile_version;
DROP TABLE IF EXISTS feed_learning_profile;
`
