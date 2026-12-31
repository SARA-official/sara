/**
 * Migration: automation base schema (v1)
 *
 * Ensures all runtime automation tables exist for worker lanes.
 * This version avoids brittle FKs to optional legacy tables (e.g. agent/user_profiles)
 * so local and prod-like non-Supabase environments can boot deterministically.
 */

export const up = `
CREATE TABLE IF NOT EXISTS automation (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NULL,
  is_enabled BOOLEAN NOT NULL DEFAULT false,
  dry_run_only BOOLEAN NOT NULL DEFAULT true,
  enable_writes BOOLEAN NOT NULL DEFAULT false,
  write_protected BOOLEAN NOT NULL DEFAULT false,
  write_protected_at TIMESTAMPTZ NULL,
  write_protected_by UUID NULL,
  created_by UUID NULL,
  updated_by UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS automation_trigger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  automation_id UUID NOT NULL REFERENCES automation(id) ON DELETE CASCADE,
  trigger_type TEXT NOT NULL CHECK (trigger_type IN ('event', 'schedule', 'manual')),
  event_key TEXT NULL,
  schedule_cron TEXT NULL,
  schedule_timezone TEXT NULL,
  source_provider TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT automation_trigger_event_requires_key
    CHECK (trigger_type <> 'event' OR event_key IS NOT NULL),
  CONSTRAINT automation_trigger_schedule_requires_cron
    CHECK (trigger_type <> 'schedule' OR schedule_cron IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS automation_filter (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  automation_id UUID NOT NULL REFERENCES automation(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  conditions JSONB NOT NULL DEFAULT '{"and":[]}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS automation_aggregation (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  automation_id UUID NOT NULL UNIQUE REFERENCES automation(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('single', 'batch')),
  max_items INTEGER NULL,
  "window" TEXT NULL,
  group_by TEXT NULL,
  dedup_key TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT automation_aggregation_max_items_positive
    CHECK (max_items IS NULL OR max_items > 0)
);

CREATE TABLE IF NOT EXISTS automation_action (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  automation_id UUID NOT NULL REFERENCES automation(id) ON DELETE CASCADE,
  action_type TEXT NOT NULL CHECK (action_type IN ('ai_agent', 'system')),
  agent_id UUID NULL,
  system_action_key TEXT NULL,
  inputs JSONB NOT NULL DEFAULT '{}'::jsonb,
  outputs JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT automation_action_requires_executor
    CHECK (
      (action_type = 'ai_agent' AND agent_id IS NOT NULL)
      OR
      (action_type = 'system' AND system_action_key IS NOT NULL)
    )
);

CREATE TABLE IF NOT EXISTS automation_destination (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  automation_id UUID NOT NULL REFERENCES automation(id) ON DELETE CASCADE,
  destination_type TEXT NOT NULL CHECK (
    destination_type IN ('task', 'note', 'deal', 'ticket', 'slack', 'email', 'webhook', 'audit_only')
  ),
  destination_ref JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS automation_guard (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  automation_id UUID NOT NULL REFERENCES automation(id) ON DELETE CASCADE,
  guard_type TEXT NOT NULL CHECK (
    guard_type IN ('permission_check', 'rate_limit', 'quiet_hours', 'requires_approval', 'dry_run_only')
  ),
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS automation_run (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  automation_id UUID NOT NULL REFERENCES automation(id) ON DELETE CASCADE,
  trace_id UUID NOT NULL,
  user_id UUID NULL,
  hat_id UUID NULL,
  effective_config_hash TEXT NULL,
  graph_hash TEXT NULL,
  compiled_hash TEXT NULL,
  inputs_snapshot JSONB NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'success', 'partial', 'failed', 'blocked')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ NULL,
  input_count INTEGER NOT NULL DEFAULT 0,
  output_count INTEGER NOT NULL DEFAULT 0,
  error JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS automation_run_item (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  automation_run_id UUID NOT NULL REFERENCES automation_run(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  approval_blocked_by_action_log_id UUID NULL,
  action_results JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL CHECK (status IN ('success', 'skipped', 'failed', 'blocked')),
  error JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS automation_dedup (
  automation_id UUID NOT NULL REFERENCES automation(id) ON DELETE CASCADE,
  dedup_key TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (automation_id, dedup_key)
);

CREATE INDEX IF NOT EXISTS idx_automation_tenant_enabled
  ON automation (tenant_id, is_enabled, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_automation_trigger_automation
  ON automation_trigger (automation_id);
CREATE INDEX IF NOT EXISTS idx_automation_filter_automation
  ON automation_filter (automation_id);
CREATE INDEX IF NOT EXISTS idx_automation_action_automation
  ON automation_action (automation_id);
CREATE INDEX IF NOT EXISTS idx_automation_destination_automation
  ON automation_destination (automation_id);
CREATE INDEX IF NOT EXISTS idx_automation_guard_automation
  ON automation_guard (automation_id);
CREATE INDEX IF NOT EXISTS idx_automation_run_tenant_automation_started
  ON automation_run (tenant_id, automation_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_automation_run_tenant_hat_started
  ON automation_run (tenant_id, hat_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_automation_run_status
  ON automation_run (status, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_automation_run_item_run
  ON automation_run_item (automation_run_id);
CREATE INDEX IF NOT EXISTS idx_automation_run_item_approval_block
  ON automation_run_item (automation_run_id, approval_blocked_by_action_log_id);
CREATE INDEX IF NOT EXISTS idx_automation_dedup_expires
  ON automation_dedup (expires_at);
`

export const down = `
DROP INDEX IF EXISTS idx_automation_dedup_expires;
DROP INDEX IF EXISTS idx_automation_run_item_approval_block;
DROP INDEX IF EXISTS idx_automation_run_item_run;
DROP INDEX IF EXISTS idx_automation_run_status;
DROP INDEX IF EXISTS idx_automation_run_tenant_hat_started;
DROP INDEX IF EXISTS idx_automation_run_tenant_automation_started;
DROP INDEX IF EXISTS idx_automation_guard_automation;
DROP INDEX IF EXISTS idx_automation_destination_automation;
DROP INDEX IF EXISTS idx_automation_action_automation;
DROP INDEX IF EXISTS idx_automation_filter_automation;
DROP INDEX IF EXISTS idx_automation_trigger_automation;
DROP INDEX IF EXISTS idx_automation_tenant_enabled;

DROP TABLE IF EXISTS automation_dedup;
DROP TABLE IF EXISTS automation_run_item;
DROP TABLE IF EXISTS automation_run;
DROP TABLE IF EXISTS automation_guard;
DROP TABLE IF EXISTS automation_destination;
DROP TABLE IF EXISTS automation_action;
DROP TABLE IF EXISTS automation_aggregation;
DROP TABLE IF EXISTS automation_filter;
DROP TABLE IF EXISTS automation_trigger;
DROP TABLE IF EXISTS automation;
`
