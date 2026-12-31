import type {
  CapabilitiesTable,
  CapabilityAttemptsTable,
  CapabilityTestsTable,
  CapabilityVersionsTable,
} from '../config/database'
import type { InjectedTool, ToolCandidateLog, ToolResolveMode } from '../middleware/resolveTools'

export type CapabilityRunType = 'capability_build' | 'capability_execute' | 'capability_evaluate'

export type CapabilityRuntimeType = CapabilityVersionsTable['runtime_type']
export type CapabilityArtifactType = CapabilityVersionsTable['artifact_type']
export type CapabilityRiskLevel = CapabilityVersionsTable['risk_level']
export type CapabilitySideEffectLevel = CapabilityVersionsTable['side_effect_level']
export type CapabilityAutonomyLevel = CapabilityVersionsTable['autonomy_level']
export type CapabilityTestType = CapabilityTestsTable['test_type']
export type CapabilityPromotionLevel =
  | 'demand_only'
  | 'ephemeral_script'
  | 'private_readonly'
  | 'tenant_private'
  | 'tenant_workflow'
  | 'core_tool_candidate'
  | 'core_tool_active'
  | 'system_global'

export type CapabilityBuildPlanStepRole =
  | 'discover'
  | 'classify'
  | 'extract'
  | 'dry_run_preview'
  | 'side_effect_action'
  | 'verify'

export interface CapabilityBuildPlanStep {
  id: string
  role: CapabilityBuildPlanStepRole
  title: string
  description: string
  depends_on: string[]
  capability_slug: string
  promotion_target: CapabilityPromotionLevel
  spec: CapabilitySpec
}

export interface CapabilityBuildPlan {
  workflow_id: string
  demand_id: string
  strategy: 'single_readonly' | 'decomposed_read_then_side_effect'
  summary: string
  safety_policy: {
    side_effects_split_from_discovery: boolean
    dry_run_required: boolean
    user_acceptance_required: boolean
    live_execution_allowed: boolean
    coreengine_required_for_side_effects: boolean
  }
  steps: CapabilityBuildPlanStep[]
}

export type CapabilityDataSourceKey = 'email_message' | 'generic_items'

export interface CapabilityDataPlanSignal {
  kind: 'text' | 'header' | 'sender_pattern'
  fields: string[]
  terms: string[]
  weight: number
}

export interface CapabilityDataPlan {
  version: '2026-05-13.v1'
  purpose: string
  source: CapabilityDataSourceKey
  source_tables: string[]
  mode: 'predicate_scan' | 'provided_items'
  fields: string[]
  signals: CapabilityDataPlanSignal[]
  locale_terms: string[]
  dedupe: {
    key: string
    fields: string[]
  }
  output: {
    array_key: string
    unique_key: string
  }
  coverage: {
    strategy: 'count_then_paginate'
    page_size: number
    max_rows: number
    promotion_requires_complete_scan: boolean
  }
  safety: {
    read_only: true
    tenant_scope_required: true
    deleted_at_filter_required: boolean
    no_mutation: true
  }
  generated_by: {
    source: 'model' | 'deterministic'
    model: string | null
    error: string | null
  }
}

export interface CapabilityRetrievalEvidence {
  source: 'tenant_email_message' | 'provided_items'
  table: 'email_message' | null
  source_row_count: number
  matched_row_count: number
  analyzed_row_count: number
  page_size: number
  max_rows: number
  has_more: boolean
  coverage_status: 'complete' | 'partial' | 'empty'
  retrieved_at: string
  sample_strategy: 'data_plan_predicate_scan' | 'provided_items'
  query_strategy: string
  query_hash: string
  tenant_scoped: true
  synthetic_fixture: false
  fields: string[]
  signal_terms: string[]
  warnings: string[]
}

export interface CapabilityGapEvaluatorInput {
  tenant_id: string
  user_id: string
  user_message: string
  mode: ToolResolveMode
  route?: string | null
  selected_entity?: Record<string, unknown> | null
  active_tools: InjectedTool[]
  tool_router_result?: {
    candidates: ToolCandidateLog[]
    accepted: ToolCandidateLog[]
  } | null
}

export interface CapabilityGapEvaluatorResult {
  can_execute_with_existing_tools: boolean
  should_start_capability_run: boolean
  reason: string
  missing_capabilities: string[]
  recommended_run_type: 'capability_build' | null
  safe_initial_mode: 'analyze_only' | 'dry_run_only'
  risk_level: CapabilityRiskLevel
  side_effect_level: CapabilitySideEffectLevel
  requires_persistent_state: boolean
  requires_verification: boolean
  requires_new_tool: boolean
  detected_domain: string | null
  detected_objects: string[]
  detected_side_effects: string[]
  detected_volume: 'unknown' | 'low' | 'medium' | 'high'
  confidence: number
  capability_build_plan?: CapabilityBuildPlan | null
}

export interface CreateCapabilityDemandInput {
  tenant_id: string
  user_id?: string | null
  source_message_id?: string | null
  source_agent_run_id?: string | null
  raw_request: string
  evaluation: CapabilityGapEvaluatorResult
}

export interface CapabilitySpec {
  slug: string
  name: string
  description: string
  capability_type: CapabilitiesTable['capability_type']
  runtime_type: CapabilityRuntimeType
  artifact_type: CapabilityArtifactType
  input_schema: Record<string, unknown>
  output_schema: Record<string, unknown>
  risk_level: CapabilityRiskLevel
  side_effect_level: CapabilitySideEffectLevel
  autonomy_level: CapabilityAutonomyLevel
  required_tools: string[]
  required_permissions: string[]
  required_data_sources: string[]
  execution_policy: Record<string, unknown>
  sandbox_policy: Record<string, unknown>
  evaluator_policy: Record<string, unknown>
  promotion_policy: Record<string, unknown>
  test_plan: Array<Record<string, unknown>>
  failure_modes: string[]
}

export interface CapabilityBuildContext {
  capability: CapabilitiesTable
  version: CapabilityVersionsTable
  attempt: CapabilityAttemptsTable
  spec: CapabilitySpec
}

export interface GeneratedArtifact {
  artifact_type: CapabilityArtifactType
  language: string | null
  runtime: string
  content: string
  entrypoint: string | null
  dependencies: string[]
  input_schema: Record<string, unknown>
  output_schema: Record<string, unknown>
  permissions_requested: string[]
}

export interface StaticAnalysisResult {
  passed: boolean
  issues: string[]
  risk_flags: string[]
  metadata: Record<string, unknown>
}

export interface SandboxExecutionResult {
  success: boolean
  output_json: Record<string, unknown> | null
  logs_ref: string | null
  duration_ms: number
  error: string | null
  resource_usage: Record<string, unknown>
}

export interface CapabilityRunSummary {
  run_id?: string
  run_status?: string
  demand_id?: string | null
  build_state?: 'pending' | 'running' | 'completed' | 'failed' | 'stale_failed' | 'missing_summary'
  failure_code?: string | null
  failure_message?: string | null
  capability_id: string | null
  capability_version_id: string | null
  attempt_id: string | null
  capability_name: string | null
  capability_slug: string | null
  runtime_type: CapabilityRuntimeType | null
  risk_level: CapabilityRiskLevel | null
  side_effect_level: CapabilitySideEffectLevel | null
  autonomy_level: CapabilityAutonomyLevel | null
  tests_passed: number
  tests_failed: number
  evaluator_score: number | null
  promotion_status: string | null
  last_failure_reason: string | null
  next_action: string | null
  data_plan?: CapabilityDataPlan | null
  retrieval_evidence?: CapabilityRetrievalEvidence | null
  capability_build_plan?: CapabilityBuildPlan | null
  builder_setting?: {
    setting_id: string
    name: string
    config_hash: string
    status: string
    config_version: string
    step_count: number
    is_builtin_default: boolean
  } | null
  attempt_loop?: {
    status: 'passed' | 'blocked'
    attempt_count: number
    max_attempts: number
    sleep_ms: number
    blocked_reason: string | null
    attempts: Array<{
      attempt_id: string
      attempt_number: number
      status: string
      test_id: string | null
      test_passed: boolean
      evaluator_score: number | null
      issues: string[]
      required_changes: string[]
    }>
  } | null
  capability_chain?: Array<{
    capability_id: string
    capability_version_id: string
    attempt_id: string | null
    attempt_count?: number
    max_attempts?: number
    builder_setting_id?: string | null
    builder_config_hash?: string | null
    builder_step_id?: string | null
    builder_loop_id?: string | null
    capability_name: string
    capability_slug: string
    role: CapabilityBuildPlanStepRole | string
    side_effect_level: CapabilitySideEffectLevel
    status: string
    next_action: string | null
  }>
}
