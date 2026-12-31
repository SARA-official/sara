/**
 * Migration: Evidence dossier artifact store v1
 *
 * Adds tenant-scoped, durable research artifacts for audit-grade evidence
 * dossiers. Canonical source records remain authoritative; dossier rows retain
 * bounded conclusions, source references, coverage, and reproduction metadata.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
CREATE TABLE IF NOT EXISTS public.evidence_dossier (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  requested_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  workplanner_run_id UUID NULL,
  generated_from_dossier_id UUID NULL,
  dossier_key TEXT NOT NULL,
  dossier_version TEXT NOT NULL,
  case_type TEXT NOT NULL,
  goal TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  budget_profile TEXT NOT NULL DEFAULT 'forensic',
  trust_score DOUBLE PRECISION NULL,
  freshness_status TEXT NOT NULL DEFAULT 'unknown',
  contradiction_status TEXT NOT NULL DEFAULT 'unknown',
  summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  coverage_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  coverage_limits_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  trust_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  freshness_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  contradiction_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  generation_metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  recommended_next_actions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  started_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT evidence_dossier_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT evidence_dossier_key_unique UNIQUE (tenant_id, dossier_key),
  CONSTRAINT evidence_dossier_workplanner_run_tenant_fkey
    FOREIGN KEY (tenant_id, workplanner_run_id)
    REFERENCES public.workplanner_run (tenant_id, id)
    ON DELETE SET NULL (workplanner_run_id),
  CONSTRAINT evidence_dossier_parent_tenant_fkey
    FOREIGN KEY (tenant_id, generated_from_dossier_id)
    REFERENCES public.evidence_dossier (tenant_id, id)
    ON DELETE SET NULL (generated_from_dossier_id),
  CONSTRAINT evidence_dossier_key_length_check CHECK (
    char_length(dossier_key) BETWEEN 1 AND 200
  ),
  CONSTRAINT evidence_dossier_version_length_check CHECK (
    char_length(dossier_version) BETWEEN 1 AND 100
  ),
  CONSTRAINT evidence_dossier_case_type_length_check CHECK (
    char_length(case_type) BETWEEN 1 AND 100
  ),
  CONSTRAINT evidence_dossier_goal_length_check CHECK (
    char_length(goal) BETWEEN 1 AND 20000
  ),
  CONSTRAINT evidence_dossier_status_check CHECK (
    status IN ('draft', 'running', 'partial', 'completed', 'failed', 'cancelled')
  ),
  CONSTRAINT evidence_dossier_budget_profile_check CHECK (
    budget_profile IN ('fast', 'balanced', 'deep', 'forensic', 'background_exhaustive')
  ),
  CONSTRAINT evidence_dossier_trust_score_bounds CHECK (
    trust_score IS NULL OR (trust_score >= 0 AND trust_score <= 1)
  ),
  CONSTRAINT evidence_dossier_freshness_status_check CHECK (
    freshness_status IN ('current', 'stale', 'mixed', 'unknown')
  ),
  CONSTRAINT evidence_dossier_contradiction_status_check CHECK (
    contradiction_status IN ('none', 'present', 'unresolved', 'unknown')
  ),
  CONSTRAINT evidence_dossier_summary_object CHECK (jsonb_typeof(summary_json) = 'object'),
  CONSTRAINT evidence_dossier_coverage_object CHECK (jsonb_typeof(coverage_json) = 'object'),
  CONSTRAINT evidence_dossier_coverage_limits_object CHECK (
    jsonb_typeof(coverage_limits_json) = 'object'
  ),
  CONSTRAINT evidence_dossier_trust_object CHECK (jsonb_typeof(trust_json) = 'object'),
  CONSTRAINT evidence_dossier_freshness_object CHECK (jsonb_typeof(freshness_json) = 'object'),
  CONSTRAINT evidence_dossier_contradiction_object CHECK (
    jsonb_typeof(contradiction_json) = 'object'
  ),
  CONSTRAINT evidence_dossier_generation_metadata_object CHECK (
    jsonb_typeof(generation_metadata_json) = 'object'
  ),
  CONSTRAINT evidence_dossier_recommended_actions_array CHECK (
    jsonb_typeof(recommended_next_actions_json) = 'array'
  )
);

CREATE TABLE IF NOT EXISTS public.evidence_dossier_claim (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  dossier_id UUID NOT NULL,
  claim_key TEXT NOT NULL,
  claim_type TEXT NOT NULL,
  claim_text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unknown',
  confidence_score DOUBLE PRECISION NULL,
  contradiction_state TEXT NOT NULL DEFAULT 'none',
  visual_verification_status TEXT NOT NULL DEFAULT 'not_requested',
  evidence_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  visual_page_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  limitations_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  contradiction_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_drift_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT evidence_dossier_claim_dossier_tenant_fkey
    FOREIGN KEY (tenant_id, dossier_id)
    REFERENCES public.evidence_dossier (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT evidence_dossier_claim_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT evidence_dossier_claim_key_unique UNIQUE (dossier_id, claim_key),
  CONSTRAINT evidence_dossier_claim_key_length_check CHECK (
    char_length(claim_key) BETWEEN 1 AND 200
  ),
  CONSTRAINT evidence_dossier_claim_type_length_check CHECK (
    char_length(claim_type) BETWEEN 1 AND 100
  ),
  CONSTRAINT evidence_dossier_claim_text_length_check CHECK (
    char_length(claim_text) BETWEEN 1 AND 20000
  ),
  CONSTRAINT evidence_dossier_claim_status_check CHECK (
    status IN ('supported', 'partially_supported', 'unknown', 'contradicted')
  ),
  CONSTRAINT evidence_dossier_claim_confidence_bounds CHECK (
    confidence_score IS NULL OR (confidence_score >= 0 AND confidence_score <= 1)
  ),
  CONSTRAINT evidence_dossier_claim_contradiction_state_check CHECK (
    contradiction_state IN ('none', 'possible', 'confirmed', 'resolved')
  ),
  CONSTRAINT evidence_dossier_claim_visual_status_check CHECK (
    visual_verification_status IN (
      'not_requested',
      'pending',
      'verified',
      'not_applicable',
      'unavailable',
      'blocked_by_policy'
    )
  ),
  CONSTRAINT evidence_dossier_claim_evidence_refs_array CHECK (
    jsonb_typeof(evidence_refs_json) = 'array'
  ),
  CONSTRAINT evidence_dossier_claim_visual_page_refs_array CHECK (
    jsonb_typeof(visual_page_refs_json) = 'array'
  ),
  CONSTRAINT evidence_dossier_claim_limitations_array CHECK (
    jsonb_typeof(limitations_json) = 'array'
  ),
  CONSTRAINT evidence_dossier_claim_contradiction_object CHECK (
    jsonb_typeof(contradiction_json) = 'object'
  ),
  CONSTRAINT evidence_dossier_claim_source_drift_object CHECK (
    jsonb_typeof(source_drift_json) = 'object'
  ),
  CONSTRAINT evidence_dossier_claim_metadata_object CHECK (jsonb_typeof(metadata_json) = 'object'),
  CONSTRAINT evidence_dossier_claim_supported_evidence_check CHECK (
    status <> 'supported' OR jsonb_array_length(evidence_refs_json) > 0
  ),
  CONSTRAINT evidence_dossier_claim_supported_visual_pages_check CHECK (
    status <> 'supported'
    OR claim_type NOT IN ('visual_signature', 'visual_stamp')
    OR jsonb_array_length(visual_page_refs_json) > 0
  )
);

CREATE TABLE IF NOT EXISTS public.evidence_dossier_chain (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  dossier_id UUID NOT NULL,
  chain_key TEXT NOT NULL,
  root_ref TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  chain_quality TEXT NOT NULL,
  source_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  steps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  missing_steps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  coverage_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  limitations_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  reproduction_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT evidence_dossier_chain_dossier_tenant_fkey
    FOREIGN KEY (tenant_id, dossier_id)
    REFERENCES public.evidence_dossier (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT evidence_dossier_chain_key_unique UNIQUE (dossier_id, chain_key),
  CONSTRAINT evidence_dossier_chain_key_length_check CHECK (
    char_length(chain_key) BETWEEN 1 AND 200
  ),
  CONSTRAINT evidence_dossier_chain_root_ref_length_check CHECK (
    char_length(root_ref) BETWEEN 1 AND 1000
  ),
  CONSTRAINT evidence_dossier_chain_status_check CHECK (
    status IN ('active', 'stale', 'unavailable', 'blocked_by_policy')
  ),
  CONSTRAINT evidence_dossier_chain_quality_check CHECK (
    chain_quality IN ('complete', 'partial', 'metadata_only')
  ),
  CONSTRAINT evidence_dossier_chain_source_refs_array CHECK (
    jsonb_typeof(source_refs_json) = 'array'
  ),
  CONSTRAINT evidence_dossier_chain_steps_array CHECK (jsonb_typeof(steps_json) = 'array'),
  CONSTRAINT evidence_dossier_chain_missing_steps_array CHECK (
    jsonb_typeof(missing_steps_json) = 'array'
  ),
  CONSTRAINT evidence_dossier_chain_coverage_object CHECK (jsonb_typeof(coverage_json) = 'object'),
  CONSTRAINT evidence_dossier_chain_limitations_array CHECK (
    jsonb_typeof(limitations_json) = 'array'
  ),
  CONSTRAINT evidence_dossier_chain_reproduction_object CHECK (
    jsonb_typeof(reproduction_json) = 'object'
  )
);

CREATE TABLE IF NOT EXISTS public.evidence_dossier_file (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  dossier_id UUID NOT NULL,
  file_key TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  display_name TEXT NULL,
  relevance TEXT NOT NULL DEFAULT 'context',
  verification_status TEXT NOT NULL DEFAULT 'metadata_only',
  media_type TEXT NULL,
  content_hash TEXT NULL,
  evidence_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  visual_page_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  limitations_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT evidence_dossier_file_dossier_tenant_fkey
    FOREIGN KEY (tenant_id, dossier_id)
    REFERENCES public.evidence_dossier (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT evidence_dossier_file_key_unique UNIQUE (dossier_id, file_key),
  CONSTRAINT evidence_dossier_file_key_length_check CHECK (
    char_length(file_key) BETWEEN 1 AND 200
  ),
  CONSTRAINT evidence_dossier_file_source_ref_length_check CHECK (
    char_length(source_ref) BETWEEN 1 AND 1000
  ),
  CONSTRAINT evidence_dossier_file_display_name_length_check CHECK (
    display_name IS NULL OR char_length(display_name) BETWEEN 1 AND 1000
  ),
  CONSTRAINT evidence_dossier_file_relevance_check CHECK (
    relevance IN ('primary', 'supporting', 'context', 'excluded')
  ),
  CONSTRAINT evidence_dossier_file_verification_status_check CHECK (
    verification_status IN ('verified', 'partial', 'metadata_only', 'unavailable')
  ),
  CONSTRAINT evidence_dossier_file_evidence_refs_array CHECK (
    jsonb_typeof(evidence_refs_json) = 'array'
  ),
  CONSTRAINT evidence_dossier_file_visual_page_refs_array CHECK (
    jsonb_typeof(visual_page_refs_json) = 'array'
  ),
  CONSTRAINT evidence_dossier_file_metadata_object CHECK (jsonb_typeof(metadata_json) = 'object'),
  CONSTRAINT evidence_dossier_file_limitations_array CHECK (
    jsonb_typeof(limitations_json) = 'array'
  )
);

CREATE TABLE IF NOT EXISTS public.evidence_dossier_person (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  dossier_id UUID NOT NULL,
  person_key TEXT NOT NULL,
  source_ref TEXT NULL,
  display_name TEXT NOT NULL,
  role_text TEXT NULL,
  relevance TEXT NOT NULL DEFAULT 'context',
  evidence_scope_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  evidence_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT evidence_dossier_person_dossier_tenant_fkey
    FOREIGN KEY (tenant_id, dossier_id)
    REFERENCES public.evidence_dossier (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT evidence_dossier_person_key_unique UNIQUE (dossier_id, person_key),
  CONSTRAINT evidence_dossier_person_key_length_check CHECK (
    char_length(person_key) BETWEEN 1 AND 200
  ),
  CONSTRAINT evidence_dossier_person_source_ref_length_check CHECK (
    source_ref IS NULL OR char_length(source_ref) BETWEEN 1 AND 1000
  ),
  CONSTRAINT evidence_dossier_person_display_name_length_check CHECK (
    char_length(display_name) BETWEEN 1 AND 1000
  ),
  CONSTRAINT evidence_dossier_person_role_length_check CHECK (
    role_text IS NULL OR char_length(role_text) BETWEEN 1 AND 1000
  ),
  CONSTRAINT evidence_dossier_person_relevance_check CHECK (
    relevance IN ('primary', 'supporting', 'context', 'excluded')
  ),
  CONSTRAINT evidence_dossier_person_evidence_scope_array CHECK (
    jsonb_typeof(evidence_scope_json) = 'array'
  ),
  CONSTRAINT evidence_dossier_person_evidence_refs_array CHECK (
    jsonb_typeof(evidence_refs_json) = 'array'
  ),
  CONSTRAINT evidence_dossier_person_metadata_object CHECK (jsonb_typeof(metadata_json) = 'object')
);

CREATE TABLE IF NOT EXISTS public.evidence_dossier_false_positive (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  dossier_id UUID NOT NULL,
  candidate_ref TEXT NOT NULL,
  candidate_label TEXT NOT NULL,
  disposition TEXT NOT NULL DEFAULT 'excluded',
  strength_score DOUBLE PRECISION NULL,
  exclusion_reason TEXT NOT NULL,
  evidence_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT evidence_dossier_false_positive_dossier_tenant_fkey
    FOREIGN KEY (tenant_id, dossier_id)
    REFERENCES public.evidence_dossier (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT evidence_dossier_false_positive_ref_unique UNIQUE (dossier_id, candidate_ref),
  CONSTRAINT evidence_dossier_false_positive_ref_length_check CHECK (
    char_length(candidate_ref) BETWEEN 1 AND 1000
  ),
  CONSTRAINT evidence_dossier_false_positive_label_length_check CHECK (
    char_length(candidate_label) BETWEEN 1 AND 2000
  ),
  CONSTRAINT evidence_dossier_false_positive_disposition_check CHECK (
    disposition IN ('excluded', 'demoted')
  ),
  CONSTRAINT evidence_dossier_false_positive_strength_bounds CHECK (
    strength_score IS NULL OR (strength_score >= 0 AND strength_score <= 1)
  ),
  CONSTRAINT evidence_dossier_false_positive_reason_length_check CHECK (
    char_length(exclusion_reason) BETWEEN 1 AND 10000
  ),
  CONSTRAINT evidence_dossier_false_positive_evidence_refs_array CHECK (
    jsonb_typeof(evidence_refs_json) = 'array'
  ),
  CONSTRAINT evidence_dossier_false_positive_metadata_object CHECK (
    jsonb_typeof(metadata_json) = 'object'
  )
);

CREATE TABLE IF NOT EXISTS public.evidence_dossier_limitation (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  dossier_id UUID NOT NULL,
  limitation_key TEXT NOT NULL,
  category TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'medium',
  statement TEXT NOT NULL,
  coverage_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  resolved_at TIMESTAMPTZ NULL,
  resolution_text TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT evidence_dossier_limitation_dossier_tenant_fkey
    FOREIGN KEY (tenant_id, dossier_id)
    REFERENCES public.evidence_dossier (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT evidence_dossier_limitation_key_unique UNIQUE (dossier_id, limitation_key),
  CONSTRAINT evidence_dossier_limitation_key_length_check CHECK (
    char_length(limitation_key) BETWEEN 1 AND 200
  ),
  CONSTRAINT evidence_dossier_limitation_category_length_check CHECK (
    char_length(category) BETWEEN 1 AND 100
  ),
  CONSTRAINT evidence_dossier_limitation_severity_check CHECK (
    severity IN ('low', 'medium', 'high')
  ),
  CONSTRAINT evidence_dossier_limitation_statement_length_check CHECK (
    char_length(statement) BETWEEN 1 AND 10000
  ),
  CONSTRAINT evidence_dossier_limitation_resolution_length_check CHECK (
    resolution_text IS NULL OR char_length(resolution_text) BETWEEN 1 AND 10000
  ),
  CONSTRAINT evidence_dossier_limitation_resolution_state_check CHECK (
    (resolved_at IS NULL AND resolution_text IS NULL)
    OR (resolved_at IS NOT NULL AND resolution_text IS NOT NULL)
  ),
  CONSTRAINT evidence_dossier_limitation_coverage_object CHECK (
    jsonb_typeof(coverage_json) = 'object'
  ),
  CONSTRAINT evidence_dossier_limitation_source_refs_array CHECK (
    jsonb_typeof(source_refs_json) = 'array'
  ),
  CONSTRAINT evidence_dossier_limitation_metadata_object CHECK (
    jsonb_typeof(metadata_json) = 'object'
  )
);

CREATE TABLE IF NOT EXISTS public.evidence_dossier_reproduction_step (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  dossier_id UUID NOT NULL,
  step_number INTEGER NOT NULL,
  operation_key TEXT NOT NULL,
  instruction TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  input_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  parameters_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  expected_result_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  outcome_json JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT evidence_dossier_reproduction_step_dossier_tenant_fkey
    FOREIGN KEY (tenant_id, dossier_id)
    REFERENCES public.evidence_dossier (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT evidence_dossier_reproduction_step_number_unique UNIQUE (dossier_id, step_number),
  CONSTRAINT evidence_dossier_reproduction_step_number_check CHECK (
    step_number BETWEEN 1 AND 10000
  ),
  CONSTRAINT evidence_dossier_reproduction_operation_length_check CHECK (
    char_length(operation_key) BETWEEN 1 AND 200
  ),
  CONSTRAINT evidence_dossier_reproduction_instruction_length_check CHECK (
    char_length(instruction) BETWEEN 1 AND 20000
  ),
  CONSTRAINT evidence_dossier_reproduction_status_check CHECK (
    status IN ('pending', 'completed', 'failed', 'blocked', 'skipped')
  ),
  CONSTRAINT evidence_dossier_reproduction_input_refs_array CHECK (
    jsonb_typeof(input_refs_json) = 'array'
  ),
  CONSTRAINT evidence_dossier_reproduction_parameters_object CHECK (
    jsonb_typeof(parameters_json) = 'object'
  ),
  CONSTRAINT evidence_dossier_reproduction_expected_result_object CHECK (
    jsonb_typeof(expected_result_json) = 'object'
  ),
  CONSTRAINT evidence_dossier_reproduction_outcome_object CHECK (
    outcome_json IS NULL OR jsonb_typeof(outcome_json) = 'object'
  )
);

CREATE INDEX IF NOT EXISTS idx_evidence_dossier_tenant_status_created
  ON public.evidence_dossier (tenant_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_evidence_dossier_workplanner_run
  ON public.evidence_dossier (tenant_id, workplanner_run_id, created_at DESC)
  WHERE workplanner_run_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_evidence_dossier_claim_status
  ON public.evidence_dossier_claim (tenant_id, dossier_id, status, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_evidence_dossier_claim_type
  ON public.evidence_dossier_claim (tenant_id, dossier_id, claim_type);

CREATE INDEX IF NOT EXISTS idx_evidence_dossier_chain_quality
  ON public.evidence_dossier_chain (tenant_id, dossier_id, chain_quality, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_evidence_dossier_file_relevance
  ON public.evidence_dossier_file (tenant_id, dossier_id, relevance, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_evidence_dossier_person_dossier
  ON public.evidence_dossier_person (tenant_id, dossier_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_evidence_dossier_false_positive_dossier
  ON public.evidence_dossier_false_positive (tenant_id, dossier_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_evidence_dossier_limitation_severity
  ON public.evidence_dossier_limitation (tenant_id, dossier_id, severity, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_evidence_dossier_reproduction_order
  ON public.evidence_dossier_reproduction_step (tenant_id, dossier_id, step_number ASC);

CREATE OR REPLACE FUNCTION public.evidence_dossier_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS evidence_dossier_set_updated_at ON public.evidence_dossier;
CREATE TRIGGER evidence_dossier_set_updated_at
BEFORE UPDATE ON public.evidence_dossier
FOR EACH ROW
EXECUTE FUNCTION public.evidence_dossier_touch_updated_at();

DROP TRIGGER IF EXISTS evidence_dossier_claim_set_updated_at ON public.evidence_dossier_claim;
CREATE TRIGGER evidence_dossier_claim_set_updated_at
BEFORE UPDATE ON public.evidence_dossier_claim
FOR EACH ROW
EXECUTE FUNCTION public.evidence_dossier_touch_updated_at();

DROP TRIGGER IF EXISTS evidence_dossier_chain_set_updated_at ON public.evidence_dossier_chain;
CREATE TRIGGER evidence_dossier_chain_set_updated_at
BEFORE UPDATE ON public.evidence_dossier_chain
FOR EACH ROW
EXECUTE FUNCTION public.evidence_dossier_touch_updated_at();

DROP TRIGGER IF EXISTS evidence_dossier_file_set_updated_at ON public.evidence_dossier_file;
CREATE TRIGGER evidence_dossier_file_set_updated_at
BEFORE UPDATE ON public.evidence_dossier_file
FOR EACH ROW
EXECUTE FUNCTION public.evidence_dossier_touch_updated_at();

DROP TRIGGER IF EXISTS evidence_dossier_person_set_updated_at ON public.evidence_dossier_person;
CREATE TRIGGER evidence_dossier_person_set_updated_at
BEFORE UPDATE ON public.evidence_dossier_person
FOR EACH ROW
EXECUTE FUNCTION public.evidence_dossier_touch_updated_at();

DROP TRIGGER IF EXISTS evidence_dossier_false_positive_set_updated_at
  ON public.evidence_dossier_false_positive;
CREATE TRIGGER evidence_dossier_false_positive_set_updated_at
BEFORE UPDATE ON public.evidence_dossier_false_positive
FOR EACH ROW
EXECUTE FUNCTION public.evidence_dossier_touch_updated_at();

DROP TRIGGER IF EXISTS evidence_dossier_limitation_set_updated_at ON public.evidence_dossier_limitation;
CREATE TRIGGER evidence_dossier_limitation_set_updated_at
BEFORE UPDATE ON public.evidence_dossier_limitation
FOR EACH ROW
EXECUTE FUNCTION public.evidence_dossier_touch_updated_at();

DROP TRIGGER IF EXISTS evidence_dossier_reproduction_step_set_updated_at
  ON public.evidence_dossier_reproduction_step;
CREATE TRIGGER evidence_dossier_reproduction_step_set_updated_at
BEFORE UPDATE ON public.evidence_dossier_reproduction_step
FOR EACH ROW
EXECUTE FUNCTION public.evidence_dossier_touch_updated_at();

ALTER TABLE public.evidence_dossier ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_dossier FORCE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_dossier_claim ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_dossier_claim FORCE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_dossier_chain ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_dossier_chain FORCE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_dossier_file ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_dossier_file FORCE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_dossier_person ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_dossier_person FORCE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_dossier_false_positive ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_dossier_false_positive FORCE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_dossier_limitation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_dossier_limitation FORCE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_dossier_reproduction_step ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_dossier_reproduction_step FORCE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.evidence_dossier TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.evidence_dossier_claim TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.evidence_dossier_chain TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.evidence_dossier_file TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.evidence_dossier_person TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.evidence_dossier_false_positive TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.evidence_dossier_limitation TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.evidence_dossier_reproduction_step TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.evidence_dossier;
CREATE POLICY sara_app_tenant_isolation ON public.evidence_dossier
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.evidence_dossier_claim;
CREATE POLICY sara_app_tenant_isolation ON public.evidence_dossier_claim
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.evidence_dossier_chain;
CREATE POLICY sara_app_tenant_isolation ON public.evidence_dossier_chain
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.evidence_dossier_file;
CREATE POLICY sara_app_tenant_isolation ON public.evidence_dossier_file
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.evidence_dossier_person;
CREATE POLICY sara_app_tenant_isolation ON public.evidence_dossier_person
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.evidence_dossier_false_positive;
CREATE POLICY sara_app_tenant_isolation ON public.evidence_dossier_false_positive
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.evidence_dossier_limitation;
CREATE POLICY sara_app_tenant_isolation ON public.evidence_dossier_limitation
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.evidence_dossier_reproduction_step;
CREATE POLICY sara_app_tenant_isolation ON public.evidence_dossier_reproduction_step
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

// This rollback removes only the additive dossier store. It does not mutate or
// delete canonical source, PreparedEvidence, Broker, or WorkPlanner records.
export const rollbackSql = `
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.evidence_dossier_reproduction_step;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.evidence_dossier_limitation;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.evidence_dossier_false_positive;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.evidence_dossier_person;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.evidence_dossier_file;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.evidence_dossier_chain;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.evidence_dossier_claim;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.evidence_dossier;

REVOKE SELECT, INSERT, UPDATE, DELETE ON public.evidence_dossier_reproduction_step FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.evidence_dossier_limitation FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.evidence_dossier_false_positive FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.evidence_dossier_person FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.evidence_dossier_file FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.evidence_dossier_chain FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.evidence_dossier_claim FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.evidence_dossier FROM sara_app;

DROP TRIGGER IF EXISTS evidence_dossier_reproduction_step_set_updated_at
  ON public.evidence_dossier_reproduction_step;
DROP TRIGGER IF EXISTS evidence_dossier_limitation_set_updated_at ON public.evidence_dossier_limitation;
DROP TRIGGER IF EXISTS evidence_dossier_false_positive_set_updated_at
  ON public.evidence_dossier_false_positive;
DROP TRIGGER IF EXISTS evidence_dossier_person_set_updated_at ON public.evidence_dossier_person;
DROP TRIGGER IF EXISTS evidence_dossier_file_set_updated_at ON public.evidence_dossier_file;
DROP TRIGGER IF EXISTS evidence_dossier_chain_set_updated_at ON public.evidence_dossier_chain;
DROP TRIGGER IF EXISTS evidence_dossier_claim_set_updated_at ON public.evidence_dossier_claim;
DROP TRIGGER IF EXISTS evidence_dossier_set_updated_at ON public.evidence_dossier;
DROP FUNCTION IF EXISTS public.evidence_dossier_touch_updated_at();

DROP INDEX IF EXISTS public.idx_evidence_dossier_reproduction_order;
DROP INDEX IF EXISTS public.idx_evidence_dossier_limitation_severity;
DROP INDEX IF EXISTS public.idx_evidence_dossier_false_positive_dossier;
DROP INDEX IF EXISTS public.idx_evidence_dossier_person_dossier;
DROP INDEX IF EXISTS public.idx_evidence_dossier_file_relevance;
DROP INDEX IF EXISTS public.idx_evidence_dossier_chain_quality;
DROP INDEX IF EXISTS public.idx_evidence_dossier_claim_type;
DROP INDEX IF EXISTS public.idx_evidence_dossier_claim_status;
DROP INDEX IF EXISTS public.idx_evidence_dossier_workplanner_run;
DROP INDEX IF EXISTS public.idx_evidence_dossier_tenant_status_created;

DROP TABLE IF EXISTS public.evidence_dossier_reproduction_step;
DROP TABLE IF EXISTS public.evidence_dossier_limitation;
DROP TABLE IF EXISTS public.evidence_dossier_false_positive;
DROP TABLE IF EXISTS public.evidence_dossier_person;
DROP TABLE IF EXISTS public.evidence_dossier_file;
DROP TABLE IF EXISTS public.evidence_dossier_chain;
DROP TABLE IF EXISTS public.evidence_dossier_claim;
DROP TABLE IF EXISTS public.evidence_dossier;
`

export async function up(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(migrationSql).execute(trx)
  })
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(rollbackSql).execute(trx)
  })
}
