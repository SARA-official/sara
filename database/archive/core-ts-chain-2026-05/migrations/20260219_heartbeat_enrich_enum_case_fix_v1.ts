/**
 * Migration: Fix enum cast in heartbeat_release_enrich_lease
 *
 * Prevents "column ai_processing_state is of type ai_processing_state_enum
 * but expression is of type text" during enrich lease release.
 */

export const up = `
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
    ai_processing_state = CASE
      WHEN p_success THEN 'completed'::ai_processing_state_enum
      ELSE 'failed'::ai_processing_state_enum
    END,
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
`

export const down = `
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
`
