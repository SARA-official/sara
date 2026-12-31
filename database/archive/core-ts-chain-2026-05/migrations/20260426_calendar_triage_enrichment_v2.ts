export const up = `
CREATE TABLE IF NOT EXISTS prepared_calendar_series_brief (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  source_provider TEXT NOT NULL,
  source_account_id UUID NOT NULL,
  calendar_container_id UUID,
  series_key TEXT NOT NULL,
  series_key_source TEXT NOT NULL,
  sample_calendar_event_id UUID REFERENCES calendar_event(id) ON DELETE SET NULL,
  normalized_title TEXT,
  normalized_description_excerpt TEXT,
  normalized_location TEXT,
  attendee_source_state TEXT NOT NULL DEFAULT 'unknown',
  attendee_count_source_max INTEGER NOT NULL DEFAULT 0,
  attendee_count_inferred INTEGER NOT NULL DEFAULT 0,
  calendar_intent_type TEXT NOT NULL DEFAULT 'unknown',
  confirmation_state TEXT NOT NULL DEFAULT 'unknown',
  availability_semantics TEXT,
  semantic_matches JSONB NOT NULL DEFAULT '[]'::jsonb,
  inferred_persons JSONB NOT NULL DEFAULT '[]'::jsonb,
  inferred_companies JSONB NOT NULL DEFAULT '[]'::jsonb,
  inferred_topics JSONB NOT NULL DEFAULT '[]'::jsonb,
  inferred_project_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  preparation_signals JSONB NOT NULL DEFAULT '{}'::jsonb,
  preparation_status TEXT NOT NULL DEFAULT 'unknown',
  importance_score NUMERIC NOT NULL DEFAULT 0,
  urgency_score NUMERIC NOT NULL DEFAULT 0,
  preparation_score NUMERIC NOT NULL DEFAULT 0,
  confidence_score NUMERIC NOT NULL DEFAULT 0,
  missing_data_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  ambiguity_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
  summary_for_agent TEXT,
  agentic_summary TEXT,
  agentic_reasoning_hints JSONB NOT NULL DEFAULT '[]'::jsonb,
  agentic_risk_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  agentic_required_checks JSONB NOT NULL DEFAULT '[]'::jsonb,
  detail_required BOOLEAN NOT NULL DEFAULT FALSE,
  detail_reason TEXT,
  safe_to_answer_from_overview BOOLEAN NOT NULL DEFAULT FALSE,
  recommended_next_tool_calls JSONB NOT NULL DEFAULT '[]'::jsonb,
  refresh_policy TEXT NOT NULL DEFAULT 'monthly',
  semantic_method TEXT NOT NULL DEFAULT 'deterministic_v2',
  model_id TEXT,
  model_provider TEXT,
  source_hash TEXT NOT NULL,
  dependency_hash TEXT,
  last_deep_enriched_at TIMESTAMPTZ,
  prepared_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, user_id, series_key)
);

CREATE TABLE IF NOT EXISTS calendar_enrichment_run (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  scope TEXT NOT NULL,
  status TEXT NOT NULL,
  requested_by TEXT NOT NULL DEFAULT 'manual',
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  duration_ms INTEGER,
  processed_events INTEGER NOT NULL DEFAULT 0,
  processed_series INTEGER NOT NULL DEFAULT 0,
  inherited_occurrences INTEGER NOT NULL DEFAULT 0,
  shallow_noise_rows INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  error_json JSONB,
  summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE prepared_schedule_brief
  ADD COLUMN IF NOT EXISTS series_brief_id UUID REFERENCES prepared_calendar_series_brief(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS series_key TEXT,
  ADD COLUMN IF NOT EXISTS semantic_source TEXT NOT NULL DEFAULT 'event',
  ADD COLUMN IF NOT EXISTS semantic_inherited BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS series_refresh_state TEXT,
  ADD COLUMN IF NOT EXISTS display_policy TEXT NOT NULL DEFAULT 'show';

ALTER TABLE calendar_settings
  ADD COLUMN IF NOT EXISTS recurring_series_refresh_policy TEXT NOT NULL DEFAULT 'monthly',
  ADD COLUMN IF NOT EXISTS model_backed_calendar_enrichment_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS calendar_enrichment_model TEXT,
  ADD COLUMN IF NOT EXISTS subscription_noise_shallow_enabled BOOLEAN NOT NULL DEFAULT TRUE;

CREATE INDEX IF NOT EXISTS idx_prepared_calendar_series_scope
  ON prepared_calendar_series_brief (tenant_id, user_id, series_key);

CREATE INDEX IF NOT EXISTS idx_prepared_calendar_series_freshness
  ON prepared_calendar_series_brief (tenant_id, user_id, expires_at, updated_at);

CREATE INDEX IF NOT EXISTS idx_prepared_schedule_brief_series
  ON prepared_schedule_brief (tenant_id, user_id, series_key, semantic_source);

CREATE INDEX IF NOT EXISTS idx_prepared_schedule_brief_display_policy
  ON prepared_schedule_brief (tenant_id, user_id, display_policy, start_at ASC);

CREATE INDEX IF NOT EXISTS idx_calendar_enrichment_run_user
  ON calendar_enrichment_run (tenant_id, user_id, started_at DESC);

DO $$
BEGIN
  ALTER TABLE prepared_schedule_brief DROP CONSTRAINT IF EXISTS chk_prepared_schedule_calendar_intent_type;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_prepared_schedule_calendar_intent_type'
      AND conrelid = 'prepared_schedule_brief'::regclass
  ) THEN
    ALTER TABLE prepared_schedule_brief
      ADD CONSTRAINT chk_prepared_schedule_calendar_intent_type
      CHECK (calendar_intent_type IN ('confirmed_meeting', 'tentative_meeting', 'scheduling_option', 'personal_block', 'travel_block', 'focus_block', 'deadline', 'reminder', 'holiday_or_calendar_marker', 'unknown'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_prepared_schedule_semantic_source'
      AND conrelid = 'prepared_schedule_brief'::regclass
  ) THEN
    ALTER TABLE prepared_schedule_brief
      ADD CONSTRAINT chk_prepared_schedule_semantic_source
      CHECK (semantic_source IN ('event', 'series', 'subscription_noise'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_prepared_schedule_series_refresh_state'
      AND conrelid = 'prepared_schedule_brief'::regclass
  ) THEN
    ALTER TABLE prepared_schedule_brief
      ADD CONSTRAINT chk_prepared_schedule_series_refresh_state
      CHECK (series_refresh_state IS NULL OR series_refresh_state IN ('fresh', 'stale', 'missing'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_prepared_schedule_display_policy'
      AND conrelid = 'prepared_schedule_brief'::regclass
  ) THEN
    ALTER TABLE prepared_schedule_brief
      ADD CONSTRAINT chk_prepared_schedule_display_policy
      CHECK (display_policy IN ('show', 'show_if_user_asks_complete_schedule', 'omit_from_preparation', 'omit'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_prepared_calendar_series_key_source'
      AND conrelid = 'prepared_calendar_series_brief'::regclass
  ) THEN
    ALTER TABLE prepared_calendar_series_brief
      ADD CONSTRAINT chk_prepared_calendar_series_key_source
      CHECK (series_key_source IN ('series_master_source_object_id', 'ical_uid', 'provider_recurrence_identity', 'source_object_id_fallback'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_prepared_calendar_series_refresh_policy'
      AND conrelid = 'prepared_calendar_series_brief'::regclass
  ) THEN
    ALTER TABLE prepared_calendar_series_brief
      ADD CONSTRAINT chk_prepared_calendar_series_refresh_policy
      CHECK (refresh_policy IN ('manual', 'monthly', 'quarterly', 'yearly', 'on_change'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_calendar_enrichment_run_scope'
      AND conrelid = 'calendar_enrichment_run'::regclass
  ) THEN
    ALTER TABLE calendar_enrichment_run
      ADD CONSTRAINT chk_calendar_enrichment_run_scope
      CHECK (scope IN ('all_future', 'recurring_series', 'stale', 'subscription_noise'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_calendar_enrichment_run_status'
      AND conrelid = 'calendar_enrichment_run'::regclass
  ) THEN
    ALTER TABLE calendar_enrichment_run
      ADD CONSTRAINT chk_calendar_enrichment_run_status
      CHECK (status IN ('running', 'completed', 'failed', 'cancelled'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_calendar_settings_recurring_series_refresh_policy'
      AND conrelid = 'calendar_settings'::regclass
  ) THEN
    ALTER TABLE calendar_settings
      ADD CONSTRAINT chk_calendar_settings_recurring_series_refresh_policy
      CHECK (recurring_series_refresh_policy IN ('manual', 'monthly', 'quarterly', 'yearly', 'on_change'));
  END IF;
END $$;
`

export const down = `
ALTER TABLE calendar_settings DROP CONSTRAINT IF EXISTS chk_calendar_settings_recurring_series_refresh_policy;
ALTER TABLE calendar_enrichment_run DROP CONSTRAINT IF EXISTS chk_calendar_enrichment_run_status;
ALTER TABLE calendar_enrichment_run DROP CONSTRAINT IF EXISTS chk_calendar_enrichment_run_scope;
ALTER TABLE prepared_calendar_series_brief DROP CONSTRAINT IF EXISTS chk_prepared_calendar_series_refresh_policy;
ALTER TABLE prepared_calendar_series_brief DROP CONSTRAINT IF EXISTS chk_prepared_calendar_series_key_source;
ALTER TABLE prepared_schedule_brief DROP CONSTRAINT IF EXISTS chk_prepared_schedule_display_policy;
ALTER TABLE prepared_schedule_brief DROP CONSTRAINT IF EXISTS chk_prepared_schedule_series_refresh_state;
ALTER TABLE prepared_schedule_brief DROP CONSTRAINT IF EXISTS chk_prepared_schedule_semantic_source;
ALTER TABLE prepared_schedule_brief DROP CONSTRAINT IF EXISTS chk_prepared_schedule_calendar_intent_type;

ALTER TABLE prepared_schedule_brief
  ADD CONSTRAINT chk_prepared_schedule_calendar_intent_type
  CHECK (calendar_intent_type IN ('confirmed_meeting', 'tentative_meeting', 'scheduling_option', 'personal_block', 'travel_block', 'focus_block', 'deadline', 'reminder', 'unknown'));

DROP INDEX IF EXISTS idx_calendar_enrichment_run_user;
DROP INDEX IF EXISTS idx_prepared_schedule_brief_display_policy;
DROP INDEX IF EXISTS idx_prepared_schedule_brief_series;
DROP INDEX IF EXISTS idx_prepared_calendar_series_freshness;
DROP INDEX IF EXISTS idx_prepared_calendar_series_scope;

ALTER TABLE calendar_settings
  DROP COLUMN IF EXISTS subscription_noise_shallow_enabled,
  DROP COLUMN IF EXISTS calendar_enrichment_model,
  DROP COLUMN IF EXISTS model_backed_calendar_enrichment_enabled,
  DROP COLUMN IF EXISTS recurring_series_refresh_policy;

ALTER TABLE prepared_schedule_brief
  DROP COLUMN IF EXISTS display_policy,
  DROP COLUMN IF EXISTS series_refresh_state,
  DROP COLUMN IF EXISTS semantic_inherited,
  DROP COLUMN IF EXISTS semantic_source,
  DROP COLUMN IF EXISTS series_key,
  DROP COLUMN IF EXISTS series_brief_id;

DROP TABLE IF EXISTS calendar_enrichment_run;
DROP TABLE IF EXISTS prepared_calendar_series_brief;
`
