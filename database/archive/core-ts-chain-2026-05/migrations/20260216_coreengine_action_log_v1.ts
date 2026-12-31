/**
 * Migration: CoreEngine Action Log v1
 * Adds action run ledger and idempotency unique key foundation.
 */

export const up = `
CREATE TABLE IF NOT EXISTS action_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE RESTRICT,
  trace_id UUID NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('chat', 'agent', 'automation', 'ui')),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'agent', 'system')),
  actor_id UUID NOT NULL,
  idempotency_key TEXT NULL,
  intent_json JSONB NOT NULL,
  plan_json JSONB NULL,
  result_json JSONB NULL,
  status TEXT NOT NULL CHECK (status IN ('success', 'error', 'queued')),
  error JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_action_log_tenant_created_at
  ON action_log (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_action_log_tenant_trace_id
  ON action_log (tenant_id, trace_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_action_log_tenant_source_idempotency
  ON action_log (tenant_id, source, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE OR REPLACE FUNCTION action_log_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS action_log_set_updated_at ON action_log;
CREATE TRIGGER action_log_set_updated_at
BEFORE UPDATE ON action_log
FOR EACH ROW
EXECUTE FUNCTION action_log_touch_updated_at();
`

export const down = `
DROP TRIGGER IF EXISTS action_log_set_updated_at ON action_log;
DROP FUNCTION IF EXISTS action_log_touch_updated_at();

DROP INDEX IF EXISTS idx_action_log_tenant_source_idempotency;
DROP INDEX IF EXISTS idx_action_log_tenant_trace_id;
DROP INDEX IF EXISTS idx_action_log_tenant_created_at;

DROP TABLE IF EXISTS action_log;
`
