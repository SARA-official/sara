/**
 * Real fixture-only prepared metadata prompt eval bookkeeping.
 *
 * This only extends eval-run observability. It does not enable live enrichment,
 * Prompt 1 jobs, Prompt 2 jobs, historical LLM enrichment, or embeddings.
 */

export const up = `
ALTER TABLE prepared_metadata_prompt_eval_run
  ADD COLUMN IF NOT EXISTS fixture_only BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS live_enrichment BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS eval_mode TEXT NOT NULL DEFAULT 'dry_fixture',
  ADD COLUMN IF NOT EXISTS model_profile JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS raw_model_output JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS parsed_output JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE prepared_metadata_prompt_eval_run
  DROP CONSTRAINT IF EXISTS prepared_metadata_prompt_eval_mode_check;

ALTER TABLE prepared_metadata_prompt_eval_run
  ADD CONSTRAINT prepared_metadata_prompt_eval_mode_check CHECK (
    eval_mode IN ('dry_fixture', 'real_fixture_llm')
  );

CREATE INDEX IF NOT EXISTS idx_prepared_metadata_prompt_eval_mode
  ON prepared_metadata_prompt_eval_run (tenant_id, runtime_key, eval_mode, created_at DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_prepared_metadata_prompt_eval_mode;

ALTER TABLE prepared_metadata_prompt_eval_run
  DROP CONSTRAINT IF EXISTS prepared_metadata_prompt_eval_mode_check,
  DROP COLUMN IF EXISTS parsed_output,
  DROP COLUMN IF EXISTS raw_model_output,
  DROP COLUMN IF EXISTS model_profile,
  DROP COLUMN IF EXISTS eval_mode,
  DROP COLUMN IF EXISTS live_enrichment,
  DROP COLUMN IF EXISTS fixture_only;
`
