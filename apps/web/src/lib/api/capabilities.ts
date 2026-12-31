import { getApiBaseUrl } from '../api-config'
import { normalizeApiError } from '../api-error'
import { getAuthHeaders } from '../auth-utils'

export interface CapabilityDemand {
  id: string
  tenant_id: string
  user_id: string | null
  source_message_id: string | null
  source_agent_run_id: string | null
  raw_request: string
  normalized_intent: string
  detected_domain: string | null
  detected_objects: unknown[]
  detected_side_effects: unknown[]
  detected_volume: string
  requires_persistent_state: boolean
  requires_new_tool: boolean
  requires_verification: boolean
  can_execute_with_existing_tools: boolean
  missing_capabilities: unknown[]
  risk_assessment: Record<string, unknown>
  status: string
  linked_capability_id: string | null
  confidence: string | number | null
  created_at: string
  updated_at: string
}

export interface CapabilityRecord {
  id: string
  tenant_id: string
  slug: string
  name: string
  description: string
  capability_type: string
  owner_scope: string
  current_version_id: string | null
  status: string
  created_from_demand_id: string | null
  created_from_agent_run_id: string | null
  created_by_principal_type: string
  created_by_principal_id: string | null
  created_at: string
  updated_at: string
}

export interface CapabilityDemandCreateResult {
  demand_id: string
  status: string
  should_start_capability_run: boolean
  evaluation: {
    reason: string
    risk_level: string
    side_effect_level: string
    missing_capabilities: string[]
    detected_objects: string[]
    detected_side_effects: string[]
    confidence: number
  }
  run_id: string | null
}

export interface CapabilityRunSummary {
  content_restricted?: boolean
  duration_ms?: number
  run_id?: string
  run_status?: string
  demand_id?: string | null
  build_state?: string | null
  failure_code?: string | null
  failure_message?: string | null
  capability_id: string | null
  capability_version_id: string | null
  attempt_id: string | null
  capability_name: string
  capability_slug: string
  runtime_type: string
  risk_level: string
  side_effect_level: string
  autonomy_level: string
  tests_passed: number
  tests_failed: number
  evaluator_score: number | null
  promotion_status: string | null
  last_failure_reason: string | null
  next_action: string | null
  data_plan?: Record<string, unknown> | null
  retrieval_evidence?: Record<string, unknown> | null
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
  capability_chain?: CapabilityChainItem[]
}

export interface CapabilityBuildPlan {
  workflow_id: string
  demand_id: string
  strategy: string
  summary: string
  safety_policy: Record<string, unknown>
  steps: Array<{
    id: string
    role: string
    title: string
    description: string
    depends_on: string[]
    capability_slug: string
    promotion_target: string
  }>
}

export interface CapabilityChainItem {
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
  role: string
  side_effect_level: string
  status: string
  next_action: string | null
}

export interface CapabilityVersion {
  id: string
  tenant_id: string
  capability_id: string
  version: number
  status: string
  runtime_type: string
  artifact_type: string
  input_schema: Record<string, unknown>
  output_schema: Record<string, unknown>
  required_tools: string[]
  required_permissions: string[]
  required_data_sources: string[]
  risk_level: string
  side_effect_level: string
  autonomy_level: string
  execution_policy: Record<string, unknown>
  sandbox_policy: Record<string, unknown>
  evaluator_policy: Record<string, unknown>
  promotion_policy: Record<string, unknown>
  score_overall: string | number | null
  score_success: string | number | null
  score_safety: string | number | null
  score_reusability: string | number | null
  score_cost_efficiency: string | number | null
  score_determinism: string | number | null
  score_maintainability: string | number | null
  created_at: string
  updated_at: string
}

export interface CapabilityEvaluation {
  id: string
  tenant_id: string
  capability_id: string
  capability_version_id: string
  attempt_id: string | null
  evaluator_type: string
  passed: boolean
  score: string | number | null
  issues: unknown
  required_changes: unknown
  risk_flags: unknown
  promotion_recommendation: string | null
  created_at: string
}

export interface CapabilityDetail {
  capability: CapabilityRecord
  current_version: CapabilityVersion | null
  latest_evaluations: CapabilityEvaluation[]
  usage_summary: {
    usage_count: string | number
    success_count: string | number
  }
}

export interface CapabilityArtifactEvidence {
  id: string
  tenant_id: string
  capability_id: string
  capability_version_id: string
  attempt_id: string | null
  artifact_type: string
  language: string | null
  runtime: string | null
  content_hash: string
  entrypoint: string | null
  dependencies: unknown
  input_schema: Record<string, unknown>
  output_schema: Record<string, unknown>
  permissions_requested: string[]
  static_analysis_result: unknown
  created_at: string
}

export interface CapabilityArtifactContent extends CapabilityArtifactEvidence {
  content: string
}

export interface CapabilityTestResult {
  id: string
  tenant_id: string
  capability_id: string
  capability_version_id: string
  attempt_id: string | null
  test_type: string
  test_input: unknown
  expected_output: unknown
  actual_output: unknown
  passed: boolean
  score: string | number | null
  error: string | null
  logs_ref: string | null
  duration_ms: number | null
  cost_estimate_microcents: number
  created_at: string
}

export interface CapabilityTestLogs {
  test_id: string
  capability_id: string
  capability_version_id: string
  attempt_id: string | null
  test_type: string
  created_at: string
  stdout: string
  stderr: string
  stdout_bytes: number
  stderr_bytes: number
  stdout_truncated: boolean
  stderr_truncated: boolean
  max_stream_bytes: number
}

export interface CapabilityUsage {
  id: string
  tenant_id: string
  capability_id: string
  capability_version_id: string
  agent_run_id: string | null
  user_id: string | null
  input_hash: string
  output_hash: string | null
  success: boolean
  evaluator_score: string | number | null
  user_feedback: unknown
  error: string | null
  latency_ms: number | null
  cost_estimate_microcents: number
  created_at: string
}

export interface CapabilityPromotion {
  id: string
  tenant_id: string
  capability_id: string
  capability_version_id: string
  from_level: string
  to_level: string
  requested_by_agent_run_id: string | null
  approved_by_principal_type: string | null
  approved_by_principal_id: string | null
  status: string
  promotion_reason: string
  evidence: unknown
  created_at: string
  approved_at: string | null
}

export interface CapabilityExecutionResult {
  capability_id: string
  capability_version_id: string
  result: {
    success: boolean
    output_json: Record<string, unknown> | null
    logs_ref: string | null
    duration_ms: number
    error: string | null
    resource_usage: Record<string, unknown>
  }
  usage: CapabilityUsage
}

export interface CapabilitySideEffectPreviewResult {
  test: CapabilityTestResult
  evaluation: CapabilityEvaluation
  core_result: Record<string, unknown>
  approval_choice_snapshot?: {
    approval_revision_token: string
    approval_source_hash: string
  } | null
}

export type CapabilityBuilderSettingStatus = 'draft' | 'active' | 'archived'
export type CapabilityBuilderFieldType =
  | 'text'
  | 'textarea'
  | 'number'
  | 'boolean'
  | 'json'
  | 'select'

export interface CapabilityBuilderPromptConfig {
  id: string
  label: string
  system_template: string
  user_template: string
  variables: string[]
  output_schema_json: Record<string, unknown>
}

export interface CapabilityBuilderFieldConfig {
  key: string
  label: string
  type: CapabilityBuilderFieldType
  required: boolean
  default_value: unknown
  help_text: string
  options?: string[]
}

export interface CapabilityBuilderLoopConfig {
  id: string
  label: string
  max_attempts: number
  sleep_ms: number
  fields: CapabilityBuilderFieldConfig[]
  quality_gates: string[]
  required_evidence: string[]
  prompts: CapabilityBuilderPromptConfig[]
}

export interface CapabilityBuilderStepConfig {
  id: string
  enabled: boolean
  role: string
  title: string
  objective: string
  loops: CapabilityBuilderLoopConfig[]
}

export interface CapabilityBuilderConfig {
  version: '2026-05-14.v1'
  steps: CapabilityBuilderStepConfig[]
}

export interface CapabilityBuilderSetting {
  id: string
  tenant_id: string
  name: string
  description: string | null
  status: CapabilityBuilderSettingStatus
  is_builtin_default: boolean
  config_json: CapabilityBuilderConfig
  config_hash: string
  created_by_user_id: string | null
  activated_at: string | null
  created_at: string
  updated_at: string
}

export interface CapabilityBuilderSettingsState {
  settings: CapabilityBuilderSetting[]
  active_setting: CapabilityBuilderSetting | null
  empty_config: CapabilityBuilderConfig
  default_setting: CapabilityBuilderSetting | null
}

class CapabilityRequestError extends Error {
  readonly code: string
  readonly status: number

  constructor(input: { code: string; message: string; status: number }) {
    super(input.message)
    this.name = 'CapabilityRequestError'
    this.code = input.code
    this.status = input.status
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const authHeaders = (await getAuthHeaders()) as Record<string, string>
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers: {
      ...authHeaders,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...((init?.headers as Record<string, string> | undefined) || {}),
    },
    cache: 'no-store',
  })

  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`
    let payload: unknown
    try {
      payload = await response.json()
      if (
        payload &&
        typeof payload === 'object' &&
        'error' in payload &&
        (payload as { error?: unknown }).error
      ) {
        const error = (payload as { error: unknown }).error
        message =
          typeof error === 'string'
            ? error
            : String(
                error && typeof error === 'object' && 'message' in error
                  ? (error as { message?: unknown }).message || error
                  : error
              )
      }
    } catch {
      // keep status fallback
    }
    const normalized = normalizeApiError(payload, response.status)
    throw new CapabilityRequestError({
      code: normalized.code,
      message,
      status: response.status,
    })
  }

  return response.json()
}

export async function listCapabilityDemands(input?: {
  status?: string
  limit?: number
}): Promise<CapabilityDemand[]> {
  const params = new URLSearchParams()
  if (input?.status && input.status !== 'all') params.set('status', input.status)
  if (input?.limit) params.set('limit', String(input.limit))
  const suffix = params.toString() ? `?${params.toString()}` : ''
  const response = await requestJson<{ demands: CapabilityDemand[] }>(
    `/api/capabilities/demands${suffix}`
  )
  return response.demands
}

export async function getCapabilityBuilderSettingsState(): Promise<CapabilityBuilderSettingsState> {
  return requestJson('/api/capabilities/builder-settings')
}

export async function getCapabilityBuilderSetting(
  settingId: string
): Promise<CapabilityBuilderSetting> {
  const response = await requestJson<{ setting: CapabilityBuilderSetting }>(
    `/api/capabilities/builder-settings/${settingId}`
  )
  return response.setting
}

export async function createCapabilityBuilderSetting(input: {
  name: string
  description?: string | null
  config_json: CapabilityBuilderConfig
}): Promise<CapabilityBuilderSetting> {
  const response = await requestJson<{ setting: CapabilityBuilderSetting }>(
    '/api/capabilities/builder-settings',
    {
      method: 'POST',
      body: JSON.stringify(input),
    }
  )
  return response.setting
}

export async function updateCapabilityBuilderSetting(input: {
  settingId: string
  name: string
  description?: string | null
  config_json: CapabilityBuilderConfig
}): Promise<CapabilityBuilderSetting> {
  const response = await requestJson<{ setting: CapabilityBuilderSetting }>(
    `/api/capabilities/builder-settings/${input.settingId}`,
    {
      method: 'PUT',
      body: JSON.stringify({
        name: input.name,
        description: input.description ?? null,
        config_json: input.config_json,
      }),
    }
  )
  return response.setting
}

export async function activateCapabilityBuilderSetting(
  settingId: string
): Promise<CapabilityBuilderSetting> {
  const response = await requestJson<{ setting: CapabilityBuilderSetting }>(
    `/api/capabilities/builder-settings/${settingId}/activate`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  )
  return response.setting
}

export async function seedDefaultCapabilityBuilderSetting(): Promise<{
  setting: CapabilityBuilderSetting
  state: CapabilityBuilderSettingsState
}> {
  return requestJson('/api/capabilities/builder-settings/seed-default', {
    method: 'POST',
    body: JSON.stringify({}),
  })
}

export async function listCapabilities(input?: {
  status?: string
  type?: string
  ownerScope?: string
  search?: string
  limit?: number
}): Promise<CapabilityRecord[]> {
  const params = new URLSearchParams()
  if (input?.status && input.status !== 'all') params.set('status', input.status)
  if (input?.type && input.type !== 'all') params.set('type', input.type)
  if (input?.ownerScope && input.ownerScope !== 'all') params.set('owner_scope', input.ownerScope)
  if (input?.search?.trim()) params.set('search', input.search.trim())
  if (input?.limit) params.set('limit', String(input.limit))
  const suffix = params.toString() ? `?${params.toString()}` : ''
  const response = await requestJson<{ capabilities: CapabilityRecord[] }>(
    `/api/capabilities${suffix}`
  )
  return response.capabilities
}

export async function getCapabilityDetail(capabilityId: string): Promise<CapabilityDetail> {
  return requestJson(`/api/capabilities/${capabilityId}`)
}

export async function listCapabilityVersions(capabilityId: string): Promise<CapabilityVersion[]> {
  const response = await requestJson<{ versions: CapabilityVersion[] }>(
    `/api/capabilities/${capabilityId}/versions`
  )
  return response.versions
}

export async function listCapabilityArtifacts(
  capabilityId: string
): Promise<CapabilityArtifactEvidence[]> {
  const response = await requestJson<{ artifacts: CapabilityArtifactEvidence[] }>(
    `/api/capabilities/${capabilityId}/artifacts`
  )
  return response.artifacts
}

export async function getCapabilityArtifactContent(
  capabilityId: string,
  artifactId: string
): Promise<CapabilityArtifactContent> {
  const response = await requestJson<{ artifact: CapabilityArtifactContent }>(
    `/api/capabilities/${capabilityId}/artifacts/${artifactId}/content`
  )
  return response.artifact
}

export async function listCapabilityTests(capabilityId: string): Promise<CapabilityTestResult[]> {
  const response = await requestJson<{ tests: CapabilityTestResult[] }>(
    `/api/capabilities/${capabilityId}/tests`
  )
  return response.tests
}

export async function getCapabilityTestLogs(
  capabilityId: string,
  testId: string
): Promise<CapabilityTestLogs> {
  const response = await requestJson<{ logs: CapabilityTestLogs }>(
    `/api/capabilities/${capabilityId}/tests/${testId}/logs`
  )
  return response.logs
}

export async function listCapabilityEvaluations(
  capabilityId: string
): Promise<CapabilityEvaluation[]> {
  const response = await requestJson<{ evaluations: CapabilityEvaluation[] }>(
    `/api/capabilities/${capabilityId}/evaluations`
  )
  return response.evaluations
}

export async function listCapabilityUsages(capabilityId: string): Promise<CapabilityUsage[]> {
  const response = await requestJson<{ usages: CapabilityUsage[] }>(
    `/api/capabilities/${capabilityId}/usages`
  )
  return response.usages
}

export async function listCapabilityPromotions(
  capabilityId: string
): Promise<CapabilityPromotion[]> {
  const response = await requestJson<{ promotions: CapabilityPromotion[] }>(
    `/api/capabilities/${capabilityId}/promotions`
  )
  return response.promotions
}

export async function createCapabilityDemand(input: {
  raw_request: string
  start_run: boolean
  route?: string
}): Promise<CapabilityDemandCreateResult> {
  return requestJson('/api/capabilities/demands', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export async function startCapabilityDemandRun(input: {
  demandId: string
  maxSteps?: number
  reuseExistingCapability?: boolean
}): Promise<{ run_id: string; status: string }> {
  return requestJson(`/api/capabilities/demands/${input.demandId}/runs`, {
    method: 'POST',
    body: JSON.stringify({
      max_steps: input.maxSteps ?? 20,
      budget_limit_microcents: 0,
      reuse_existing_capability: input.reuseExistingCapability ?? false,
    }),
  })
}

export async function processAgenticRun(runId: string): Promise<Record<string, unknown>> {
  return requestJson(`/api/agentic/runs/${runId}/process`, {
    method: 'POST',
    body: JSON.stringify({}),
  })
}

export async function getCapabilityRunSummary(runId: string): Promise<CapabilityRunSummary | null> {
  try {
    const response = await requestJson<{ summary: CapabilityRunSummary }>(
      `/api/capabilities/runs/${runId}/summary`
    )
    return response.summary
  } catch (error) {
    if (
      error instanceof CapabilityRequestError &&
      (error.code === 'NOT_FOUND' || error.status === 404)
    ) {
      return null
    }
    throw error
  }
}

export async function requestCapabilityPromotion(input: {
  capabilityId: string
  capabilityVersionId: string
  reason: string
  toLevel?: string
  evidence?: Record<string, unknown>
}): Promise<CapabilityPromotion> {
  const response = await requestJson<{ promotion: CapabilityPromotion }>(
    `/api/capabilities/${input.capabilityId}/promotions`,
    {
      method: 'POST',
      body: JSON.stringify({
        capability_version_id: input.capabilityVersionId,
        to_level: input.toLevel ?? 'private_readonly',
        reason: input.reason,
        evidence: input.evidence,
      }),
    }
  )
  return response.promotion
}

export async function createCapabilitySideEffectPreview(input: {
  capabilityId: string
  capabilityVersionId: string
  intent: { intent: string; payload: Record<string, unknown> }
  rollbackMetadata?: Record<string, unknown>
  verificationMetadata?: Record<string, unknown>
}): Promise<CapabilitySideEffectPreviewResult> {
  return requestJson(`/api/capabilities/${input.capabilityId}/side-effects/preview`, {
    method: 'POST',
    body: JSON.stringify({
      capability_version_id: input.capabilityVersionId,
      intent: input.intent,
      rollback_metadata: input.rollbackMetadata,
      verification_metadata: input.verificationMetadata,
      require_approval: true,
    }),
  })
}

export async function executeCapability(input: {
  capabilityId: string
  capabilityVersionId?: string
  input: Record<string, unknown>
}): Promise<CapabilityExecutionResult> {
  return requestJson(`/api/capabilities/${input.capabilityId}/executions`, {
    method: 'POST',
    body: JSON.stringify({
      capability_version_id: input.capabilityVersionId,
      input: input.input,
    }),
  })
}
