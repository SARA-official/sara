/**
 * Object prompt run history and processing ledger.
 *
 * Tracks guarded Prompt 1 / Prompt 2 canaries and prevents repeated processing
 * of the same object for the same source hash and prompt hash across users.
 */

export const up = `
CREATE TABLE IF NOT EXISTS object_prompt_run (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID,
  runtime_key TEXT NOT NULL,
  prompt_revision_id UUID REFERENCES prepared_metadata_prompt_revision(id) ON DELETE SET NULL,
  run_kind TEXT NOT NULL DEFAULT 'canary',
  status TEXT NOT NULL DEFAULT 'pending',
  approval_phrase TEXT,
  dry_run_plan_hash TEXT,
  object_type TEXT,
  requested_lookback_months INTEGER,
  sample_limit INTEGER NOT NULL DEFAULT 1,
  selected_count INTEGER NOT NULL DEFAULT 0,
  already_processed_count INTEGER NOT NULL DEFAULT 0,
  blocked_count INTEGER NOT NULL DEFAULT 0,
  completed_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  review_candidate_count INTEGER NOT NULL DEFAULT 0,
  token_usage JSONB NOT NULL DEFAULT '{}'::jsonb,
  cost_microcents BIGINT NOT NULL DEFAULT 0,
  settings_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  result_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  error JSONB,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT object_prompt_run_runtime_check CHECK (
    runtime_key IN ('prepared_metadata.light_gate', 'prepared_metadata.agentic_enrichment')
  ),
  CONSTRAINT object_prompt_run_kind_check CHECK (
    run_kind IN ('fixture_suite', 'canary', 'backfill')
  ),
  CONSTRAINT object_prompt_run_status_check CHECK (
    status IN ('pending', 'running', 'completed', 'partial', 'failed', 'blocked', 'cancelled')
  ),
  CONSTRAINT object_prompt_run_token_usage_object CHECK (jsonb_typeof(token_usage) = 'object'),
  CONSTRAINT object_prompt_run_settings_snapshot_object CHECK (jsonb_typeof(settings_snapshot) = 'object'),
  CONSTRAINT object_prompt_run_result_summary_object CHECK (jsonb_typeof(result_summary) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_object_prompt_run_tenant_created
  ON object_prompt_run (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_object_prompt_run_tenant_runtime
  ON object_prompt_run (tenant_id, runtime_key, status, created_at DESC);

CREATE TABLE IF NOT EXISTS object_prompt_processing_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  run_id UUID REFERENCES object_prompt_run(id) ON DELETE SET NULL,
  user_id UUID,
  object_ref_id UUID NOT NULL REFERENCES object_ref(id) ON DELETE CASCADE,
  runtime_key TEXT NOT NULL,
  recipe_key TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  prompt_hash TEXT NOT NULL,
  prompt_revision_id UUID REFERENCES prepared_metadata_prompt_revision(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  skip_reason TEXT,
  output_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  token_usage JSONB NOT NULL DEFAULT '{}'::jsonb,
  cost_microcents BIGINT NOT NULL DEFAULT 0,
  processed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT object_prompt_processing_runtime_check CHECK (
    runtime_key IN ('prepared_metadata.light_gate', 'prepared_metadata.agentic_enrichment')
  ),
  CONSTRAINT object_prompt_processing_status_check CHECK (
    status IN ('queued', 'running', 'completed', 'failed', 'skipped', 'blocked')
  ),
  CONSTRAINT object_prompt_processing_output_summary_object CHECK (jsonb_typeof(output_summary) = 'object'),
  CONSTRAINT object_prompt_processing_token_usage_object CHECK (jsonb_typeof(token_usage) = 'object')
);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_object_prompt_processing_ledger_key
  ON object_prompt_processing_ledger (
    tenant_id,
    object_ref_id,
    runtime_key,
    recipe_key,
    source_hash,
    prompt_hash
  );

CREATE INDEX IF NOT EXISTS idx_object_prompt_processing_run
  ON object_prompt_processing_ledger (tenant_id, run_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_object_prompt_processing_object
  ON object_prompt_processing_ledger (tenant_id, object_ref_id, runtime_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_object_prompt_processing_status
  ON object_prompt_processing_ledger (tenant_id, runtime_key, status, created_at DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_object_prompt_processing_status;
DROP INDEX IF EXISTS idx_object_prompt_processing_object;
DROP INDEX IF EXISTS idx_object_prompt_processing_run;
DROP INDEX IF EXISTS uniq_object_prompt_processing_ledger_key;
DROP TABLE IF EXISTS object_prompt_processing_ledger;
DROP INDEX IF EXISTS idx_object_prompt_run_tenant_runtime;
DROP INDEX IF EXISTS idx_object_prompt_run_tenant_created;
DROP TABLE IF EXISTS object_prompt_run;
`
