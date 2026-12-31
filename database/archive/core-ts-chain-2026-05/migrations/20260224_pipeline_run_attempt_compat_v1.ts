/**
 * Migration: Pipeline run attempt compatibility
 *
 * Some environments still have `pipeline_run.retries` but not `pipeline_run.attempt`.
 * Heartbeat claim functions update/read `attempt`, so add/backfill it safely.
 */

export const up = `
ALTER TABLE pipeline_run
  ADD COLUMN IF NOT EXISTS attempt INTEGER;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_name = 'pipeline_run'
      AND column_name = 'retries'
  ) THEN
    UPDATE pipeline_run
    SET attempt = COALESCE(attempt, retries, 1)
    WHERE attempt IS NULL;
  ELSE
    UPDATE pipeline_run
    SET attempt = COALESCE(attempt, 1)
    WHERE attempt IS NULL;
  END IF;
END;
$$;

ALTER TABLE pipeline_run
  ALTER COLUMN attempt SET DEFAULT 1;

ALTER TABLE pipeline_run
  ALTER COLUMN attempt SET NOT NULL;
`

export const down = `
ALTER TABLE pipeline_run
  DROP COLUMN IF EXISTS attempt;
`
