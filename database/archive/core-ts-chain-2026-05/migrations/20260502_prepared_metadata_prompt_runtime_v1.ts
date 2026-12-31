/**
 * Prepared metadata prompt runtime and evaluation harness.
 *
 * Stores Prompt 1 / Prompt 2 revisions, dry-run fixtures, and eval results.
 * This migration intentionally does not create enrichment jobs or run LLM work.
 */

export const up = `
CREATE TABLE IF NOT EXISTS prepared_metadata_prompt_revision (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  runtime_key TEXT NOT NULL,
  prompt_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  system_prompt_template TEXT NOT NULL,
  user_prompt_template TEXT NOT NULL,
  output_schema_version TEXT NOT NULL,
  model_profile JSONB NOT NULL DEFAULT '{}'::jsonb,
  tool_scope_key TEXT NOT NULL,
  prompt_hash TEXT NOT NULL,
  notes TEXT,
  created_by_user_id UUID,
  activated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  UNIQUE (tenant_id, runtime_key, prompt_key, version),
  CONSTRAINT prepared_metadata_prompt_revision_runtime_check CHECK (
    runtime_key IN ('prepared_metadata.light_gate', 'prepared_metadata.agentic_enrichment')
  ),
  CONSTRAINT prepared_metadata_prompt_revision_status_check CHECK (
    status IN ('draft', 'active', 'archived')
  ),
  CONSTRAINT prepared_metadata_prompt_revision_model_profile_object CHECK (
    jsonb_typeof(model_profile) = 'object'
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_prepared_metadata_prompt_revision_active
  ON prepared_metadata_prompt_revision (tenant_id, runtime_key, prompt_key)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_prepared_metadata_prompt_revision_tenant_runtime
  ON prepared_metadata_prompt_revision (tenant_id, runtime_key, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS prepared_metadata_prompt_fixture (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  runtime_key TEXT NOT NULL,
  recipe_key TEXT NOT NULL,
  object_type TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT 'Untitled fixture',
  input_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  expected_assertions JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by_user_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT prepared_metadata_prompt_fixture_runtime_check CHECK (
    runtime_key IN ('prepared_metadata.light_gate', 'prepared_metadata.agentic_enrichment')
  ),
  CONSTRAINT prepared_metadata_prompt_fixture_input_object CHECK (
    jsonb_typeof(input_snapshot) = 'object'
  ),
  CONSTRAINT prepared_metadata_prompt_fixture_assertions_object CHECK (
    jsonb_typeof(expected_assertions) = 'object'
  )
);

CREATE INDEX IF NOT EXISTS idx_prepared_metadata_prompt_fixture_tenant_runtime
  ON prepared_metadata_prompt_fixture (tenant_id, runtime_key, object_type, created_at DESC);

CREATE TABLE IF NOT EXISTS prepared_metadata_prompt_eval_run (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  prompt_revision_id UUID NOT NULL REFERENCES prepared_metadata_prompt_revision(id) ON DELETE CASCADE,
  fixture_id UUID NOT NULL REFERENCES prepared_metadata_prompt_fixture(id) ON DELETE CASCADE,
  runtime_key TEXT NOT NULL,
  result_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  assertion_results JSONB NOT NULL DEFAULT '[]'::jsonb,
  passed BOOLEAN NOT NULL DEFAULT FALSE,
  token_usage_input INTEGER NOT NULL DEFAULT 0,
  token_usage_output INTEGER NOT NULL DEFAULT 0,
  cost_microcents BIGINT NOT NULL DEFAULT 0,
  dry_run BOOLEAN NOT NULL DEFAULT TRUE,
  created_by_user_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT prepared_metadata_prompt_eval_runtime_check CHECK (
    runtime_key IN ('prepared_metadata.light_gate', 'prepared_metadata.agentic_enrichment')
  ),
  CONSTRAINT prepared_metadata_prompt_eval_result_object CHECK (
    jsonb_typeof(result_json) = 'object'
  ),
  CONSTRAINT prepared_metadata_prompt_eval_assertions_array CHECK (
    jsonb_typeof(assertion_results) = 'array'
  )
);

CREATE INDEX IF NOT EXISTS idx_prepared_metadata_prompt_eval_tenant_runtime
  ON prepared_metadata_prompt_eval_run (tenant_id, runtime_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_prepared_metadata_prompt_eval_prompt
  ON prepared_metadata_prompt_eval_run (tenant_id, prompt_revision_id, created_at DESC);
`

export const down = `
DROP TABLE IF EXISTS prepared_metadata_prompt_eval_run;
DROP TABLE IF EXISTS prepared_metadata_prompt_fixture;
DROP TABLE IF EXISTS prepared_metadata_prompt_revision;
`
