/**
 * Step 0 + Step 1 discovery read-model tables for hat onboarding rebuild.
 */

export const up = `
CREATE TABLE IF NOT EXISTS hat_discovery_run (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  user_id UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  window_mode TEXT NOT NULL DEFAULT '6m',
  account_scope TEXT NOT NULL DEFAULT 'primary',
  provider_scope TEXT NOT NULL DEFAULT 'both',
  signal_mode TEXT NOT NULL DEFAULT 'sent_inbound',
  ai_mode TEXT NOT NULL DEFAULT 'hybrid',
  token_budget INT NOT NULL DEFAULT 12000,
  raw_message_count INT NOT NULL DEFAULT 0,
  raw_thread_count INT NOT NULL DEFAULT 0,
  retained_bundle_count INT NOT NULL DEFAULT 0,
  excluded_bundle_count INT NOT NULL DEFAULT 0,
  diagnostics_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ NULL,
  CHECK (status IN ('queued', 'running', 'success', 'partial', 'failed')),
  CHECK (window_mode IN ('6m', '1y', '2y', '3y', 'all')),
  CHECK (account_scope IN ('primary', 'all')),
  CHECK (provider_scope IN ('google', 'microsoft', 'both')),
  CHECK (signal_mode IN ('sent_inbound', 'sent_only')),
  CHECK (ai_mode IN ('hybrid', 'deterministic'))
);

CREATE INDEX IF NOT EXISTS idx_hat_discovery_run_tenant_user_created
  ON hat_discovery_run (tenant_id, user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_hat_discovery_run_tenant_status_created
  ON hat_discovery_run (tenant_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS hat_discovery_bundle (
  id UUID PRIMARY KEY,
  run_id UUID NOT NULL REFERENCES hat_discovery_run(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL,
  user_id UUID NOT NULL,
  thread_id TEXT NULL,
  fallback_group_key TEXT NULL,
  unique_counterparties_count INT NOT NULL DEFAULT 0,
  unique_domains_count INT NOT NULL DEFAULT 0,
  avg_message_length NUMERIC(12,2) NOT NULL DEFAULT 0,
  avg_reply_delay NUMERIC(12,2) NULL,
  spam_noise_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  automation_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  human_exchange_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  outbound_strength_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  reply_depth_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  recurrence_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  entity_signal_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  bundle_relevance_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  retained_for_discovery BOOLEAN NOT NULL DEFAULT false,
  exclusion_reasons_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  participant_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  domain_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  text_summary TEXT NULL,
  first_relevant_at TIMESTAMPTZ NULL,
  last_relevant_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_hat_discovery_bundle_run_relevance
  ON hat_discovery_bundle (run_id, retained_for_discovery, bundle_relevance_score DESC);

CREATE INDEX IF NOT EXISTS idx_hat_discovery_bundle_tenant_run
  ON hat_discovery_bundle (tenant_id, run_id);

CREATE INDEX IF NOT EXISTS idx_hat_discovery_bundle_thread
  ON hat_discovery_bundle (thread_id);

CREATE TABLE IF NOT EXISTS hat_discovery_candidate (
  id UUID PRIMARY KEY,
  run_id UUID NOT NULL REFERENCES hat_discovery_run(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL,
  user_id UUID NOT NULL,
  proposed_name TEXT NOT NULL,
  confidence_band TEXT NOT NULL,
  bundle_count INT NOT NULL DEFAULT 0,
  bundle_share NUMERIC(8,5) NOT NULL DEFAULT 0,
  key_entities_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  key_counterparties_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  key_anchor_phrases_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  rationale TEXT NULL,
  ambiguity_notes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  residual_flag BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (confidence_band IN ('high', 'medium', 'low'))
);

CREATE INDEX IF NOT EXISTS idx_hat_discovery_candidate_run_share
  ON hat_discovery_candidate (run_id, bundle_share DESC, bundle_count DESC);

CREATE INDEX IF NOT EXISTS idx_hat_discovery_candidate_tenant_user
  ON hat_discovery_candidate (tenant_id, user_id, created_at DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_hat_discovery_candidate_tenant_user;
DROP INDEX IF EXISTS idx_hat_discovery_candidate_run_share;
DROP TABLE IF EXISTS hat_discovery_candidate;

DROP INDEX IF EXISTS idx_hat_discovery_bundle_thread;
DROP INDEX IF EXISTS idx_hat_discovery_bundle_tenant_run;
DROP INDEX IF EXISTS idx_hat_discovery_bundle_run_relevance;
DROP TABLE IF EXISTS hat_discovery_bundle;

DROP INDEX IF EXISTS idx_hat_discovery_run_tenant_status_created;
DROP INDEX IF EXISTS idx_hat_discovery_run_tenant_user_created;
DROP TABLE IF EXISTS hat_discovery_run;
`
