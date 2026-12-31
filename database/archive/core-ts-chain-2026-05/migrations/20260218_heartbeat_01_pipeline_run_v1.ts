/**
 * Migration: Heartbeat Runtime - Pipeline Run Table
 *
 * Creates the pipeline_run table for tracking heartbeat execution attempts.
 * One row per (tenant_id, idempotency_key) with retries updating the same row.
 *
 * Spec: docs/heartbeat-dev-v1/02-schema-and-leasing.md
 */

export const up = `
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'pipeline_run_status_enum') THEN
    CREATE TYPE pipeline_run_status_enum AS ENUM (
      'running',
      'success',
      'error',
      'permanent_error',
      'skipped'
    );
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS pipeline_run (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  status pipeline_run_status_enum NOT NULL DEFAULT 'running',
  attempt INTEGER NOT NULL DEFAULT 1,
  lane TEXT NOT NULL CHECK (lane IN ('connector.fetch', 'email.spam_scan', 'email.enrich', 'feed.materialize')),
  object_type TEXT NOT NULL,
  object_id UUID NOT NULL,
  step_name TEXT NOT NULL,
  step_version TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  last_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_finished_at TIMESTAMPTZ,
  duration_ms INTEGER,
  last_error_code TEXT,
  last_error_message TEXT,
  last_error_json JSONB,
  tool_schema_hash TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  history JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, idempotency_key)
);

-- Index for lane-based queries (tick discovery, observability)
CREATE INDEX IF NOT EXISTS idx_pipeline_run_tenant_lane_started
  ON pipeline_run (tenant_id, lane, last_started_at DESC);

-- Index for object-based queries (finding runs for specific entities)
CREATE INDEX IF NOT EXISTS idx_pipeline_run_tenant_object
  ON pipeline_run (tenant_id, object_type, object_id, last_started_at DESC);

-- Index for status-based queries (finding failed runs, retries)
CREATE INDEX IF NOT EXISTS idx_pipeline_run_tenant_status
  ON pipeline_run (tenant_id, status, last_started_at DESC);

-- Index for worker-based queries (observability, stuck detection)
CREATE INDEX IF NOT EXISTS idx_pipeline_run_worker_started
  ON pipeline_run (worker_id, last_started_at DESC);

-- Updated at trigger
CREATE OR REPLACE FUNCTION pipeline_run_touch_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS pipeline_run_set_updated_at ON pipeline_run;
CREATE TRIGGER pipeline_run_set_updated_at
  BEFORE UPDATE ON pipeline_run
  FOR EACH ROW
  EXECUTE FUNCTION pipeline_run_touch_updated_at();

-- Function to atomically claim or update a pipeline run
-- Returns TRUE if the run was claimed/updated, FALSE if a success row already exists
CREATE OR REPLACE FUNCTION heartbeat_claim_pipeline_run(
  p_tenant_id UUID,
  p_idempotency_key TEXT,
  p_lane TEXT,
  p_object_type TEXT,
  p_object_id UUID,
  p_step_name TEXT,
  p_step_version TEXT,
  p_worker_id TEXT,
  p_metadata JSONB DEFAULT '{}'::jsonb
) RETURNS JSONB AS $$
DECLARE
  v_existing_status TEXT;
  v_run_id UUID;
  v_attempt INTEGER;
BEGIN
  -- Check if a success row already exists (idempotency)
  SELECT status INTO v_existing_status
  FROM pipeline_run
  WHERE tenant_id = p_tenant_id
    AND idempotency_key = p_idempotency_key
  FOR UPDATE;

  -- If success exists, skip
  IF v_existing_status = 'success' THEN
    RETURN jsonb_build_object(
      'claimed', FALSE,
      'reason', 'already_succeeded',
      'run_id', NULL
    );
  END IF;

  -- Check if there's an existing row to update (retry)
  IF v_existing_status IS NOT NULL THEN
    -- Increment attempt, reset status to running
    UPDATE pipeline_run
    SET
      status = 'running',
      attempt = attempt + 1,
      worker_id = p_worker_id,
      last_started_at = NOW(),
      last_finished_at = NULL,
      duration_ms = NULL,
      last_error_code = NULL,
      last_error_message = NULL,
      last_error_json = NULL,
      updated_at = NOW()
    WHERE tenant_id = p_tenant_id
      AND idempotency_key = p_idempotency_key
    RETURNING id, attempt INTO v_run_id, v_attempt;

    RETURN jsonb_build_object(
      'claimed', TRUE,
      'reason', 'retry',
      'run_id', v_run_id,
      'attempt', v_attempt
    );
  END IF;

  -- Insert new row
  INSERT INTO pipeline_run (
    tenant_id,
    idempotency_key,
    lane,
    object_type,
    object_id,
    step_name,
    step_version,
    worker_id,
    metadata
  ) VALUES (
    p_tenant_id,
    p_idempotency_key,
    p_lane,
    p_object_type,
    p_object_id,
    p_step_name,
    p_step_version,
    p_worker_id,
    p_metadata
  ) RETURNING id INTO v_run_id;

  RETURN jsonb_build_object(
    'claimed', TRUE,
    'reason', 'new',
    'run_id', v_run_id,
    'attempt', 1
  );
END;
$$ LANGUAGE plpgsql;

-- Function to mark a pipeline run as successful
CREATE OR REPLACE FUNCTION heartbeat_mark_pipeline_success(
  p_run_id UUID,
  p_duration_ms INTEGER DEFAULT NULL
) RETURNS BOOLEAN AS $$
BEGIN
  UPDATE pipeline_run
  SET
    status = 'success',
    last_finished_at = NOW(),
    duration_ms = p_duration_ms,
    updated_at = NOW()
  WHERE id = p_run_id;

  RETURN FOUND;
END;
$$ LANGUAGE plpgsql;

-- Function to mark a pipeline run as failed
CREATE OR REPLACE FUNCTION heartbeat_mark_pipeline_error(
  p_run_id UUID,
  p_error_code TEXT DEFAULT NULL,
  p_error_message TEXT DEFAULT NULL,
  p_error_json JSONB DEFAULT NULL,
  p_next_retry_at TIMESTAMPTZ DEFAULT NULL,
  p_is_permanent BOOLEAN DEFAULT FALSE
) RETURNS BOOLEAN AS $$
BEGIN
  UPDATE pipeline_run
  SET
    status = CASE WHEN p_is_permanent THEN 'permanent_error' ELSE 'error' END,
    last_finished_at = NOW(),
    last_error_code = p_error_code,
    last_error_message = p_error_message,
    last_error_json = p_error_json,
    updated_at = NOW()
  WHERE id = p_run_id;

  RETURN FOUND;
END;
$$ LANGUAGE plpgsql;
`

export const down = `
DROP FUNCTION IF EXISTS heartbeat_mark_pipeline_error;
DROP FUNCTION IF EXISTS heartbeat_mark_pipeline_success;
DROP FUNCTION IF EXISTS heartbeat_claim_pipeline_run;

DROP TRIGGER IF EXISTS pipeline_run_set_updated_at ON pipeline_run;
DROP FUNCTION IF EXISTS pipeline_run_touch_updated_at;

DROP INDEX IF EXISTS idx_pipeline_run_worker_started;
DROP INDEX IF EXISTS idx_pipeline_run_tenant_status;
DROP INDEX IF EXISTS idx_pipeline_run_tenant_object;
DROP INDEX IF EXISTS idx_pipeline_run_tenant_lane_started;

DROP TABLE IF EXISTS pipeline_run;

DROP TYPE IF EXISTS pipeline_run_status_enum;
`
