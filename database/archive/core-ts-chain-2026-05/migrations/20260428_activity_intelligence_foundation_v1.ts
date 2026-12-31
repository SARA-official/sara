/**
 * Activity Intelligence Foundation v1
 *
 * Append-only product activity ledger for meaningful user, SARA, and object
 * lifecycle events. This is intentionally separate from audit/security logs.
 */

export const up = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS activity_events (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  event_type TEXT NOT NULL,
  event_version INTEGER NOT NULL DEFAULT 1,
  occurred_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  workspace_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID,
  hat_id UUID,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('human_user', 'sara_ai', 'system', 'automation', 'integration')),
  session_id UUID,
  device_id TEXT,
  client TEXT CHECK (client IS NULL OR client IN ('web', 'mobile', 'backend', 'worker', 'integration')),
  app_version TEXT,
  route TEXT,
  surface TEXT,
  entry_point TEXT,
  referrer_surface TEXT,
  object_type TEXT,
  object_id UUID,
  object_title TEXT,
  parent_object_type TEXT,
  parent_object_id UUID,
  action TEXT NOT NULL,
  result TEXT CHECK (result IS NULL OR result IN ('success', 'failure', 'cancelled', 'ignored', 'accepted', 'rejected', 'snoozed', 'unknown')),
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (received_at, id),
  CONSTRAINT activity_events_metadata_object CHECK (jsonb_typeof(metadata) = 'object')
) PARTITION BY RANGE (received_at);

CREATE INDEX IF NOT EXISTS idx_activity_events_id
  ON activity_events (id);

CREATE INDEX IF NOT EXISTS idx_activity_events_workspace_time
  ON activity_events (workspace_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_activity_events_user_time
  ON activity_events (workspace_id, user_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_activity_events_object_time
  ON activity_events (workspace_id, object_type, object_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_activity_events_type_time
  ON activity_events (workspace_id, event_type, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_activity_events_session_time
  ON activity_events (workspace_id, session_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_activity_events_metadata_gin
  ON activity_events USING GIN (metadata);

CREATE TABLE IF NOT EXISTS activity_events_default
  PARTITION OF activity_events DEFAULT;

DO $$
DECLARE
  month_start DATE;
  partition_name TEXT;
  start_ts TIMESTAMPTZ;
  end_ts TIMESTAMPTZ;
BEGIN
  FOR month_start IN
    SELECT (date_trunc('month', NOW())::date + (interval '1 month' * gs))::date
    FROM generate_series(0, 5) AS gs
  LOOP
    start_ts := date_trunc('month', month_start)::timestamptz;
    end_ts := (date_trunc('month', month_start) + interval '1 month')::timestamptz;
    partition_name := format('activity_events_y%sm%s', to_char(start_ts, 'YYYY'), to_char(start_ts, 'MM'));

    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF activity_events FOR VALUES FROM (%L) TO (%L)',
      partition_name,
      start_ts,
      end_ts
    );
  END LOOP;
END $$;
`

export const down = `
DROP INDEX IF EXISTS idx_activity_events_metadata_gin;
DROP INDEX IF EXISTS idx_activity_events_session_time;
DROP INDEX IF EXISTS idx_activity_events_type_time;
DROP INDEX IF EXISTS idx_activity_events_object_time;
DROP INDEX IF EXISTS idx_activity_events_user_time;
DROP INDEX IF EXISTS idx_activity_events_workspace_time;
DROP INDEX IF EXISTS idx_activity_events_id;

DROP TABLE IF EXISTS activity_events CASCADE;
`
