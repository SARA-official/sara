/**
 * Migration: Runtime Instance Heartbeat
 *
 * Adds durable app-owned runtime liveness for the core API and worker process.
 * This table is process/runtime metadata only; it must never contain secrets,
 * provider payloads, job payloads, email bodies, or attachment content.
 */

export const up = `
CREATE TABLE IF NOT EXISTS runtime_instance_heartbeat (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  instance_id TEXT NOT NULL UNIQUE,
  runtime_role TEXT NOT NULL CHECK (runtime_role IN ('core_api', 'core_worker')),
  process_name TEXT NOT NULL,
  hostname TEXT NULL,
  pid INTEGER NULL,
  started_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('starting', 'running', 'stopping', 'stopped', 'error')),
  heartbeat_enabled BOOLEAN NULL,
  queues TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_error_class TEXT NULL,
  last_error_message_safe TEXT NULL,
  stopped_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_runtime_instance_heartbeat_role_seen
  ON runtime_instance_heartbeat (runtime_role, last_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_runtime_instance_heartbeat_process_seen
  ON runtime_instance_heartbeat (process_name, last_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_runtime_instance_heartbeat_status_seen
  ON runtime_instance_heartbeat (status, last_seen_at DESC);

ALTER TABLE runtime_instance_heartbeat ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sara_app_runtime_instance_heartbeat_access
  ON runtime_instance_heartbeat;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sara_app') THEN
    CREATE POLICY sara_app_runtime_instance_heartbeat_access
      ON runtime_instance_heartbeat
      FOR ALL TO sara_app
      USING (true)
      WITH CHECK (true);
  END IF;
END $$;
`

export const down = `
DROP POLICY IF EXISTS sara_app_runtime_instance_heartbeat_access
  ON runtime_instance_heartbeat;
DROP INDEX IF EXISTS idx_runtime_instance_heartbeat_status_seen;
DROP INDEX IF EXISTS idx_runtime_instance_heartbeat_process_seen;
DROP INDEX IF EXISTS idx_runtime_instance_heartbeat_role_seen;
DROP TABLE IF EXISTS runtime_instance_heartbeat;
`
