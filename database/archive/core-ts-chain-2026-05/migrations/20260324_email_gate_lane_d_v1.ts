/**
 * Migration: Email Gate Lane D final decision layer (v1)
 *
 * Adds persisted per-email Lane D recommendation rows. Lane D is the final
 * user-centric decision layer and remains recommendation-only in v1.
 */

export const up = `
CREATE TABLE IF NOT EXISTS email_lane_d_result (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  email_id UUID NOT NULL REFERENCES email_message(id) ON DELETE CASCADE,
  lane_version TEXT NOT NULL,
  config_version TEXT NOT NULL,
  config_hash TEXT NOT NULL,
  decision_status TEXT NOT NULL CHECK (decision_status IN ('complete', 'skipped', 'unavailable')),
  final_hat_id UUID REFERENCES hats(id) ON DELETE SET NULL,
  final_hat_score DOUBLE PRECISION,
  top_hat_candidates_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  urgency_score DOUBLE PRECISION,
  urgency_band TEXT CHECK (urgency_band IN ('low', 'normal', 'high')),
  importance_score DOUBLE PRECISION,
  importance_band TEXT CHECK (importance_band IN ('low', 'normal', 'high')),
  recommended_agent_id UUID REFERENCES agent(id) ON DELETE SET NULL,
  takeover_status TEXT NOT NULL DEFAULT 'none' CHECK (takeover_status IN ('none', 'suggested', 'deferred', 'unavailable')),
  takeover_confidence DOUBLE PRECISION,
  takeover_reasons_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  relationship_signals_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  decision_trace_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_json JSONB,
  processed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, email_id, lane_version, config_hash)
);

CREATE INDEX IF NOT EXISTS idx_email_lane_d_result_email_processed
  ON email_lane_d_result (tenant_id, email_id, processed_at DESC);

CREATE INDEX IF NOT EXISTS idx_email_lane_d_result_hat
  ON email_lane_d_result (tenant_id, final_hat_id, processed_at DESC);

CREATE INDEX IF NOT EXISTS idx_email_lane_d_result_agent
  ON email_lane_d_result (tenant_id, recommended_agent_id, processed_at DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_email_lane_d_result_agent;
DROP INDEX IF EXISTS idx_email_lane_d_result_hat;
DROP INDEX IF EXISTS idx_email_lane_d_result_email_processed;
DROP TABLE IF EXISTS email_lane_d_result;
`
