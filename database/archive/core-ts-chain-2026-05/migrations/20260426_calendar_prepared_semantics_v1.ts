export const up = `
CREATE TABLE IF NOT EXISTS user_semantic_vocabulary (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID,
  term TEXT NOT NULL,
  normalized_meaning TEXT NOT NULL,
  applies_to TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  semantic_type TEXT NOT NULL,
  examples JSONB NOT NULL DEFAULT '[]'::jsonb,
  negative_examples JSONB NOT NULL DEFAULT '[]'::jsonb,
  confidence NUMERIC NOT NULL DEFAULT 1.0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS semantic_interpretation_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID,
  source_type TEXT NOT NULL,
  source_id UUID NOT NULL,
  term TEXT NOT NULL,
  semantic_type TEXT NOT NULL,
  interpreted_as TEXT NOT NULL,
  confidence NUMERIC NOT NULL,
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  model_or_method TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS source_entity_link (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL,
  source_id UUID NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id UUID,
  label TEXT NOT NULL,
  match_source TEXT NOT NULL,
  confidence NUMERIC NOT NULL,
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS source_topic_link (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL,
  source_id UUID NOT NULL,
  topic_key TEXT NOT NULL,
  topic_label TEXT NOT NULL,
  confidence NUMERIC NOT NULL,
  match_source TEXT NOT NULL,
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS topic_cohort_pack (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  topic_key TEXT NOT NULL,
  label TEXT NOT NULL,
  aliases JSONB NOT NULL DEFAULT '[]'::jsonb,
  related_entity_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  strategic_priority TEXT NOT NULL DEFAULT 'normal',
  current_context_summary TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, topic_key)
);

ALTER TABLE prepared_schedule_brief
  ADD COLUMN IF NOT EXISTS attendee_source_state TEXT NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS attendee_count_source INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS attendee_count_inferred INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS calendar_intent_type TEXT NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS confirmation_state TEXT NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS availability_semantics TEXT,
  ADD COLUMN IF NOT EXISTS semantic_matches JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS inferred_persons JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS inferred_companies JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS inferred_topics JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS inferred_project_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS preparation_signals JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS preparation_status TEXT NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS importance_score NUMERIC NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS urgency_score NUMERIC NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS preparation_score NUMERIC NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS confidence_score NUMERIC NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS missing_data_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS ambiguity_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS summary_for_agent TEXT,
  ADD COLUMN IF NOT EXISTS agentic_summary TEXT,
  ADD COLUMN IF NOT EXISTS agentic_reasoning_hints JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS agentic_risk_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS agentic_required_checks JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS detail_required BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS detail_reason TEXT,
  ADD COLUMN IF NOT EXISTS safe_to_answer_from_overview BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS recommended_next_tool_calls JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS prepared_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_user_semantic_vocabulary_scope
  ON user_semantic_vocabulary (tenant_id, user_id, is_active);

CREATE INDEX IF NOT EXISTS idx_semantic_interpretation_log_source
  ON semantic_interpretation_log (tenant_id, source_type, source_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_source_entity_link_source
  ON source_entity_link (tenant_id, source_type, source_id);

CREATE INDEX IF NOT EXISTS idx_source_entity_link_entity
  ON source_entity_link (tenant_id, entity_type, entity_id);

CREATE INDEX IF NOT EXISTS idx_source_entity_link_label
  ON source_entity_link (tenant_id, label);

CREATE INDEX IF NOT EXISTS idx_source_topic_link_source
  ON source_topic_link (tenant_id, source_type, source_id);

CREATE INDEX IF NOT EXISTS idx_source_topic_link_topic
  ON source_topic_link (tenant_id, topic_key);

CREATE INDEX IF NOT EXISTS idx_topic_cohort_pack_active
  ON topic_cohort_pack (tenant_id, active, strategic_priority);

CREATE INDEX IF NOT EXISTS idx_prepared_schedule_brief_semantic_flags
  ON prepared_schedule_brief (tenant_id, user_id, detail_required, start_at ASC);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_prepared_schedule_attendee_source_state'
      AND conrelid = 'prepared_schedule_brief'::regclass
  ) THEN
    ALTER TABLE prepared_schedule_brief
      ADD CONSTRAINT chk_prepared_schedule_attendee_source_state
      CHECK (attendee_source_state IN ('present', 'empty', 'not_supported', 'unknown'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_prepared_schedule_calendar_intent_type'
      AND conrelid = 'prepared_schedule_brief'::regclass
  ) THEN
    ALTER TABLE prepared_schedule_brief
      ADD CONSTRAINT chk_prepared_schedule_calendar_intent_type
      CHECK (calendar_intent_type IN ('confirmed_meeting', 'tentative_meeting', 'scheduling_option', 'personal_block', 'travel_block', 'focus_block', 'deadline', 'reminder', 'unknown'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_prepared_schedule_confirmation_state'
      AND conrelid = 'prepared_schedule_brief'::regclass
  ) THEN
    ALTER TABLE prepared_schedule_brief
      ADD CONSTRAINT chk_prepared_schedule_confirmation_state
      CHECK (confirmation_state IN ('confirmed', 'tentative', 'proposed', 'unconfirmed', 'cancelled', 'unknown'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_prepared_schedule_availability_semantics'
      AND conrelid = 'prepared_schedule_brief'::regclass
  ) THEN
    ALTER TABLE prepared_schedule_brief
      ADD CONSTRAINT chk_prepared_schedule_availability_semantics
      CHECK (availability_semantics IS NULL OR availability_semantics IN ('reserved_slot', 'busy', 'free', 'optional', 'out_of_office', 'unknown'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_prepared_schedule_preparation_status'
      AND conrelid = 'prepared_schedule_brief'::regclass
  ) THEN
    ALTER TABLE prepared_schedule_brief
      ADD CONSTRAINT chk_prepared_schedule_preparation_status
      CHECK (preparation_status IN ('ready', 'weak', 'missing', 'unknown'));
  END IF;
END $$;
`

export const down = `
ALTER TABLE prepared_schedule_brief DROP CONSTRAINT IF EXISTS chk_prepared_schedule_preparation_status;
ALTER TABLE prepared_schedule_brief DROP CONSTRAINT IF EXISTS chk_prepared_schedule_availability_semantics;
ALTER TABLE prepared_schedule_brief DROP CONSTRAINT IF EXISTS chk_prepared_schedule_confirmation_state;
ALTER TABLE prepared_schedule_brief DROP CONSTRAINT IF EXISTS chk_prepared_schedule_calendar_intent_type;
ALTER TABLE prepared_schedule_brief DROP CONSTRAINT IF EXISTS chk_prepared_schedule_attendee_source_state;

DROP INDEX IF EXISTS idx_prepared_schedule_brief_semantic_flags;
DROP INDEX IF EXISTS idx_topic_cohort_pack_active;
DROP INDEX IF EXISTS idx_source_topic_link_topic;
DROP INDEX IF EXISTS idx_source_topic_link_source;
DROP INDEX IF EXISTS idx_source_entity_link_label;
DROP INDEX IF EXISTS idx_source_entity_link_entity;
DROP INDEX IF EXISTS idx_source_entity_link_source;
DROP INDEX IF EXISTS idx_semantic_interpretation_log_source;
DROP INDEX IF EXISTS idx_user_semantic_vocabulary_scope;

ALTER TABLE prepared_schedule_brief
  DROP COLUMN IF EXISTS expires_at,
  DROP COLUMN IF EXISTS prepared_at,
  DROP COLUMN IF EXISTS recommended_next_tool_calls,
  DROP COLUMN IF EXISTS safe_to_answer_from_overview,
  DROP COLUMN IF EXISTS detail_reason,
  DROP COLUMN IF EXISTS detail_required,
  DROP COLUMN IF EXISTS agentic_required_checks,
  DROP COLUMN IF EXISTS agentic_risk_flags,
  DROP COLUMN IF EXISTS agentic_reasoning_hints,
  DROP COLUMN IF EXISTS agentic_summary,
  DROP COLUMN IF EXISTS summary_for_agent,
  DROP COLUMN IF EXISTS evidence,
  DROP COLUMN IF EXISTS ambiguity_flags,
  DROP COLUMN IF EXISTS missing_data_flags,
  DROP COLUMN IF EXISTS confidence_score,
  DROP COLUMN IF EXISTS preparation_score,
  DROP COLUMN IF EXISTS urgency_score,
  DROP COLUMN IF EXISTS importance_score,
  DROP COLUMN IF EXISTS preparation_status,
  DROP COLUMN IF EXISTS preparation_signals,
  DROP COLUMN IF EXISTS inferred_project_refs,
  DROP COLUMN IF EXISTS inferred_topics,
  DROP COLUMN IF EXISTS inferred_companies,
  DROP COLUMN IF EXISTS inferred_persons,
  DROP COLUMN IF EXISTS semantic_matches,
  DROP COLUMN IF EXISTS availability_semantics,
  DROP COLUMN IF EXISTS confirmation_state,
  DROP COLUMN IF EXISTS calendar_intent_type,
  DROP COLUMN IF EXISTS attendee_count_inferred,
  DROP COLUMN IF EXISTS attendee_count_source,
  DROP COLUMN IF EXISTS attendee_source_state;

DROP TABLE IF EXISTS topic_cohort_pack;
DROP TABLE IF EXISTS source_topic_link;
DROP TABLE IF EXISTS source_entity_link;
DROP TABLE IF EXISTS semantic_interpretation_log;
DROP TABLE IF EXISTS user_semantic_vocabulary;
`
