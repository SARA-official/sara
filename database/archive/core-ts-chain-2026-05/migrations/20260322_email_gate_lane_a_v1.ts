/**
 * Migration: Email Gate Parallel Build - Lane A foundation (v1)
 *
 * Creates new parallel email-gate tables and adds Lane A operational columns
 * to email_message for Heartbeat/BullMQ dispatch. This is additive only and
 * does not rewrite legacy triage or knowledge semantics.
 */

export const up = `
CREATE TABLE IF NOT EXISTS email_qualification (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  email_id UUID NOT NULL REFERENCES email_message(id) ON DELETE CASCADE,
  lane_version TEXT NOT NULL DEFAULT 'lane_a.v1',
  config_version TEXT NOT NULL,
  config_hash TEXT NOT NULL,
  source_provider TEXT,
  source_account_id UUID,
  language TEXT,
  extraction_status TEXT NOT NULL DEFAULT 'complete' CHECK (extraction_status IN ('complete', 'partial', 'headers_only', 'unavailable', 'error')),
  dedup_fingerprint TEXT,
  dedup_status TEXT NOT NULL DEFAULT 'unique' CHECK (dedup_status IN ('unique', 'duplicate', 'near_duplicate', 'unknown')),
  trust_score INTEGER NOT NULL DEFAULT 0,
  trust_status TEXT NOT NULL DEFAULT 'unknown' CHECK (trust_status IN ('trusted', 'caution', 'untrusted', 'unknown')),
  relevance_hint_score INTEGER NOT NULL DEFAULT 0,
  salvage_candidate_flag BOOLEAN NOT NULL DEFAULT FALSE,
  gate_decision TEXT NOT NULL CHECK (gate_decision IN ('drop', 'quarantine', 'keep_low', 'keep_normal', 'keep_high', 'review_fallback')),
  priority_hint TEXT NOT NULL DEFAULT 'normal' CHECK (priority_hint IN ('low', 'normal', 'high')),
  rspamd_score DOUBLE PRECISION,
  rspamd_action TEXT,
  auth_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  reason_codes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  trust_components_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  relevance_components_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  mailbox_context_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  body_new_only TEXT,
  body_excerpt TEXT,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  error_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_email_qualification_tenant_email_lane_config
  ON email_qualification (tenant_id, email_id, lane_version, config_hash);

CREATE INDEX IF NOT EXISTS idx_email_qualification_tenant_processed
  ON email_qualification (tenant_id, processed_at DESC);

CREATE INDEX IF NOT EXISTS idx_email_qualification_tenant_decision
  ON email_qualification (tenant_id, gate_decision, processed_at DESC);

CREATE INDEX IF NOT EXISTS idx_email_qualification_tenant_email
  ON email_qualification (tenant_id, email_id, processed_at DESC);

CREATE TABLE IF NOT EXISTS email_semantic (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  email_id UUID NOT NULL REFERENCES email_message(id) ON DELETE CASCADE,
  lane_version TEXT NOT NULL DEFAULT 'lane_b.v1',
  semantic_status TEXT NOT NULL DEFAULT 'pending' CHECK (semantic_status IN ('pending', 'processing', 'completed', 'failed', 'skipped')),
  semantic_relevance_score DOUBLE PRECISION,
  best_hat_id UUID REFERENCES hats(id) ON DELETE SET NULL,
  best_hat_score DOUBLE PRECISION,
  cluster_status TEXT NOT NULL DEFAULT 'pending' CHECK (cluster_status IN ('pending', 'clustered', 'unclustered', 'failed', 'skipped')),
  embedding_provider TEXT,
  embedding_model TEXT,
  embedding_dimensions INTEGER,
  embedding_tier TEXT,
  config_version TEXT,
  config_hash TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_json JSONB,
  processed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_email_semantic_tenant_email_lane
  ON email_semantic (tenant_id, email_id, lane_version);

CREATE TABLE IF NOT EXISTS topic_model_version (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  version_key TEXT NOT NULL,
  provider TEXT,
  model_name TEXT,
  config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_topic_model_version_tenant_key
  ON topic_model_version (tenant_id, version_key);

CREATE TABLE IF NOT EXISTS topic_cluster (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  topic_model_version_id UUID REFERENCES topic_model_version(id) ON DELETE CASCADE,
  cluster_key TEXT NOT NULL,
  label TEXT,
  cluster_status TEXT NOT NULL DEFAULT 'draft' CHECK (cluster_status IN ('draft', 'active', 'archived')),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_topic_cluster_tenant_key
  ON topic_cluster (tenant_id, cluster_key);

CREATE TABLE IF NOT EXISTS hat_definition_version (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  version_key TEXT NOT NULL,
  definition_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_hat_definition_version_tenant_hat_key
  ON hat_definition_version (tenant_id, hat_id, version_key);

CREATE TABLE IF NOT EXISTS hat_prototype_embedding (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  hat_definition_version_id UUID REFERENCES hat_definition_version(id) ON DELETE SET NULL,
  provider TEXT,
  model TEXT,
  dimensions INTEGER,
  embedding_tier TEXT,
  embedding vector,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_hat_prototype_embedding_tenant_hat
  ON hat_prototype_embedding (tenant_id, hat_id, created_at DESC);

ALTER TABLE email_message
  ADD COLUMN IF NOT EXISTS gate_state TEXT NOT NULL DEFAULT 'pending' CHECK (gate_state IN ('pending', 'processing', 'done', 'error', 'skipped')),
  ADD COLUMN IF NOT EXISTS gate_lease_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS gate_lease_owner TEXT,
  ADD COLUMN IF NOT EXISTS gate_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS gate_next_retry_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS gate_error JSONB,
  ADD COLUMN IF NOT EXISTS gate_processed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS gate_config_hash TEXT,
  ADD COLUMN IF NOT EXISTS gate_config_version TEXT;

CREATE INDEX IF NOT EXISTS idx_email_message_gate_discovery
  ON email_message (tenant_id, direction, spam_state, gate_state, gate_next_retry_at, gate_lease_until, received_at DESC)
  WHERE deleted_at IS NULL
    AND sync_state = 'active'
    AND direction = 'inbound';

CREATE OR REPLACE FUNCTION heartbeat_claim_gate_lease(
  p_tenant_id UUID,
  p_message_id UUID,
  p_worker_id TEXT,
  p_config_hash TEXT,
  p_config_version TEXT,
  p_lease_duration_seconds INTEGER DEFAULT 180
) RETURNS JSONB AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_lease_until TIMESTAMPTZ := v_now + (p_lease_duration_seconds || ' seconds')::INTERVAL;
BEGIN
  UPDATE email_message
  SET
    gate_state = 'processing',
    gate_lease_until = v_lease_until,
    gate_lease_owner = p_worker_id,
    gate_config_hash = p_config_hash,
    gate_config_version = p_config_version
  WHERE id = p_message_id
    AND tenant_id = p_tenant_id
    AND direction = 'inbound'
    AND spam_state = 'done'
    AND (
      gate_state = 'pending'
      OR (gate_state = 'error' AND gate_next_retry_at <= v_now)
      OR gate_config_hash IS DISTINCT FROM p_config_hash
    )
    AND (gate_lease_until IS NULL OR gate_lease_until < v_now);

  IF FOUND THEN
    RETURN jsonb_build_object('claimed', TRUE, 'lease_until', v_lease_until);
  END IF;

  RETURN jsonb_build_object('claimed', FALSE, 'reason', 'not_eligible_or_already_claimed');
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION heartbeat_release_gate_lease(
  p_tenant_id UUID,
  p_message_id UUID,
  p_worker_id TEXT,
  p_success BOOLEAN,
  p_next_retry_at TIMESTAMPTZ DEFAULT NULL,
  p_error JSONB DEFAULT NULL,
  p_gate_processed_at TIMESTAMPTZ DEFAULT NULL
) RETURNS BOOLEAN AS $$
BEGIN
  UPDATE email_message
  SET
    gate_state = CASE WHEN p_success THEN 'done' ELSE 'error' END,
    gate_lease_until = NULL,
    gate_lease_owner = NULL,
    gate_attempts = gate_attempts + 1,
    gate_next_retry_at = p_next_retry_at,
    gate_error = p_error,
    gate_processed_at = CASE WHEN p_success THEN COALESCE(p_gate_processed_at, NOW()) ELSE gate_processed_at END
  WHERE id = p_message_id
    AND tenant_id = p_tenant_id
    AND gate_lease_owner = p_worker_id;

  RETURN FOUND;
END;
$$ LANGUAGE plpgsql;
`

export const down = `
DROP FUNCTION IF EXISTS heartbeat_release_gate_lease;
DROP FUNCTION IF EXISTS heartbeat_claim_gate_lease;

DROP INDEX IF EXISTS idx_email_message_gate_discovery;

ALTER TABLE email_message
  DROP COLUMN IF EXISTS gate_config_version,
  DROP COLUMN IF EXISTS gate_config_hash,
  DROP COLUMN IF EXISTS gate_processed_at,
  DROP COLUMN IF EXISTS gate_error,
  DROP COLUMN IF EXISTS gate_next_retry_at,
  DROP COLUMN IF EXISTS gate_attempts,
  DROP COLUMN IF EXISTS gate_lease_owner,
  DROP COLUMN IF EXISTS gate_lease_until,
  DROP COLUMN IF EXISTS gate_state;

DROP INDEX IF EXISTS idx_hat_prototype_embedding_tenant_hat;
DROP TABLE IF EXISTS hat_prototype_embedding;
DROP INDEX IF EXISTS uq_hat_definition_version_tenant_hat_key;
DROP TABLE IF EXISTS hat_definition_version;
DROP INDEX IF EXISTS uq_topic_cluster_tenant_key;
DROP TABLE IF EXISTS topic_cluster;
DROP INDEX IF EXISTS uq_topic_model_version_tenant_key;
DROP TABLE IF EXISTS topic_model_version;
DROP INDEX IF EXISTS uq_email_semantic_tenant_email_lane;
DROP TABLE IF EXISTS email_semantic;
DROP INDEX IF EXISTS idx_email_qualification_tenant_email;
DROP INDEX IF EXISTS idx_email_qualification_tenant_decision;
DROP INDEX IF EXISTS idx_email_qualification_tenant_processed;
DROP INDEX IF EXISTS uq_email_qualification_tenant_email_lane_config;
DROP TABLE IF EXISTS email_qualification;
`
