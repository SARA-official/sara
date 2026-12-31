CREATE OR REPLACE FUNCTION public.heartbeat_release_integration_lease(
  p_tenant_id uuid,
  p_account_id uuid,
  p_worker_id text,
  p_success boolean,
  p_next_sync_at timestamp with time zone DEFAULT NULL::timestamp with time zone,
  p_next_retry_at timestamp with time zone DEFAULT NULL::timestamp with time zone,
  p_error jsonb DEFAULT NULL::jsonb
) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
BEGIN
  UPDATE integration_account
  SET
    processing_lease_until = NULL,
    processing_lease_owner = NULL,
    processing_attempts = CASE
      WHEN p_success IS TRUE THEN 0
      WHEN p_success IS FALSE THEN processing_attempts + 1
      ELSE processing_attempts
    END,
    next_sync_at = COALESCE(p_next_sync_at, next_sync_at),
    next_retry_at = CASE
      WHEN p_success IS NULL OR p_success IS TRUE THEN NULL
      ELSE COALESCE(p_next_retry_at, next_retry_at)
    END,
    last_heartbeat_error = CASE
      WHEN p_success IS TRUE THEN NULL
      WHEN p_success IS FALSE THEN COALESCE(p_error, last_heartbeat_error)
      ELSE last_heartbeat_error
    END,
    heartbeat_sync_enabled = CASE
      WHEN p_success IS FALSE AND p_error->>'code' = 'MAX_ATTEMPTS_EXCEEDED' THEN false
      ELSE heartbeat_sync_enabled
    END
  WHERE id = p_account_id
    AND tenant_id = p_tenant_id
    AND processing_lease_owner = p_worker_id;

  RETURN FOUND;
END;
$$;

ALTER FUNCTION public.heartbeat_release_integration_lease(
  uuid,
  uuid,
  text,
  boolean,
  timestamp with time zone,
  timestamp with time zone,
  jsonb
) OWNER TO sara_migration_admin;
