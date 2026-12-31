/**
 * Migration: Mail-to-hat suggestion runs/candidates and hat filter profile defaults.
 */

export const up = `
CREATE TABLE IF NOT EXISTS hat_mail_suggestion_run (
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

CREATE INDEX IF NOT EXISTS idx_hat_mail_suggestion_run_tenant_user_created
  ON hat_mail_suggestion_run (tenant_id, user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_hat_mail_suggestion_run_tenant_status_created
  ON hat_mail_suggestion_run (tenant_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS hat_mail_suggestion_candidate (
  id UUID PRIMARY KEY,
  run_id UUID NOT NULL REFERENCES hat_mail_suggestion_run(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL,
  user_id UUID NOT NULL,
  cluster_key TEXT NOT NULL,
  proposed_hat_name TEXT NOT NULL,
  proposed_existing_hat_id UUID NULL REFERENCES hats(id) ON DELETE SET NULL,
  applied_hat_id UUID NULL REFERENCES hats(id) ON DELETE SET NULL,
  confidence INT NOT NULL DEFAULT 0,
  deterministic_score INT NOT NULL DEFAULT 0,
  ai_delta_score INT NOT NULL DEFAULT 0,
  match_count INT NOT NULL DEFAULT 0,
  signals_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  filter_profile_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  evidence_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ai_meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'proposed',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (status IN ('proposed', 'applied', 'rejected'))
);

CREATE INDEX IF NOT EXISTS idx_hat_mail_suggestion_candidate_run_status_conf
  ON hat_mail_suggestion_candidate (run_id, status, confidence DESC);

CREATE INDEX IF NOT EXISTS idx_hat_mail_suggestion_candidate_tenant_user_status
  ON hat_mail_suggestion_candidate (tenant_id, user_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_hat_mail_suggestion_candidate_tenant_cluster
  ON hat_mail_suggestion_candidate (tenant_id, cluster_key);

CREATE TABLE IF NOT EXISTS hat_filter_profile (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  window_default TEXT NOT NULL DEFAULT '6m',
  account_scope_default TEXT NOT NULL DEFAULT 'primary',
  sender_include JSONB NOT NULL DEFAULT '[]'::jsonb,
  sender_exclude JSONB NOT NULL DEFAULT '[]'::jsonb,
  receiver_include JSONB NOT NULL DEFAULT '[]'::jsonb,
  receiver_exclude JSONB NOT NULL DEFAULT '[]'::jsonb,
  subject_include JSONB NOT NULL DEFAULT '[]'::jsonb,
  subject_exclude JSONB NOT NULL DEFAULT '[]'::jsonb,
  content_include JSONB NOT NULL DEFAULT '[]'::jsonb,
  content_exclude JSONB NOT NULL DEFAULT '[]'::jsonb,
  source TEXT NOT NULL DEFAULT 'mail_suggestion',
  updated_by UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (window_default IN ('6m', '1y', '2y', '3y', 'all')),
  CHECK (account_scope_default IN ('primary', 'all'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_hat_filter_profile_tenant_hat
  ON hat_filter_profile (tenant_id, hat_id);

CREATE INDEX IF NOT EXISTS idx_hat_filter_profile_tenant_hat
  ON hat_filter_profile (tenant_id, hat_id);
`

export const down = `
DROP INDEX IF EXISTS idx_hat_filter_profile_tenant_hat;
DROP INDEX IF EXISTS uq_hat_filter_profile_tenant_hat;
DROP TABLE IF EXISTS hat_filter_profile;

DROP INDEX IF EXISTS idx_hat_mail_suggestion_candidate_tenant_cluster;
DROP INDEX IF EXISTS idx_hat_mail_suggestion_candidate_tenant_user_status;
DROP INDEX IF EXISTS idx_hat_mail_suggestion_candidate_run_status_conf;
DROP TABLE IF EXISTS hat_mail_suggestion_candidate;

DROP INDEX IF EXISTS idx_hat_mail_suggestion_run_tenant_status_created;
DROP INDEX IF EXISTS idx_hat_mail_suggestion_run_tenant_user_created;
DROP TABLE IF EXISTS hat_mail_suggestion_run;
`
