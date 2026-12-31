/**
 * Migration: Chat sidecar decision contracts
 *
 * Adds turn-level decision audit storage and source-space capability registry.
 */

export const up = `
CREATE TABLE IF NOT EXISTS chat_turn_decision (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  thread_id UUID NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  message_id UUID NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  trace_id TEXT NOT NULL,
  decision_json JSONB NOT NULL,
  gate_json JSONB NOT NULL,
  selected_route TEXT NOT NULL CHECK (selected_route IN ('internal_only', 'web_research', 'hybrid', 'ask_clarify')),
  selected_confidence NUMERIC(5,4) NOT NULL CHECK (selected_confidence >= 0 AND selected_confidence <= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_turn_decision_tenant_thread_created
  ON chat_turn_decision (tenant_id, thread_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_chat_turn_decision_tenant_message
  ON chat_turn_decision (tenant_id, message_id);

CREATE INDEX IF NOT EXISTS idx_chat_turn_decision_tenant_trace
  ON chat_turn_decision (tenant_id, trace_id);

CREATE TABLE IF NOT EXISTS chat_source_space_registry (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  external BOOLEAN NOT NULL DEFAULT FALSE,
  default_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  required_tool_keys JSONB NOT NULL DEFAULT '[]'::jsonb,
  requires_explicit_user_consent BOOLEAN NOT NULL DEFAULT FALSE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO chat_source_space_registry (
  key,
  label,
  external,
  default_enabled,
  required_tool_keys,
  requires_explicit_user_consent,
  metadata
)
VALUES
  ('workspace.feed_prepared', 'Prepared Feed', FALSE, TRUE, '[]'::jsonb, FALSE, '{"kind":"workspace"}'::jsonb),
  ('workspace.inbox', 'Inbox', FALSE, TRUE, '[]'::jsonb, FALSE, '{"kind":"workspace"}'::jsonb),
  ('workspace.calendar', 'Calendar', FALSE, TRUE, '[]'::jsonb, FALSE, '{"kind":"workspace"}'::jsonb),
  ('workspace.tasks', 'Tasks', FALSE, TRUE, '[]'::jsonb, FALSE, '{"kind":"workspace"}'::jsonb),
  ('workspace.alerts', 'Alerts', FALSE, TRUE, '[]'::jsonb, FALSE, '{"kind":"workspace"}'::jsonb),
  ('workspace.dam', 'Digital Assets', FALSE, TRUE, '[]'::jsonb, FALSE, '{"kind":"workspace"}'::jsonb),
  ('docs.attachments', 'Attached Docs', FALSE, TRUE, '[]'::jsonb, FALSE, '{"kind":"workspace"}'::jsonb),
  ('db.query', 'Database Query', FALSE, FALSE, '["search_tools"]'::jsonb, FALSE, '{"kind":"internal"}'::jsonb),
  ('web.news', 'Web News', TRUE, TRUE, '["web_search"]'::jsonb, TRUE, '{"kind":"external"}'::jsonb),
  ('web.search', 'Web Search', TRUE, TRUE, '["web_search"]'::jsonb, TRUE, '{"kind":"external"}'::jsonb),
  ('code.repo', 'Repository', FALSE, FALSE, '[]'::jsonb, FALSE, '{"kind":"internal"}'::jsonb)
ON CONFLICT (key) DO UPDATE
SET
  label = EXCLUDED.label,
  external = EXCLUDED.external,
  default_enabled = EXCLUDED.default_enabled,
  required_tool_keys = EXCLUDED.required_tool_keys,
  requires_explicit_user_consent = EXCLUDED.requires_explicit_user_consent,
  metadata = EXCLUDED.metadata,
  updated_at = NOW();
`

export const down = `
DROP INDEX IF EXISTS idx_chat_turn_decision_tenant_trace;
DROP INDEX IF EXISTS idx_chat_turn_decision_tenant_message;
DROP INDEX IF EXISTS idx_chat_turn_decision_tenant_thread_created;
DROP TABLE IF EXISTS chat_turn_decision;
DROP TABLE IF EXISTS chat_source_space_registry;
`
