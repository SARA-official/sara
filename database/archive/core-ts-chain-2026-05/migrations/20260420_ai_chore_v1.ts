/**
 * Migration: AI chore foundation (v1)
 *
 * Adds a separate hidden background work table for Ver. D chore sessions.
 */

export const up = `
CREATE TABLE IF NOT EXISTS ai_chore (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  agent_id UUID NOT NULL REFERENCES agent(id) ON DELETE CASCADE,
  agent_loop_version TEXT NOT NULL DEFAULT 'v2_D',

  origin_source_type TEXT NULL,
  origin_source_id UUID NULL,
  origin_message_id UUID NULL,
  origin_session_id UUID NULL,
  origin_run_id UUID NULL,

  title TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',

  result_json JSONB NULL,
  error_json JSONB NULL,

  expected_updated_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ NULL,

  CONSTRAINT ai_chore_status_check CHECK (
    status IN ('pending', 'in_progress', 'done', 'failed', 'cancelled')
  )
);

CREATE INDEX IF NOT EXISTS ai_chore_tenant_agent_status_idx
  ON ai_chore (tenant_id, agent_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS ai_chore_origin_idx
  ON ai_chore (tenant_id, origin_source_type, origin_source_id);

CREATE OR REPLACE FUNCTION ai_chore_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ai_chore_set_updated_at ON ai_chore;
CREATE TRIGGER ai_chore_set_updated_at
BEFORE UPDATE ON ai_chore
FOR EACH ROW
EXECUTE FUNCTION ai_chore_touch_updated_at();
`

export const down = `
DROP TRIGGER IF EXISTS ai_chore_set_updated_at ON ai_chore;
DROP FUNCTION IF EXISTS ai_chore_touch_updated_at();

DROP INDEX IF EXISTS ai_chore_origin_idx;
DROP INDEX IF EXISTS ai_chore_tenant_agent_status_idx;
DROP TABLE IF EXISTS ai_chore;
`
