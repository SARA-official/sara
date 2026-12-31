/**
 * Migration: Autonomy Runtime v1
 *
 * Adds effective runtime cache, unified prepared feed, user feed state,
 * approval metadata on action_log, and replay metadata on agent_runs.
 */

export const up = `
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'agent_event_type_enum') THEN
    IF NOT EXISTS (
      SELECT 1
      FROM pg_enum e
      JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'agent_event_type_enum'
        AND e.enumlabel = 'tick_started'
    ) THEN
      ALTER TYPE agent_event_type_enum ADD VALUE 'tick_started';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'agent_event_type_enum' AND e.enumlabel = 'observe'
    ) THEN
      ALTER TYPE agent_event_type_enum ADD VALUE 'observe';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'agent_event_type_enum' AND e.enumlabel = 'decide'
    ) THEN
      ALTER TYPE agent_event_type_enum ADD VALUE 'decide';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'agent_event_type_enum' AND e.enumlabel = 'proposal_created'
    ) THEN
      ALTER TYPE agent_event_type_enum ADD VALUE 'proposal_created';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'agent_event_type_enum' AND e.enumlabel = 'action_pending_approval'
    ) THEN
      ALTER TYPE agent_event_type_enum ADD VALUE 'action_pending_approval';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'agent_event_type_enum' AND e.enumlabel = 'action_executed'
    ) THEN
      ALTER TYPE agent_event_type_enum ADD VALUE 'action_executed';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'agent_event_type_enum' AND e.enumlabel = 'verify'
    ) THEN
      ALTER TYPE agent_event_type_enum ADD VALUE 'verify';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'agent_event_type_enum' AND e.enumlabel = 'checkpoint'
    ) THEN
      ALTER TYPE agent_event_type_enum ADD VALUE 'checkpoint';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'agent_event_type_enum' AND e.enumlabel = 'tick_completed'
    ) THEN
      ALTER TYPE agent_event_type_enum ADD VALUE 'tick_completed';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'agent_event_type_enum' AND e.enumlabel = 'tick_failed'
    ) THEN
      ALTER TYPE agent_event_type_enum ADD VALUE 'tick_failed';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'agent_event_type_enum' AND e.enumlabel = 'delegate'
    ) THEN
      ALTER TYPE agent_event_type_enum ADD VALUE 'delegate';
    END IF;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS hat_runtime_cache (
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  config_hash TEXT NOT NULL,
  config_json JSONB NOT NULL,
  source_versions JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, hat_id)
);

CREATE INDEX IF NOT EXISTS idx_hat_runtime_cache_hash
  ON hat_runtime_cache (tenant_id, config_hash);

CREATE TABLE IF NOT EXISTS prepared_feed_item (
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL,
  source_id UUID NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  rank_score DOUBLE PRECISION NOT NULL DEFAULT 0,
  urgency_score DOUBLE PRECISION NOT NULL DEFAULT 0,
  importance_score DOUBLE PRECISION NOT NULL DEFAULT 0,
  trust_score DOUBLE PRECISION NOT NULL DEFAULT 0,
  reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
  suggested_actions JSONB NOT NULL DEFAULT '[]'::jsonb,
  prepared_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NULL,
  state TEXT NOT NULL DEFAULT 'ready',
  PRIMARY KEY (tenant_id, user_id, hat_id, source_type, source_id)
);

CREATE INDEX IF NOT EXISTS idx_prepared_feed_item_rank
  ON prepared_feed_item (tenant_id, user_id, hat_id, rank_score DESC, prepared_at DESC);

CREATE INDEX IF NOT EXISTS idx_prepared_feed_item_state
  ON prepared_feed_item (tenant_id, user_id, hat_id, state, prepared_at DESC);

CREATE TABLE IF NOT EXISTS prepared_item_user_state (
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL,
  source_id UUID NOT NULL,
  state TEXT NOT NULL DEFAULT 'new',
  snooze_until TIMESTAMPTZ NULL,
  last_seen_at TIMESTAMPTZ NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, user_id, hat_id, source_type, source_id)
);

ALTER TABLE action_log
  ADD COLUMN IF NOT EXISTS approval_state TEXT NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS approved_by UUID NULL,
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS approval_comment TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_action_log_approval_state
  ON action_log (tenant_id, approval_state, created_at DESC);

ALTER TABLE agent_runs
  ADD COLUMN IF NOT EXISTS config_hash TEXT NULL,
  ADD COLUMN IF NOT EXISTS input_hash TEXT NULL,
  ADD COLUMN IF NOT EXISTS replay_of_run_id UUID NULL REFERENCES agent_runs(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS inputs_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS outputs_summary JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_agent_runs_replay_of
  ON agent_runs (tenant_id, replay_of_run_id, created_at DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_agent_runs_replay_of;

ALTER TABLE agent_runs
  DROP COLUMN IF EXISTS outputs_summary,
  DROP COLUMN IF EXISTS inputs_snapshot,
  DROP COLUMN IF EXISTS replay_of_run_id,
  DROP COLUMN IF EXISTS input_hash,
  DROP COLUMN IF EXISTS config_hash;

DROP INDEX IF EXISTS idx_action_log_approval_state;

ALTER TABLE action_log
  DROP COLUMN IF EXISTS approval_comment,
  DROP COLUMN IF EXISTS approved_at,
  DROP COLUMN IF EXISTS approved_by,
  DROP COLUMN IF EXISTS approval_state;

DROP TABLE IF EXISTS prepared_item_user_state;

DROP INDEX IF EXISTS idx_prepared_feed_item_state;
DROP INDEX IF EXISTS idx_prepared_feed_item_rank;
DROP TABLE IF EXISTS prepared_feed_item;

DROP INDEX IF EXISTS idx_hat_runtime_cache_hash;
DROP TABLE IF EXISTS hat_runtime_cache;
`
