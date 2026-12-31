/**
 * Migration: Heartbeat Runtime - Tick Health Store
 *
 * Persists per-tick health snapshots for observability and API access.
 */

export const up = `
CREATE TABLE IF NOT EXISTS heartbeat_tick_health (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  worker_id TEXT NOT NULL,
  tick_number INTEGER NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ NOT NULL,
  duration_ms INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('success', 'partial_failure', 'failure')),
  lanes JSONB NOT NULL DEFAULT '[]'::jsonb,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_heartbeat_tick_health_created
  ON heartbeat_tick_health (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_heartbeat_tick_health_worker_tick
  ON heartbeat_tick_health (worker_id, tick_number DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_heartbeat_tick_health_worker_tick;
DROP INDEX IF EXISTS idx_heartbeat_tick_health_created;
DROP TABLE IF EXISTS heartbeat_tick_health;
`
