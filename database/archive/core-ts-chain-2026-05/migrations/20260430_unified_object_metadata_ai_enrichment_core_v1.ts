/**
 * Unified Object Metadata and AI Enrichment Core v1.
 *
 * Adds an additive, source-owned prepared metadata layer. This is intentionally
 * separate from activity intelligence scores and from ai_knowledge_record.
 */

export const up = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS object_ref (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  workspace_id UUID,
  object_type TEXT NOT NULL,
  object_id UUID NOT NULL,

  source_kind TEXT NOT NULL DEFAULT 'unknown',
  source_provider TEXT,
  source_external_id TEXT,
  source_account_id UUID,

  owner_user_id UUID,
  creator_user_id UUID,
  active_hat_id UUID REFERENCES hats(id) ON DELETE SET NULL,

  source_hash TEXT NOT NULL,
  source_version INTEGER NOT NULL DEFAULT 1,

  visibility_scope TEXT NOT NULL DEFAULT 'tenant',
  privacy_flags JSONB NOT NULL DEFAULT '{}'::jsonb,
  no_ai_usage BOOLEAN NOT NULL DEFAULT FALSE,

  ai_enrichment_state TEXT NOT NULL DEFAULT 'pending',
  last_enriched_at TIMESTAMPTZ,
  next_enrichment_after TIMESTAMPTZ,
  enrichment_error JSONB,

  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  UNIQUE (tenant_id, object_type, object_id),
  CONSTRAINT object_ref_source_kind_check CHECK (
    source_kind IN (
      'user_created',
      'provider_synced',
      'system_created',
      'agent_created',
      'imported',
      'unknown'
    )
  ),
  CONSTRAINT object_ref_ai_enrichment_state_check CHECK (
    ai_enrichment_state IN (
      'pending',
      'processing',
      'completed',
      'partial',
      'blocked_by_policy',
      'failed',
      'stale'
    )
  ),
  CONSTRAINT object_ref_privacy_flags_object CHECK (jsonb_typeof(privacy_flags) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_object_ref_tenant_type_object
  ON object_ref (tenant_id, object_type, object_id);
CREATE INDEX IF NOT EXISTS idx_object_ref_state_due
  ON object_ref (tenant_id, ai_enrichment_state, next_enrichment_after)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_object_ref_source_external
  ON object_ref (tenant_id, source_provider, source_external_id)
  WHERE source_external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_object_ref_hat
  ON object_ref (tenant_id, active_hat_id)
  WHERE active_hat_id IS NOT NULL AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS object_enrichment_recipe (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recipe_key TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  prompt_layer TEXT NOT NULL,
  object_types TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  default_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  feature_flag TEXT,
  model_profile_key TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  description TEXT,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT object_enrichment_recipe_prompt_layer_check CHECK (
    prompt_layer IN ('deterministic', 'light_llm', 'agentic')
  ),
  CONSTRAINT object_enrichment_recipe_config_object CHECK (jsonb_typeof(config) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_object_enrichment_recipe_layer
  ON object_enrichment_recipe (prompt_layer, is_active);

CREATE TABLE IF NOT EXISTS object_enrichment_job (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  workspace_id UUID,
  object_ref_id UUID NOT NULL REFERENCES object_ref(id) ON DELETE CASCADE,
  recipe_id UUID REFERENCES object_enrichment_recipe(id) ON DELETE SET NULL,

  job_kind TEXT NOT NULL DEFAULT 'incremental',
  status TEXT NOT NULL DEFAULT 'pending',
  skip_reason TEXT,
  priority INTEGER NOT NULL DEFAULT 100,
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  run_after TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_owner TEXT,
  lease_until TIMESTAMPTZ,

  input_hash TEXT NOT NULL,
  prompt_version TEXT,
  model_profile_key TEXT,
  cost_units NUMERIC NOT NULL DEFAULT 0,
  token_usage JSONB NOT NULL DEFAULT '{}'::jsonb,
  output_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  error JSONB,

  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT object_enrichment_job_kind_check CHECK (
    job_kind IN ('initial', 'incremental', 'refresh', 'backfill', 'rebuild')
  ),
  CONSTRAINT object_enrichment_job_status_check CHECK (
    status IN ('pending', 'running', 'completed', 'failed', 'skipped', 'cancelled')
  ),
  CONSTRAINT object_enrichment_job_token_usage_object CHECK (jsonb_typeof(token_usage) = 'object'),
  CONSTRAINT object_enrichment_job_output_summary_object CHECK (jsonb_typeof(output_summary) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_object_enrichment_job_due
  ON object_enrichment_job (status, priority ASC, run_after ASC)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_object_enrichment_job_object
  ON object_enrichment_job (tenant_id, object_ref_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_object_enrichment_job_status
  ON object_enrichment_job (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_object_enrichment_job_lease
  ON object_enrichment_job (lease_until)
  WHERE status = 'running';

CREATE TABLE IF NOT EXISTS prepared_object_metadata (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  workspace_id UUID,
  object_ref_id UUID NOT NULL REFERENCES object_ref(id) ON DELETE CASCADE,
  object_type TEXT NOT NULL,
  object_id UUID NOT NULL,

  metadata_version INTEGER NOT NULL DEFAULT 1,
  source_hash TEXT NOT NULL,
  processing_status TEXT NOT NULL DEFAULT 'partial',
  enrichment_level TEXT NOT NULL DEFAULT 'deterministic',

  title TEXT,
  short_summary TEXT,
  agentic_summary TEXT,
  semantic_type TEXT,
  intent_level TEXT NOT NULL DEFAULT 'unknown',
  urgency_level TEXT NOT NULL DEFAULT 'unknown',
  importance_level TEXT NOT NULL DEFAULT 'unknown',

  extracted_people JSONB NOT NULL DEFAULT '[]'::jsonb,
  extracted_companies JSONB NOT NULL DEFAULT '[]'::jsonb,
  extracted_topics JSONB NOT NULL DEFAULT '[]'::jsonb,
  extracted_dates JSONB NOT NULL DEFAULT '[]'::jsonb,
  extracted_locations JSONB NOT NULL DEFAULT '[]'::jsonb,

  missing_context_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  ambiguity_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  risk_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  recommended_next_tool_calls JSONB NOT NULL DEFAULT '[]'::jsonb,
  agentic_reasoning_hints JSONB NOT NULL DEFAULT '[]'::jsonb,

  confidence_score NUMERIC NOT NULL DEFAULT 0,
  detail_required BOOLEAN NOT NULL DEFAULT FALSE,
  detail_reason TEXT,
  safe_to_answer_from_overview BOOLEAN NOT NULL DEFAULT FALSE,
  full_enrichment_eligible BOOLEAN NOT NULL DEFAULT FALSE,

  evidence_count INTEGER NOT NULL DEFAULT 0,
  relation_candidate_count INTEGER NOT NULL DEFAULT 0,
  memory_candidate_count INTEGER NOT NULL DEFAULT 0,

  prepared_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  UNIQUE (tenant_id, object_ref_id),
  CONSTRAINT prepared_object_metadata_processing_status_check CHECK (
    processing_status IN ('partial', 'completed', 'failed', 'blocked_by_policy', 'stale')
  ),
  CONSTRAINT prepared_object_metadata_enrichment_level_check CHECK (
    enrichment_level IN ('deterministic', 'light_llm', 'agentic')
  ),
  CONSTRAINT prepared_object_metadata_intent_level_check CHECK (
    intent_level IN ('low', 'medium', 'high', 'unknown')
  ),
  CONSTRAINT prepared_object_metadata_urgency_level_check CHECK (
    urgency_level IN ('low', 'medium', 'high', 'unknown')
  ),
  CONSTRAINT prepared_object_metadata_importance_level_check CHECK (
    importance_level IN ('low', 'medium', 'high', 'unknown')
  ),
  CONSTRAINT prepared_object_metadata_people_array CHECK (jsonb_typeof(extracted_people) = 'array'),
  CONSTRAINT prepared_object_metadata_companies_array CHECK (jsonb_typeof(extracted_companies) = 'array'),
  CONSTRAINT prepared_object_metadata_topics_array CHECK (jsonb_typeof(extracted_topics) = 'array'),
  CONSTRAINT prepared_object_metadata_dates_array CHECK (jsonb_typeof(extracted_dates) = 'array'),
  CONSTRAINT prepared_object_metadata_locations_array CHECK (jsonb_typeof(extracted_locations) = 'array'),
  CONSTRAINT prepared_object_metadata_missing_flags_array CHECK (jsonb_typeof(missing_context_flags) = 'array'),
  CONSTRAINT prepared_object_metadata_ambiguity_flags_array CHECK (jsonb_typeof(ambiguity_flags) = 'array'),
  CONSTRAINT prepared_object_metadata_risk_flags_array CHECK (jsonb_typeof(risk_flags) = 'array'),
  CONSTRAINT prepared_object_metadata_tools_array CHECK (jsonb_typeof(recommended_next_tool_calls) = 'array'),
  CONSTRAINT prepared_object_metadata_hints_array CHECK (jsonb_typeof(agentic_reasoning_hints) = 'array')
);

CREATE INDEX IF NOT EXISTS idx_prepared_object_metadata_object
  ON prepared_object_metadata (tenant_id, object_type, object_id);
CREATE INDEX IF NOT EXISTS idx_prepared_object_metadata_due
  ON prepared_object_metadata (tenant_id, expires_at)
  WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_prepared_object_metadata_eligible
  ON prepared_object_metadata (tenant_id, full_enrichment_eligible, detail_required);

CREATE TABLE IF NOT EXISTS prepared_object_question (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  object_ref_id UUID NOT NULL REFERENCES object_ref(id) ON DELETE CASCADE,
  question_text TEXT NOT NULL,
  question_type TEXT NOT NULL DEFAULT 'unknown',
  answer_status TEXT NOT NULL DEFAULT 'unanswered',
  confidence_score NUMERIC NOT NULL DEFAULT 0,
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT prepared_object_question_evidence_object CHECK (jsonb_typeof(evidence) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_prepared_object_question_object
  ON prepared_object_question (tenant_id, object_ref_id, answer_status);

CREATE TABLE IF NOT EXISTS prepared_object_evidence (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  object_ref_id UUID NOT NULL REFERENCES object_ref(id) ON DELETE CASCADE,
  evidence_type TEXT NOT NULL,
  source_field TEXT,
  source_ref TEXT,
  excerpt TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  confidence_score NUMERIC NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT prepared_object_evidence_payload_object CHECK (jsonb_typeof(payload) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_prepared_object_evidence_object
  ON prepared_object_evidence (tenant_id, object_ref_id, evidence_type);

CREATE TABLE IF NOT EXISTS prepared_object_item (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  object_ref_id UUID NOT NULL REFERENCES object_ref(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL,
  item_status TEXT NOT NULL DEFAULT 'open',
  label TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  confidence_score NUMERIC NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT prepared_object_item_payload_object CHECK (jsonb_typeof(payload) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_prepared_object_item_object
  ON prepared_object_item (tenant_id, object_ref_id, item_type, item_status);

CREATE TABLE IF NOT EXISTS prepared_object_dependency (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  object_ref_id UUID NOT NULL REFERENCES object_ref(id) ON DELETE CASCADE,
  depends_on_object_ref_id UUID REFERENCES object_ref(id) ON DELETE SET NULL,
  dependency_type TEXT NOT NULL DEFAULT 'unknown',
  label TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  confidence_score NUMERIC NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT prepared_object_dependency_evidence_object CHECK (jsonb_typeof(evidence) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_prepared_object_dependency_object
  ON prepared_object_dependency (tenant_id, object_ref_id, status);
CREATE INDEX IF NOT EXISTS idx_prepared_object_dependency_target
  ON prepared_object_dependency (tenant_id, depends_on_object_ref_id)
  WHERE depends_on_object_ref_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS prepared_object_relation_candidate (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  source_object_ref_id UUID NOT NULL REFERENCES object_ref(id) ON DELETE CASCADE,
  target_object_ref_id UUID REFERENCES object_ref(id) ON DELETE SET NULL,
  target_object_type TEXT,
  target_object_id UUID,
  relation_type TEXT NOT NULL,
  relation_label TEXT NOT NULL,
  confidence_score NUMERIC NOT NULL DEFAULT 0,
  candidate_status TEXT NOT NULL DEFAULT 'pending',
  candidate_source TEXT NOT NULL DEFAULT 'system_rule',
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  promoted_relationship_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT prepared_object_relation_candidate_status_check CHECK (
    candidate_status IN ('pending', 'accepted', 'rejected', 'promoted', 'stale')
  ),
  CONSTRAINT prepared_object_relation_candidate_source_check CHECK (
    candidate_source IN ('system_rule', 'sara_inferred', 'manual_admin', 'user_explicit')
  ),
  CONSTRAINT prepared_object_relation_candidate_evidence_object CHECK (jsonb_typeof(evidence) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_prepared_object_relation_candidate_source
  ON prepared_object_relation_candidate (tenant_id, source_object_ref_id, candidate_status);
CREATE INDEX IF NOT EXISTS idx_prepared_object_relation_candidate_target
  ON prepared_object_relation_candidate (tenant_id, target_object_ref_id)
  WHERE target_object_ref_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS prepared_memory_candidate (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  object_ref_id UUID NOT NULL REFERENCES object_ref(id) ON DELETE CASCADE,
  memory_type TEXT NOT NULL,
  memory_text TEXT NOT NULL,
  confidence_score NUMERIC NOT NULL DEFAULT 0,
  candidate_status TEXT NOT NULL DEFAULT 'pending',
  candidate_source TEXT NOT NULL DEFAULT 'sara_inferred',
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  ai_knowledge_record_id UUID REFERENCES ai_knowledge_record(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT prepared_memory_candidate_status_check CHECK (
    candidate_status IN ('pending', 'accepted', 'rejected', 'promoted', 'stale')
  ),
  CONSTRAINT prepared_memory_candidate_source_check CHECK (
    candidate_source IN ('system_rule', 'sara_inferred', 'manual_admin', 'user_explicit')
  ),
  CONSTRAINT prepared_memory_candidate_evidence_object CHECK (jsonb_typeof(evidence) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_prepared_memory_candidate_object
  ON prepared_memory_candidate (tenant_id, object_ref_id, candidate_status);
CREATE INDEX IF NOT EXISTS idx_prepared_memory_candidate_record
  ON prepared_memory_candidate (tenant_id, ai_knowledge_record_id)
  WHERE ai_knowledge_record_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS prepared_object_projection (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  workspace_id UUID,
  object_ref_id UUID NOT NULL REFERENCES object_ref(id) ON DELETE CASCADE,
  projection_key TEXT NOT NULL,
  projection_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  UNIQUE (tenant_id, object_ref_id, projection_key),
  CONSTRAINT prepared_object_projection_status_check CHECK (
    status IN ('active', 'stale', 'disabled')
  ),
  CONSTRAINT prepared_object_projection_payload_object CHECK (jsonb_typeof(projection_payload) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_prepared_object_projection_key
  ON prepared_object_projection (tenant_id, projection_key, status);

INSERT INTO object_enrichment_recipe (
  recipe_key,
  label,
  prompt_layer,
  object_types,
  default_enabled,
  feature_flag,
  model_profile_key,
  version,
  description,
  config
) VALUES
  (
    'deterministic.object_ref_v1',
    'Deterministic object reference registration',
    'deterministic',
    ARRAY['task','note','contact','company','initiative','initiative_goal','initiative_deliverable','ai_proposal','agent_todo','calendar_event','email_message','email_thread','asset']::TEXT[],
    TRUE,
    'PREPARED_OBJECTS_DETERMINISTIC_ENABLED',
    NULL,
    1,
    'Registers canonical object refs and cheap metadata without LLM calls.',
    '{"prompt_1_default_exclusions":["task","note","contact","company","initiative","initiative_goal","initiative_deliverable","ai_proposal","agent_todo","calendar_event"]}'::jsonb
  ),
  (
    'light_llm.object_prepare_v1',
    'Light LLM object preparation',
    'light_llm',
    ARRAY['task','note','contact','company','initiative','initiative_goal','initiative_deliverable','ai_proposal','agent_todo','calendar_event','email_message','email_thread','asset']::TEXT[],
    TRUE,
    'PREPARED_OBJECTS_LIGHT_LLM_ENABLED',
    'default',
    1,
    'Enriches high-intent objects with semantic summaries, questions, evidence, and candidates.',
    '{"skip_if_feature_disabled":true}'::jsonb
  ),
  (
    'agentic.deep_object_review_v1',
    'Agentic deep object review',
    'agentic',
    ARRAY['task','note','contact','company','initiative','initiative_goal','initiative_deliverable','ai_proposal','agent_todo','calendar_event','email_message','email_thread','asset']::TEXT[],
    FALSE,
    'PREPARED_OBJECTS_AGENTIC_ENABLED',
    'deep',
    1,
    'Optional expensive review for selected objects only.',
    '{"manual_or_policy_selected_only":true}'::jsonb
  )
ON CONFLICT (recipe_key) DO UPDATE SET
  label = EXCLUDED.label,
  prompt_layer = EXCLUDED.prompt_layer,
  object_types = EXCLUDED.object_types,
  default_enabled = EXCLUDED.default_enabled,
  feature_flag = EXCLUDED.feature_flag,
  model_profile_key = EXCLUDED.model_profile_key,
  version = EXCLUDED.version,
  description = EXCLUDED.description,
  config = EXCLUDED.config,
  is_active = TRUE,
  updated_at = NOW();

DO $$
DECLARE
  constraint_name TEXT;
BEGIN
  FOR constraint_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'pipeline_run'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%lane%'
  LOOP
    EXECUTE format('ALTER TABLE pipeline_run DROP CONSTRAINT IF EXISTS %I', constraint_name);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'pipeline_run_lane_check'
  ) THEN
    ALTER TABLE pipeline_run ADD CONSTRAINT pipeline_run_lane_check
      CHECK (lane IN (
        'connector.fetch',
        'email.spam_scan',
        'email.gate',
        'email.enrich',
        'feed.materialize',
        'activity.aggregate',
        'object.enrich'
      ));
  END IF;
END $$;
`

export const down = `
ALTER TABLE pipeline_run DROP CONSTRAINT IF EXISTS pipeline_run_lane_check;
ALTER TABLE pipeline_run ADD CONSTRAINT pipeline_run_lane_check
  CHECK (lane IN (
    'connector.fetch',
    'email.spam_scan',
    'email.gate',
    'email.enrich',
    'feed.materialize',
    'activity.aggregate'
  ));

DROP TABLE IF EXISTS prepared_object_projection;
DROP TABLE IF EXISTS prepared_memory_candidate;
DROP TABLE IF EXISTS prepared_object_relation_candidate;
DROP TABLE IF EXISTS prepared_object_dependency;
DROP TABLE IF EXISTS prepared_object_item;
DROP TABLE IF EXISTS prepared_object_evidence;
DROP TABLE IF EXISTS prepared_object_question;
DROP TABLE IF EXISTS prepared_object_metadata;
DROP TABLE IF EXISTS object_enrichment_job;
DROP TABLE IF EXISTS object_enrichment_recipe;
DROP TABLE IF EXISTS object_ref;
`
