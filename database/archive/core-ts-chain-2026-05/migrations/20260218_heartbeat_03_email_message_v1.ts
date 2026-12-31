/**
 * Migration: Heartbeat Runtime - Email Message Columns
 *
 * Adds heartbeat lane columns to email_message table.
 * Columns are grouped by lane: spam_scan, enrich, feed.materialize
 *
 * Spec: docs/heartbeat-dev-v1/02-schema-and-leasing.md
 */

export const up = `
-- Spam scan lane columns
ALTER TABLE email_message
  ADD COLUMN IF NOT EXISTS spam_state TEXT NOT NULL DEFAULT 'pending' CHECK (spam_state IN ('pending', 'processing', 'done', 'error')),
  ADD COLUMN IF NOT EXISTS spam_lease_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS spam_lease_owner TEXT,
  ADD COLUMN IF NOT EXISTS spam_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS spam_next_retry_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS spam_error JSONB;

-- Enrich lane columns (reuse existing ai_processing_state, but add lease columns)
ALTER TABLE email_message
  ADD COLUMN IF NOT EXISTS enrich_lease_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS enrich_lease_owner TEXT,
  ADD COLUMN IF NOT EXISTS enrich_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS enrich_next_retry_at TIMESTAMPTZ;

-- Feed materialization lane columns (corrected: no feed_materialized boolean)
ALTER TABLE email_message
  ADD COLUMN IF NOT EXISTS feed_state TEXT NOT NULL DEFAULT 'pending' CHECK (feed_state IN ('pending', 'processing', 'done', 'error')),
  ADD COLUMN IF NOT EXISTS feed_materialized_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS feed_lease_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS feed_lease_owner TEXT,
  ADD COLUMN IF NOT EXISTS feed_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS feed_next_retry_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS feed_error JSONB;

-- Index for spam lane discovery
CREATE INDEX IF NOT EXISTS idx_email_message_spam_discovery
  ON email_message (tenant_id, spam_state, spam_next_retry_at, spam_lease_until)
  WHERE deleted_at IS NULL
    AND sync_state = 'active';

-- Index for enrich lane discovery (uses ai_processing_state)
CREATE INDEX IF NOT EXISTS idx_email_message_enrich_discovery
  ON email_message (tenant_id, spam_state, ai_processing_state, enrich_next_retry_at, enrich_lease_until)
  WHERE deleted_at IS NULL
    AND sync_state = 'active'
    AND spam_state = 'done';

-- Index for feed lane discovery
CREATE INDEX IF NOT EXISTS idx_email_message_feed_discovery
  ON email_message (tenant_id, ai_processing_state, feed_state, feed_next_retry_at, feed_lease_until)
  WHERE deleted_at IS NULL
    AND sync_state = 'active'
    AND ai_processing_state = 'completed';

-- Index for feed materialization tracking
CREATE INDEX IF NOT EXISTS idx_email_message_feed_materialized
  ON email_message (tenant_id, user_id, feed_materialized_at DESC NULLS LAST, feed_state)
  WHERE deleted_at IS NULL
    AND sync_state = 'active';

-- ============================================
-- Spam Lane Lease Functions
-- ============================================

CREATE OR REPLACE FUNCTION heartbeat_claim_spam_lease(
  p_tenant_id UUID,
  p_message_id UUID,
  p_worker_id TEXT,
  p_lease_duration_seconds INTEGER DEFAULT 120
) RETURNS JSONB AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_lease_until TIMESTAMPTZ := v_now + (p_lease_duration_seconds || ' seconds')::INTERVAL;
BEGIN
  UPDATE email_message
  SET
    spam_state = 'processing',
    spam_lease_until = v_lease_until,
    spam_lease_owner = p_worker_id
  WHERE id = p_message_id
    AND tenant_id = p_tenant_id
    AND spam_state = 'pending';

  IF FOUND THEN
    RETURN jsonb_build_object(
      'claimed', TRUE,
      'lease_until', v_lease_until
    );
  END IF;

  RETURN jsonb_build_object(
    'claimed', FALSE,
    'reason', 'not_pending_or_already_claimed'
  );
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION heartbeat_release_spam_lease(
  p_tenant_id UUID,
  p_message_id UUID,
  p_worker_id TEXT,
  p_success BOOLEAN,
  p_next_retry_at TIMESTAMPTZ DEFAULT NULL,
  p_error JSONB DEFAULT NULL
) RETURNS BOOLEAN AS $$
BEGIN
  UPDATE email_message
  SET
    spam_state = CASE WHEN p_success THEN 'done' ELSE 'error' END,
    spam_lease_until = NULL,
    spam_lease_owner = NULL,
    spam_attempts = spam_attempts + 1,
    spam_next_retry_at = p_next_retry_at,
    spam_error = p_error
  WHERE id = p_message_id
    AND tenant_id = p_tenant_id
    AND spam_lease_owner = p_worker_id;

  RETURN FOUND;
END;
$$ LANGUAGE plpgsql;

-- ============================================
-- Enrich Lane Lease Functions
-- ============================================

CREATE OR REPLACE FUNCTION heartbeat_claim_enrich_lease(
  p_tenant_id UUID,
  p_message_id UUID,
  p_worker_id TEXT,
  p_lease_duration_seconds INTEGER DEFAULT 300
) RETURNS JSONB AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_lease_until TIMESTAMPTZ := v_now + (p_lease_duration_seconds || ' seconds')::INTERVAL;
BEGIN
  UPDATE email_message
  SET
    ai_processing_state = 'processing',
    enrich_lease_until = v_lease_until,
    enrich_lease_owner = p_worker_id
  WHERE id = p_message_id
    AND tenant_id = p_tenant_id
    AND spam_state = 'done'
    AND ai_processing_state = 'pending';

  IF FOUND THEN
    RETURN jsonb_build_object(
      'claimed', TRUE,
      'lease_until', v_lease_until
    );
  END IF;

  RETURN jsonb_build_object(
    'claimed', FALSE,
    'reason', 'not_eligible_or_already_claimed'
  );
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION heartbeat_release_enrich_lease(
  p_tenant_id UUID,
  p_message_id UUID,
  p_worker_id TEXT,
  p_success BOOLEAN,
  p_next_retry_at TIMESTAMPTZ DEFAULT NULL
) RETURNS BOOLEAN AS $$
BEGIN
  UPDATE email_message
  SET
    ai_processing_state = CASE WHEN p_success THEN 'completed' ELSE 'failed' END,
    enrich_lease_until = NULL,
    enrich_lease_owner = NULL,
    enrich_attempts = enrich_attempts + 1,
    enrich_next_retry_at = p_next_retry_at,
    ai_last_processed_at = CASE WHEN p_success THEN NOW() ELSE ai_last_processed_at END
  WHERE id = p_message_id
    AND tenant_id = p_tenant_id
    AND enrich_lease_owner = p_worker_id;

  RETURN FOUND;
END;
$$ LANGUAGE plpgsql;

-- ============================================
-- Feed Lane Lease Functions
-- ============================================

CREATE OR REPLACE FUNCTION heartbeat_claim_feed_lease(
  p_tenant_id UUID,
  p_message_id UUID,
  p_worker_id TEXT,
  p_lease_duration_seconds INTEGER DEFAULT 60
) RETURNS JSONB AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_lease_until TIMESTAMPTZ := v_now + (p_lease_duration_seconds || ' seconds')::INTERVAL;
BEGIN
  UPDATE email_message
  SET
    feed_state = 'processing',
    feed_lease_until = v_lease_until,
    feed_lease_owner = p_worker_id
  WHERE id = p_message_id
    AND tenant_id = p_tenant_id
    AND ai_processing_state = 'completed'
    AND (feed_state = 'pending' OR (feed_state = 'error' AND feed_next_retry_at <= v_now));

  IF FOUND THEN
    RETURN jsonb_build_object(
      'claimed', TRUE,
      'lease_until', v_lease_until
    );
  END IF;

  RETURN jsonb_build_object(
    'claimed', FALSE,
    'reason', 'not_eligible_or_already_claimed'
  );
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION heartbeat_release_feed_lease(
  p_tenant_id UUID,
  p_message_id UUID,
  p_worker_id TEXT,
  p_success BOOLEAN,
  p_next_retry_at TIMESTAMPTZ DEFAULT NULL,
  p_error JSONB DEFAULT NULL
) RETURNS BOOLEAN AS $$
BEGIN
  UPDATE email_message
  SET
    feed_state = CASE WHEN p_success THEN 'done' ELSE 'error' END,
    feed_materialized_at = CASE WHEN p_success THEN NOW() ELSE feed_materialized_at END,
    feed_lease_until = NULL,
    feed_lease_owner = NULL,
    feed_attempts = feed_attempts + 1,
    feed_next_retry_at = p_next_retry_at,
    feed_error = p_error
  WHERE id = p_message_id
    AND tenant_id = p_tenant_id
    AND feed_lease_owner = p_worker_id;

  RETURN FOUND;
END;
$$ LANGUAGE plpgsql;
`

export const down = `
DROP FUNCTION IF EXISTS heartbeat_release_feed_lease;
DROP FUNCTION IF EXISTS heartbeat_claim_feed_lease;
DROP FUNCTION IF EXISTS heartbeat_release_enrich_lease;
DROP FUNCTION IF EXISTS heartbeat_claim_enrich_lease;
DROP FUNCTION IF EXISTS heartbeat_release_spam_lease;
DROP FUNCTION IF EXISTS heartbeat_claim_spam_lease;

DROP INDEX IF EXISTS idx_email_message_feed_materialized;
DROP INDEX IF EXISTS idx_email_message_feed_discovery;
DROP INDEX IF EXISTS idx_email_message_enrich_discovery;
DROP INDEX IF EXISTS idx_email_message_spam_discovery;

ALTER TABLE email_message
  DROP COLUMN IF EXISTS feed_error,
  DROP COLUMN IF EXISTS feed_next_retry_at,
  DROP COLUMN IF EXISTS feed_attempts,
  DROP COLUMN IF EXISTS feed_lease_owner,
  DROP COLUMN IF EXISTS feed_lease_until,
  DROP COLUMN IF EXISTS feed_materialized_at,
  DROP COLUMN IF EXISTS feed_state,
  DROP COLUMN IF EXISTS enrich_next_retry_at,
  DROP COLUMN IF EXISTS enrich_attempts,
  DROP COLUMN IF EXISTS enrich_lease_owner,
  DROP COLUMN IF EXISTS enrich_lease_until,
  DROP COLUMN IF EXISTS spam_error,
  DROP COLUMN IF EXISTS spam_next_retry_at,
  DROP COLUMN IF EXISTS spam_attempts,
  DROP COLUMN IF EXISTS spam_lease_owner,
  DROP COLUMN IF EXISTS spam_lease_until,
  DROP COLUMN IF EXISTS spam_state;
`
