/**
 * Migration: Feed learning phase A
 *
 * Adds explicit, auditable feed feedback events, latest override snapshots,
 * and unified learning event logging for transparent ranking evolution.
 */

export const up = `
CREATE TABLE IF NOT EXISTS feed_item_feedback (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL,
  source_id UUID NOT NULL,
  feedback_kind TEXT NOT NULL,
  rank_override DOUBLE PRECISION NULL,
  urgency_override DOUBLE PRECISION NULL,
  importance_override DOUBLE PRECISION NULL,
  trust_override DOUBLE PRECISION NULL,
  note TEXT NULL,
  context_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (rank_override IS NULL OR (rank_override >= 0 AND rank_override <= 100)),
  CHECK (urgency_override IS NULL OR (urgency_override >= 0 AND urgency_override <= 100)),
  CHECK (importance_override IS NULL OR (importance_override >= 0 AND importance_override <= 100)),
  CHECK (trust_override IS NULL OR (trust_override >= 0 AND trust_override <= 100))
);

CREATE INDEX IF NOT EXISTS idx_feed_item_feedback_tenant_hat_created
  ON feed_item_feedback (tenant_id, hat_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_feed_item_feedback_source_created
  ON feed_item_feedback (tenant_id, source_type, source_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_feed_item_feedback_user_created
  ON feed_item_feedback (tenant_id, user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS feed_item_score_override (
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL,
  source_id UUID NOT NULL,
  rank_override DOUBLE PRECISION NULL,
  urgency_override DOUBLE PRECISION NULL,
  importance_override DOUBLE PRECISION NULL,
  trust_override DOUBLE PRECISION NULL,
  updated_from_feedback_id UUID NOT NULL REFERENCES feed_item_feedback(id) ON DELETE CASCADE,
  updated_by_user_id UUID NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, user_id, hat_id, source_type, source_id),
  CHECK (rank_override IS NULL OR (rank_override >= 0 AND rank_override <= 100)),
  CHECK (urgency_override IS NULL OR (urgency_override >= 0 AND urgency_override <= 100)),
  CHECK (importance_override IS NULL OR (importance_override >= 0 AND importance_override <= 100)),
  CHECK (trust_override IS NULL OR (trust_override >= 0 AND trust_override <= 100))
);

CREATE INDEX IF NOT EXISTS idx_feed_item_score_override_tenant_hat_updated
  ON feed_item_score_override (tenant_id, hat_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS learning_event (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  hat_id UUID NULL REFERENCES hats(id) ON DELETE SET NULL,
  event_family TEXT NOT NULL,
  event_type TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id UUID NOT NULL,
  label_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  features_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  actor_user_id UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_learning_event_tenant_family_created
  ON learning_event (tenant_id, event_family, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_learning_event_target_created
  ON learning_event (tenant_id, target_type, target_id, created_at DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_learning_event_target_created;
DROP INDEX IF EXISTS idx_learning_event_tenant_family_created;
DROP TABLE IF EXISTS learning_event;

DROP INDEX IF EXISTS idx_feed_item_score_override_tenant_hat_updated;
DROP TABLE IF EXISTS feed_item_score_override;

DROP INDEX IF EXISTS idx_feed_item_feedback_user_created;
DROP INDEX IF EXISTS idx_feed_item_feedback_source_created;
DROP INDEX IF EXISTS idx_feed_item_feedback_tenant_hat_created;
DROP TABLE IF EXISTS feed_item_feedback;
`
