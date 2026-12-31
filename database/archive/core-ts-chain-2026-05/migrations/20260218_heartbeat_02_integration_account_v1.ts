/**
 * Migration: Heartbeat Runtime - Integration Account Columns
 *
 * Adds heartbeat scheduling columns to integration_account table.
 *
 * Spec: docs/heartbeat-dev-v1/02-schema-and-leasing.md
 */

export const up = `
-- Add heartbeat columns to integration_account
ALTER TABLE integration_account
  ADD COLUMN IF NOT EXISTS heartbeat_sync_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS next_sync_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS processing_lease_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS processing_lease_owner TEXT,
  ADD COLUMN IF NOT EXISTS processing_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_heartbeat_error JSONB;

-- Index for discovering accounts ready for sync
CREATE INDEX IF NOT EXISTS idx_integration_account_heartbeat_discovery
  ON integration_account (tenant_id, heartbeat_sync_enabled, next_sync_at)
  WHERE heartbeat_sync_enabled = TRUE;

-- Index for finding expired or available leases
CREATE INDEX IF NOT EXISTS idx_integration_account_heartbeat_lease
  ON integration_account (tenant_id, processing_lease_until)
  WHERE processing_lease_until IS NOT NULL;

-- Index for retry discovery (accounts that failed and need retry)
CREATE INDEX IF NOT EXISTS idx_integration_account_heartbeat_retry
  ON integration_account (tenant_id, next_retry_at)
  WHERE next_retry_at IS NOT NULL;

-- Function to atomically claim a lease on an integration account
CREATE OR REPLACE FUNCTION heartbeat_claim_integration_lease(
  p_tenant_id UUID,
  p_account_id UUID,
  p_worker_id TEXT,
  p_lease_duration_seconds INTEGER DEFAULT 120
) RETURNS JSONB AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_lease_until TIMESTAMPTZ := v_now + (p_lease_duration_seconds || ' seconds')::INTERVAL;
  v_lease_owner TEXT;
BEGIN
  -- Attempt to claim the lease
  UPDATE integration_account
  SET
    processing_lease_until = v_lease_until,
    processing_lease_owner = p_worker_id
  WHERE id = p_account_id
    AND tenant_id = p_tenant_id
    AND (
      processing_lease_until IS NULL
      OR processing_lease_until < v_now
    );

  -- Check if we got the lease
  IF FOUND THEN
    SELECT processing_lease_owner INTO v_lease_owner
    FROM integration_account
    WHERE id = p_account_id;

    RETURN jsonb_build_object(
      'claimed', TRUE,
      'lease_owner', v_lease_owner,
      'lease_until', v_lease_until
    );
  END IF;

  -- Lease not available
  RETURN jsonb_build_object(
    'claimed', FALSE,
    'reason', 'lease_not_available'
  );
END;
$$ LANGUAGE plpgsql;

-- Function to release a lease on an integration account
CREATE OR REPLACE FUNCTION heartbeat_release_integration_lease(
  p_tenant_id UUID,
  p_account_id UUID,
  p_worker_id TEXT,
  p_success BOOLEAN,
  p_next_sync_at TIMESTAMPTZ DEFAULT NULL,
  p_next_retry_at TIMESTAMPTZ DEFAULT NULL,
  p_error JSONB DEFAULT NULL
) RETURNS BOOLEAN AS $$
BEGIN
  UPDATE integration_account
  SET
    processing_lease_until = NULL,
    processing_lease_owner = NULL,
    processing_attempts = CASE
      WHEN p_success THEN 0
      ELSE processing_attempts + 1
    END,
    next_sync_at = COALESCE(p_next_sync_at, next_sync_at),
    next_retry_at = COALESCE(p_next_retry_at, next_retry_at),
    last_heartbeat_error = COALESCE(p_error, last_heartbeat_error)
  WHERE id = p_account_id
    AND tenant_id = p_tenant_id
    AND processing_lease_owner = p_worker_id;

  RETURN FOUND;
END;
$$ LANGUAGE plpgsql;
`

export const down = `
DROP FUNCTION IF EXISTS heartbeat_release_integration_lease;
DROP FUNCTION IF EXISTS heartbeat_claim_integration_lease;

DROP INDEX IF EXISTS idx_integration_account_heartbeat_retry;
DROP INDEX IF EXISTS idx_integration_account_heartbeat_lease;
DROP INDEX IF EXISTS idx_integration_account_heartbeat_discovery;

ALTER TABLE integration_account
  DROP COLUMN IF EXISTS last_heartbeat_error,
  DROP COLUMN IF EXISTS next_retry_at,
  DROP COLUMN IF NOT EXISTS processing_attempts,
  DROP COLUMN IF NOT EXISTS processing_lease_owner,
  DROP COLUMN IF NOT EXISTS processing_lease_until,
  DROP COLUMN IF NOT EXISTS next_sync_at,
  DROP COLUMN IF NOT EXISTS heartbeat_sync_enabled;
`
