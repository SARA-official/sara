/**
 * Activity Intelligence Heartbeat aggregation lane.
 *
 * Adds checkpoint lease/retry state and allows pipeline_run to record
 * activity.aggregate executions.
 */

export const up = `
ALTER TABLE aggregation_checkpoints
  ADD COLUMN IF NOT EXISTS lease_owner TEXT,
  ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS state TEXT NOT NULL DEFAULT 'idle',
  ADD COLUMN IF NOT EXISTS attempt INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_error JSONB,
  ADD COLUMN IF NOT EXISTS last_success_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'aggregation_checkpoints_state_check'
  ) THEN
    ALTER TABLE aggregation_checkpoints ADD CONSTRAINT aggregation_checkpoints_state_check
      CHECK (state IN ('idle', 'running', 'error'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_activity_events_aggregate_checkpoint
  ON activity_events (tenant_id, workspace_id, created_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_aggregation_checkpoints_due
  ON aggregation_checkpoints (worker_key, state, next_retry_at, lease_until);

DO $$
DECLARE
  constraint_name TEXT;
BEGIN
  FOR constraint_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'pipeline_run'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%lane%'
  LOOP
    EXECUTE format('ALTER TABLE pipeline_run DROP CONSTRAINT IF EXISTS %I', constraint_name);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'pipeline_run_lane_check'
  ) THEN
    ALTER TABLE pipeline_run ADD CONSTRAINT pipeline_run_lane_check
      CHECK (lane IN (
        'connector.fetch',
        'email.spam_scan',
        'email.gate',
        'email.enrich',
        'feed.materialize',
        'activity.aggregate'
      ));
  END IF;
END $$;
`

export const down = `
ALTER TABLE pipeline_run DROP CONSTRAINT IF EXISTS pipeline_run_lane_check;
ALTER TABLE pipeline_run ADD CONSTRAINT pipeline_run_lane_check
  CHECK (lane IN (
    'connector.fetch',
    'email.spam_scan',
    'email.gate',
    'email.enrich',
    'feed.materialize'
  ));

DROP INDEX IF EXISTS idx_aggregation_checkpoints_due;
DROP INDEX IF EXISTS idx_activity_events_aggregate_checkpoint;

ALTER TABLE aggregation_checkpoints
  DROP COLUMN IF EXISTS last_success_at,
  DROP COLUMN IF EXISTS last_error,
  DROP COLUMN IF EXISTS next_retry_at,
  DROP COLUMN IF EXISTS attempt,
  DROP COLUMN IF EXISTS state,
  DROP COLUMN IF EXISTS lease_until,
  DROP COLUMN IF EXISTS lease_owner;
`
