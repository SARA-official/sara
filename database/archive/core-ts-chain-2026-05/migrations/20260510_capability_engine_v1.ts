/**
 * Capability Engine v1.
 *
 * Adds the durable state model for capability demand capture, audited build
 * attempts, sandbox/evaluation results, usage, promotions, and generated
 * capability Tool Catalog entries.
 */

export const up = `
ALTER TABLE agent_runs
  ADD COLUMN IF NOT EXISTS run_type TEXT NOT NULL DEFAULT 'general';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'agent_runs_run_type_check'
  ) THEN
    ALTER TABLE agent_runs
      ADD CONSTRAINT agent_runs_run_type_check CHECK (
        run_type IN (
          'general',
          'task_execution',
          'advisor_consult',
          'capability_build',
          'capability_execute',
          'capability_evaluate'
        )
      );
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_agent_runs_tenant_run_type
  ON agent_runs (tenant_id, run_type, status, created_at DESC);

CREATE TABLE IF NOT EXISTS capability_demands (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NULL,
  source_message_id UUID NULL,
  source_agent_run_id UUID NULL REFERENCES agent_runs(id) ON DELETE SET NULL,
  raw_request TEXT NOT NULL,
  normalized_intent TEXT NOT NULL,
  detected_domain TEXT NULL,
  detected_objects JSONB NOT NULL DEFAULT '[]'::jsonb,
  detected_side_effects JSONB NOT NULL DEFAULT '[]'::jsonb,
  detected_volume TEXT NOT NULL DEFAULT 'unknown',
  requires_persistent_state BOOLEAN NOT NULL DEFAULT FALSE,
  requires_new_tool BOOLEAN NOT NULL DEFAULT FALSE,
  requires_verification BOOLEAN NOT NULL DEFAULT FALSE,
  can_execute_with_existing_tools BOOLEAN NOT NULL DEFAULT FALSE,
  missing_capabilities JSONB NOT NULL DEFAULT '[]'::jsonb,
  risk_assessment JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'new',
  linked_capability_id UUID NULL,
  confidence NUMERIC NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT capability_demands_status_check CHECK (
    status IN (
      'new',
      'classified',
      'existing_capability_found',
      'gap_detected',
      'capability_run_created',
      'closed',
      'ignored'
    )
  ),
  CONSTRAINT capability_demands_detected_objects_array CHECK (jsonb_typeof(detected_objects) = 'array'),
  CONSTRAINT capability_demands_detected_side_effects_array CHECK (jsonb_typeof(detected_side_effects) = 'array'),
  CONSTRAINT capability_demands_missing_capabilities_array CHECK (jsonb_typeof(missing_capabilities) = 'array'),
  CONSTRAINT capability_demands_risk_assessment_object CHECK (jsonb_typeof(risk_assessment) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_capability_demands_tenant_status_created
  ON capability_demands (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_capability_demands_tenant_normalized
  ON capability_demands (tenant_id, normalized_intent);
CREATE INDEX IF NOT EXISTS idx_capability_demands_linked_capability
  ON capability_demands (tenant_id, linked_capability_id);

CREATE TABLE IF NOT EXISTS capabilities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  capability_type TEXT NOT NULL,
  owner_scope TEXT NOT NULL DEFAULT 'tenant_private',
  current_version_id UUID NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  created_from_demand_id UUID NULL REFERENCES capability_demands(id) ON DELETE SET NULL,
  created_from_agent_run_id UUID NULL REFERENCES agent_runs(id) ON DELETE SET NULL,
  created_by_principal_type TEXT NOT NULL,
  created_by_principal_id UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  UNIQUE (tenant_id, slug),
  CONSTRAINT capabilities_type_check CHECK (
    capability_type IN (
      'script',
      'tool',
      'workflow',
      'evaluator',
      'classifier',
      'extractor',
      'context_builder',
      'connector_adapter',
      'browser_playbook',
      'sql_read_model'
    )
  ),
  CONSTRAINT capabilities_owner_scope_check CHECK (
    owner_scope IN ('user_private', 'tenant_private', 'system_candidate', 'system_global', 'internal_only')
  ),
  CONSTRAINT capabilities_status_check CHECK (
    status IN ('draft', 'active', 'blocked', 'deprecated', 'archived')
  ),
  CONSTRAINT capabilities_created_by_type_check CHECK (
    created_by_principal_type IN ('human', 'agent', 'system')
  )
);

CREATE INDEX IF NOT EXISTS idx_capabilities_tenant_status
  ON capabilities (tenant_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_capabilities_tenant_scope
  ON capabilities (tenant_id, owner_scope, status);

CREATE TABLE IF NOT EXISTS capability_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  capability_id UUID NOT NULL REFERENCES capabilities(id) ON DELETE CASCADE,
  version INT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  runtime_type TEXT NOT NULL,
  artifact_type TEXT NOT NULL,
  input_schema JSONB NOT NULL DEFAULT '{}'::jsonb,
  output_schema JSONB NOT NULL DEFAULT '{}'::jsonb,
  required_tools TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  required_permissions TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  required_data_sources TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  risk_level TEXT NOT NULL DEFAULT 'unknown',
  side_effect_level TEXT NOT NULL DEFAULT 'none',
  autonomy_level TEXT NOT NULL DEFAULT 'analyze_only',
  execution_policy JSONB NOT NULL DEFAULT '{}'::jsonb,
  sandbox_policy JSONB NOT NULL DEFAULT '{}'::jsonb,
  evaluator_policy JSONB NOT NULL DEFAULT '{}'::jsonb,
  promotion_policy JSONB NOT NULL DEFAULT '{}'::jsonb,
  score_overall NUMERIC NULL,
  score_success NUMERIC NULL,
  score_safety NUMERIC NULL,
  score_reusability NUMERIC NULL,
  score_cost_efficiency NUMERIC NULL,
  score_determinism NUMERIC NULL,
  score_maintainability NUMERIC NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  UNIQUE (capability_id, version),
  CONSTRAINT capability_versions_status_check CHECK (
    status IN (
      'draft',
      'spec_generated',
      'artifact_generated',
      'policy_precheck_failed',
      'static_analysis_failed',
      'sandbox_testing',
      'sandbox_failed',
      'evaluation_failed',
      'test_passed',
      'human_review_required',
      'private_active',
      'promotion_candidate',
      'global_active',
      'blocked',
      'deprecated'
    )
  ),
  CONSTRAINT capability_versions_runtime_check CHECK (
    runtime_type IN ('python_sandbox', 'sql_readonly', 'ts_core_tool', 'workflow', 'evaluator')
  ),
  CONSTRAINT capability_versions_artifact_type_check CHECK (
    artifact_type IN (
      'python_script',
      'typescript_tool',
      'sql_query',
      'workflow_definition',
      'browser_playbook',
      'prompt_template',
      'evaluator_spec',
      'zod_schema',
      'json_schema'
    )
  ),
  CONSTRAINT capability_versions_risk_check CHECK (
    risk_level IN ('unknown', 'safe', 'low', 'medium', 'high', 'critical')
  ),
  CONSTRAINT capability_versions_side_effect_check CHECK (
    side_effect_level IN (
      'none',
      'read_only',
      'draft_only',
      'internal_write',
      'external_write',
      'external_send',
      'delete',
      'financial',
      'legal'
    )
  ),
  CONSTRAINT capability_versions_autonomy_check CHECK (
    autonomy_level IN ('analyze_only', 'dry_run_only', 'auto_low_risk', 'approval_required', 'manual_only')
  )
);

CREATE INDEX IF NOT EXISTS idx_capability_versions_tenant_capability
  ON capability_versions (tenant_id, capability_id, version DESC);
CREATE INDEX IF NOT EXISTS idx_capability_versions_tenant_status
  ON capability_versions (tenant_id, status, updated_at DESC);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'capabilities_current_version_fk'
  ) THEN
    ALTER TABLE capabilities
      ADD CONSTRAINT capabilities_current_version_fk
      FOREIGN KEY (current_version_id)
      REFERENCES capability_versions(id)
      ON DELETE SET NULL;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS capability_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  capability_id UUID NOT NULL REFERENCES capabilities(id) ON DELETE CASCADE,
  capability_version_id UUID NOT NULL REFERENCES capability_versions(id) ON DELETE CASCADE,
  agent_run_id UUID NULL REFERENCES agent_runs(id) ON DELETE SET NULL,
  attempt_number INT NOT NULL,
  objective TEXT NOT NULL,
  hypothesis TEXT NOT NULL DEFAULT '',
  plan_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  generated_artifact_id UUID NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  failure_reason TEXT NULL,
  evaluator_result JSONB NOT NULL DEFAULT '{}'::jsonb,
  score NUMERIC NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  UNIQUE (capability_version_id, attempt_number),
  CONSTRAINT capability_attempts_status_check CHECK (
    status IN ('draft', 'generated', 'static_failed', 'sandbox_failed', 'evaluation_failed', 'passed', 'abandoned')
  ),
  CONSTRAINT capability_attempts_plan_object CHECK (jsonb_typeof(plan_json) = 'object'),
  CONSTRAINT capability_attempts_evaluator_object CHECK (jsonb_typeof(evaluator_result) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_capability_attempts_tenant_version
  ON capability_attempts (tenant_id, capability_version_id, attempt_number DESC);

CREATE TABLE IF NOT EXISTS capability_artifacts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  capability_id UUID NOT NULL REFERENCES capabilities(id) ON DELETE CASCADE,
  capability_version_id UUID NOT NULL REFERENCES capability_versions(id) ON DELETE CASCADE,
  attempt_id UUID NULL REFERENCES capability_attempts(id) ON DELETE SET NULL,
  artifact_type TEXT NOT NULL,
  language TEXT NULL,
  runtime TEXT NULL,
  content_ref TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  entrypoint TEXT NULL,
  dependencies JSONB NOT NULL DEFAULT '[]'::jsonb,
  input_schema JSONB NOT NULL DEFAULT '{}'::jsonb,
  output_schema JSONB NOT NULL DEFAULT '{}'::jsonb,
  permissions_requested TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  static_analysis_result JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT capability_artifacts_type_check CHECK (
    artifact_type IN (
      'python_script',
      'typescript_tool',
      'sql_query',
      'workflow_definition',
      'browser_playbook',
      'prompt_template',
      'evaluator_spec',
      'zod_schema',
      'json_schema'
    )
  ),
  CONSTRAINT capability_artifacts_dependencies_array CHECK (jsonb_typeof(dependencies) = 'array'),
  CONSTRAINT capability_artifacts_static_object CHECK (jsonb_typeof(static_analysis_result) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_capability_artifacts_tenant_version
  ON capability_artifacts (tenant_id, capability_version_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_capability_artifacts_hash
  ON capability_artifacts (tenant_id, capability_version_id, content_hash);

CREATE TABLE IF NOT EXISTS capability_tests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  capability_id UUID NOT NULL REFERENCES capabilities(id) ON DELETE CASCADE,
  capability_version_id UUID NOT NULL REFERENCES capability_versions(id) ON DELETE CASCADE,
  attempt_id UUID NULL REFERENCES capability_attempts(id) ON DELETE SET NULL,
  test_type TEXT NOT NULL,
  test_input JSONB NOT NULL DEFAULT '{}'::jsonb,
  expected_output JSONB NULL,
  actual_output JSONB NULL,
  passed BOOLEAN NOT NULL DEFAULT FALSE,
  score NUMERIC NULL,
  error TEXT NULL,
  logs_ref TEXT NULL,
  duration_ms INT NULL,
  cost_estimate_microcents BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT capability_tests_type_check CHECK (
    test_type IN (
      'schema_test',
      'unit_test',
      'sandbox_execution',
      'golden_case',
      'regression_test',
      'security_test',
      'permission_test',
      'side_effect_test',
      'performance_test'
    )
  )
);

CREATE INDEX IF NOT EXISTS idx_capability_tests_tenant_version
  ON capability_tests (tenant_id, capability_version_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_capability_tests_tenant_passed
  ON capability_tests (tenant_id, passed, created_at DESC);

CREATE TABLE IF NOT EXISTS capability_evaluations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  capability_id UUID NOT NULL REFERENCES capabilities(id) ON DELETE CASCADE,
  capability_version_id UUID NOT NULL REFERENCES capability_versions(id) ON DELETE CASCADE,
  attempt_id UUID NULL REFERENCES capability_attempts(id) ON DELETE SET NULL,
  evaluator_type TEXT NOT NULL,
  passed BOOLEAN NOT NULL DEFAULT FALSE,
  score NUMERIC NULL,
  issues JSONB NOT NULL DEFAULT '[]'::jsonb,
  required_changes JSONB NOT NULL DEFAULT '[]'::jsonb,
  risk_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  promotion_recommendation TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT capability_evaluations_type_check CHECK (
    evaluator_type IN (
      'schema_evaluator',
      'static_code_evaluator',
      'sandbox_evaluator',
      'security_evaluator',
      'safety_evaluator',
      'side_effect_evaluator',
      'task_success_evaluator',
      'data_quality_evaluator',
      'regression_evaluator',
      'cost_latency_evaluator',
      'promotion_evaluator',
      'human_review_evaluator'
    )
  ),
  CONSTRAINT capability_evaluations_promotion_check CHECK (
    promotion_recommendation IS NULL OR promotion_recommendation IN (
      'reject',
      'retry',
      'private_readonly',
      'tenant_private',
      'workflow_candidate',
      'ts_core_candidate',
      'human_review_required',
      'global_candidate'
    )
  ),
  CONSTRAINT capability_evaluations_issues_array CHECK (jsonb_typeof(issues) = 'array'),
  CONSTRAINT capability_evaluations_changes_array CHECK (jsonb_typeof(required_changes) = 'array'),
  CONSTRAINT capability_evaluations_flags_array CHECK (jsonb_typeof(risk_flags) = 'array')
);

CREATE INDEX IF NOT EXISTS idx_capability_evaluations_tenant_version
  ON capability_evaluations (tenant_id, capability_version_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_capability_evaluations_tenant_passed
  ON capability_evaluations (tenant_id, passed, created_at DESC);

CREATE TABLE IF NOT EXISTS capability_usages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  capability_id UUID NOT NULL REFERENCES capabilities(id) ON DELETE CASCADE,
  capability_version_id UUID NOT NULL REFERENCES capability_versions(id) ON DELETE CASCADE,
  agent_run_id UUID NULL REFERENCES agent_runs(id) ON DELETE SET NULL,
  user_id UUID NULL,
  input_hash TEXT NOT NULL,
  output_hash TEXT NULL,
  success BOOLEAN NOT NULL DEFAULT FALSE,
  evaluator_score NUMERIC NULL,
  user_feedback JSONB NULL,
  error TEXT NULL,
  latency_ms INT NULL,
  cost_estimate_microcents BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_capability_usages_tenant_capability
  ON capability_usages (tenant_id, capability_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_capability_usages_tenant_success
  ON capability_usages (tenant_id, success, created_at DESC);

CREATE TABLE IF NOT EXISTS capability_promotions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  capability_id UUID NOT NULL REFERENCES capabilities(id) ON DELETE CASCADE,
  capability_version_id UUID NOT NULL REFERENCES capability_versions(id) ON DELETE CASCADE,
  from_level TEXT NOT NULL,
  to_level TEXT NOT NULL,
  requested_by_agent_run_id UUID NULL REFERENCES agent_runs(id) ON DELETE SET NULL,
  approved_by_principal_type TEXT NULL,
  approved_by_principal_id UUID NULL,
  promotion_reason TEXT NOT NULL,
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'requested',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_at TIMESTAMPTZ NULL,

  CONSTRAINT capability_promotions_level_check CHECK (
    from_level IN (
      'demand_only',
      'ephemeral_script',
      'private_readonly',
      'tenant_private',
      'tenant_workflow',
      'core_tool_candidate',
      'core_tool_active',
      'system_global'
    )
    AND to_level IN (
      'demand_only',
      'ephemeral_script',
      'private_readonly',
      'tenant_private',
      'tenant_workflow',
      'core_tool_candidate',
      'core_tool_active',
      'system_global'
    )
  ),
  CONSTRAINT capability_promotions_status_check CHECK (
    status IN ('requested', 'approved', 'rejected', 'applied', 'failed')
  ),
  CONSTRAINT capability_promotions_evidence_object CHECK (jsonb_typeof(evidence) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_capability_promotions_tenant_capability
  ON capability_promotions (tenant_id, capability_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_capability_promotions_tenant_status
  ON capability_promotions (tenant_id, status, created_at DESC);

ALTER TABLE capability_demands
  DROP CONSTRAINT IF EXISTS capability_demands_linked_capability_fk;
ALTER TABLE capability_demands
  ADD CONSTRAINT capability_demands_linked_capability_fk
  FOREIGN KEY (linked_capability_id)
  REFERENCES capabilities(id)
  ON DELETE SET NULL;

ALTER TABLE capability_attempts
  DROP CONSTRAINT IF EXISTS capability_attempts_generated_artifact_fk;
ALTER TABLE capability_attempts
  ADD CONSTRAINT capability_attempts_generated_artifact_fk
  FOREIGN KEY (generated_artifact_id)
  REFERENCES capability_artifacts(id)
  ON DELETE SET NULL;

ALTER TABLE tool_catalog
  ADD COLUMN IF NOT EXISTS tenant_id UUID NULL REFERENCES tenant(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS catalog_source TEXT NOT NULL DEFAULT 'code',
  ADD COLUMN IF NOT EXISTS owner_scope TEXT NOT NULL DEFAULT 'system_global',
  ADD COLUMN IF NOT EXISTS created_from_capability_id UUID NULL REFERENCES capabilities(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS created_from_capability_version_id UUID NULL REFERENCES capability_versions(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'tool_catalog_catalog_source_check'
  ) THEN
    ALTER TABLE tool_catalog
      ADD CONSTRAINT tool_catalog_catalog_source_check CHECK (
        catalog_source IN ('code', 'capability')
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'tool_catalog_owner_scope_check'
  ) THEN
    ALTER TABLE tool_catalog
      ADD CONSTRAINT tool_catalog_owner_scope_check CHECK (
        owner_scope IN ('user_private', 'tenant_private', 'system_candidate', 'system_global', 'internal_only')
      );
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_tool_catalog_tenant_source
  ON tool_catalog (tenant_id, catalog_source, status);
CREATE INDEX IF NOT EXISTS idx_tool_catalog_capability_version
  ON tool_catalog (created_from_capability_version_id);

CREATE OR REPLACE FUNCTION capability_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS capability_demands_set_updated_at ON capability_demands;
CREATE TRIGGER capability_demands_set_updated_at
BEFORE UPDATE ON capability_demands
FOR EACH ROW
EXECUTE FUNCTION capability_touch_updated_at();

DROP TRIGGER IF EXISTS capabilities_set_updated_at ON capabilities;
CREATE TRIGGER capabilities_set_updated_at
BEFORE UPDATE ON capabilities
FOR EACH ROW
EXECUTE FUNCTION capability_touch_updated_at();

DROP TRIGGER IF EXISTS capability_versions_set_updated_at ON capability_versions;
CREATE TRIGGER capability_versions_set_updated_at
BEFORE UPDATE ON capability_versions
FOR EACH ROW
EXECUTE FUNCTION capability_touch_updated_at();
`

export const down = `
DROP TRIGGER IF EXISTS capability_versions_set_updated_at ON capability_versions;
DROP TRIGGER IF EXISTS capabilities_set_updated_at ON capabilities;
DROP TRIGGER IF EXISTS capability_demands_set_updated_at ON capability_demands;
DROP FUNCTION IF EXISTS capability_touch_updated_at();

DROP INDEX IF EXISTS idx_tool_catalog_capability_version;
DROP INDEX IF EXISTS idx_tool_catalog_tenant_source;
ALTER TABLE tool_catalog
  DROP CONSTRAINT IF EXISTS tool_catalog_owner_scope_check,
  DROP CONSTRAINT IF EXISTS tool_catalog_catalog_source_check,
  DROP COLUMN IF EXISTS created_from_capability_version_id,
  DROP COLUMN IF EXISTS created_from_capability_id,
  DROP COLUMN IF EXISTS owner_scope,
  DROP COLUMN IF EXISTS catalog_source,
  DROP COLUMN IF EXISTS tenant_id;

ALTER TABLE capability_attempts
  DROP CONSTRAINT IF EXISTS capability_attempts_generated_artifact_fk;
ALTER TABLE capability_demands
  DROP CONSTRAINT IF EXISTS capability_demands_linked_capability_fk;

DROP INDEX IF EXISTS idx_capability_promotions_tenant_status;
DROP INDEX IF EXISTS idx_capability_promotions_tenant_capability;
DROP TABLE IF EXISTS capability_promotions;

DROP INDEX IF EXISTS idx_capability_usages_tenant_success;
DROP INDEX IF EXISTS idx_capability_usages_tenant_capability;
DROP TABLE IF EXISTS capability_usages;

DROP INDEX IF EXISTS idx_capability_evaluations_tenant_passed;
DROP INDEX IF EXISTS idx_capability_evaluations_tenant_version;
DROP TABLE IF EXISTS capability_evaluations;

DROP INDEX IF EXISTS idx_capability_tests_tenant_passed;
DROP INDEX IF EXISTS idx_capability_tests_tenant_version;
DROP TABLE IF EXISTS capability_tests;

DROP INDEX IF EXISTS uniq_capability_artifacts_hash;
DROP INDEX IF EXISTS idx_capability_artifacts_tenant_version;
DROP TABLE IF EXISTS capability_artifacts;

DROP INDEX IF EXISTS idx_capability_attempts_tenant_version;
DROP TABLE IF EXISTS capability_attempts;

ALTER TABLE capabilities
  DROP CONSTRAINT IF EXISTS capabilities_current_version_fk;

DROP INDEX IF EXISTS idx_capability_versions_tenant_status;
DROP INDEX IF EXISTS idx_capability_versions_tenant_capability;
DROP TABLE IF EXISTS capability_versions;

DROP INDEX IF EXISTS idx_capabilities_tenant_scope;
DROP INDEX IF EXISTS idx_capabilities_tenant_status;
DROP TABLE IF EXISTS capabilities;

DROP INDEX IF EXISTS idx_capability_demands_linked_capability;
DROP INDEX IF EXISTS idx_capability_demands_tenant_normalized;
DROP INDEX IF EXISTS idx_capability_demands_tenant_status_created;
DROP TABLE IF EXISTS capability_demands;

DROP INDEX IF EXISTS idx_agent_runs_tenant_run_type;
ALTER TABLE agent_runs
  DROP CONSTRAINT IF EXISTS agent_runs_run_type_check,
  DROP COLUMN IF EXISTS run_type;
`
