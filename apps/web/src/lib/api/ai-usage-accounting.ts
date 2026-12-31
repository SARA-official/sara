import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'

export type AIUsageAccountingScope = 'tenant' | 'platform'
export type AIUsageTimeBucket = 'hour' | 'day' | 'month'
export type AIUsageQualityLabel = 'complete' | 'partial' | 'unknown'

/** The most unmatched records one report carries (Core's maximum); Core names no total beyond it. */
export const AI_USAGE_UNMATCHED_LIMIT = 500

export interface AIUsageAccountingFilters {
  from: string
  to: string
  bucket: AIUsageTimeBucket
  provider?: string | null
  model?: string | null
  workload?: string | null
  currency?: string | null
  tenantId?: string | null
  unmatchedLimit?: number
}

export interface AIUsageCoverage {
  attempt_count: number
  terminal_known_count: number
  usage_known_count: number
  usage_unknown_count: number
  cost_known_count: number
  cost_unknown_count: number
  reconciliation_known_count: number
  reconciliation_unknown_count: number
  usage_coverage_bps: number
  cost_coverage_bps: number
  reconciliation_coverage_bps: number
  usage_quality: AIUsageQualityLabel
  cost_quality: AIUsageQualityLabel
  reconciliation_quality: AIUsageQualityLabel
}

export interface AIUsageTokens {
  input: string
  cached_input: string
  cache_write_input: string
  output: string
  reasoning: string
  total: string
  audio_input: string
  audio_output: string
}

export interface AIUsageOtherUnits {
  item_count: string | null
}

export interface AIUsageCostBreakdown {
  currency: string | null
  estimated_amount_micros: string
  provider_reported_amount_micros: string
  reconciled_amount_micros: string
  adjustment_amount_micros: string
  effective_amount_micros: string | null
  estimated_event_count: number
  provider_reported_event_count: number
  reconciled_event_count: number
  adjustment_event_count: number
  unknown_event_count: number
}

export type AIUsageReconciliationState =
  | 'exact'
  | 'probable'
  | 'unmatched'
  | 'disputed'
  | 'delayed'
  | 'adjusted'

export type AIUsageReconciliationCounts = Record<AIUsageReconciliationState, number>

export interface AIUsageAccountingGroup {
  bucket_start: string
  bucket_end: string
  tenant_id: string | null
  provider: string
  model: string
  workload: string
  attempts: {
    total: number
    succeeded: number
    failed: number
    timed_out: number
    cancelled: number
    terminal_unknown: number
  }
  tokens: AIUsageTokens
  other_units: AIUsageOtherUnits
  coverage: AIUsageCoverage
  costs: AIUsageCostBreakdown[]
  reconciliation: AIUsageReconciliationCounts
}

export interface AIUsageUnmatchedRecord {
  item_id: string
  tenant_id: string | null
  provider: string
  credential_alias: string | null
  provider_record_id: string
  provider_request_id: string | null
  reported_model: string | null
  sku: string
  unit: string
  quantity: string | null
  amount_micros: string | null
  currency: string | null
  occurred_at: string
  evidence_available_at: string
  reconciliation_state: 'unmatched' | 'disputed' | 'delayed'
  reason_code: string
  observed_at: string
  lag_seconds: number
}

export interface AIBudgetObservationStatus {
  tenant_id: string
  budget_key: string
  currency: string
  policy_version_id: string
  current_policy_version_id: string
  contributing_policy_version_ids: string[]
  policy_scope: 'platform' | 'tenant'
  mode: 'observe' | 'warn' | 'enforce'
  enforcement_active: boolean
  would_block: boolean
  period_kind: 'day' | 'month'
  period_timezone: 'UTC'
  period_from: string
  period_until: string
  limit_micros: string
  warning_threshold_bps: number
  known_amount_micros: string
  remaining_known_micros: string
  known_liability_amount_micros: string
  unknown_liability_count: number
  liability_quality: AIUsageQualityLabel
  utilization_bps: number
  unknown_attempt_count: number
  status: 'within' | 'warning' | 'exceeded' | 'unknown'
}

export type AIUsageReservationLifecycleState =
  | 'reserve'
  | 'settle'
  | 'release'
  | 'expire'
  | 'unknown-liability'

export interface AIUsageReservationStatus {
  tenant_id: string | null
  currency: string
  lifecycle_counts: Record<AIUsageReservationLifecycleState, number>
  liability_quality_counts: Record<'known' | 'partial' | 'unknown', number>
  known_liability_amount_micros: string | null
  quality: AIUsageQualityLabel
}

export interface AIUsageEffectivePriceVersion {
  price_version_id: string
  scope: 'platform' | 'tenant'
  tenant_id: string | null
  provider: string
  model: string
  protocol: string
  sku: string
  unit: string
  currency: string
  rate_micros: string
  unit_quantity: string
  credential_alias: string | null
  credential_scope: 'all_credentials' | 'specific_credential'
  precedence:
    | 'tenant_credential_override'
    | 'tenant_default_override'
    | 'platform_credential_default'
    | 'platform_default'
  source_kind: 'provider_public' | 'provider_reported' | 'contract' | 'manual' | 'migration'
  source_revision: string
  effective_from: string
  effective_until: string
}

export interface AIUsageAccountingReport {
  schema: 'sara.ai-usage-accounting.v1'
  scope: AIUsageAccountingScope
  generated_at: string
  query: {
    tenant_id: string | null
    from: string
    to: string
    bucket: AIUsageTimeBucket
    provider: string | null
    model: string | null
    workload: string | null
    currency: string | null
    timezone: 'UTC'
  }
  coverage: AIUsageCoverage
  reconciliation: {
    counts: AIUsageReconciliationCounts
    last_evidence_at: string | null
    reconciled_through: string | null
    unresolved_since: string | null
    lag_seconds: number | null
    lag_as_of: string
    lag_basis: 'earliest_unresolved' | 'latest_resolved' | 'unknown'
    quality: AIUsageQualityLabel
  }
  budget_observation: {
    mode: 'observe/warn' | 'enforce' | 'mixed'
    enforcement_active: boolean
    statuses: AIBudgetObservationStatus[]
  }
  reservation_observation: {
    mode: 'observe/warn' | 'enforce' | 'mixed'
    enforcement_active: boolean
    statuses: AIUsageReservationStatus[]
  }
  platform_policy: {
    available: boolean
    pricing_as_of: string | null
    pricing_versions: AIUsageEffectivePriceVersion[]
  }
  groups: AIUsageAccountingGroup[]
  unmatched_records: AIUsageUnmatchedRecord[]
}

export class AIUsageAccountingRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'AIUsageAccountingRequestError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu

function requestedTenantId(filters: AIUsageAccountingFilters): string | null {
  return filters.tenantId?.trim() || null
}

function expectedPlatformTarget(filters: AIUsageAccountingFilters): string {
  const tenantId = requestedTenantId(filters)
  return tenantId ? `tenant:${tenantId}` : 'platform:all'
}

function isTenantTarget(value: string | null): boolean {
  return Boolean(value?.startsWith('tenant:') && UUID_PATTERN.test(value.slice('tenant:'.length)))
}

function invalidResponse(message = 'The usage service returned an invalid report.') {
  return new AIUsageAccountingRequestError(502, 'INVALID_AI_USAGE_RESPONSE', message)
}

function responseRowsMatchTarget(
  payload: Record<string, unknown>,
  targetTenantId: string | null,
  platformAggregate: boolean
): boolean {
  const budget = payload.budget_observation
  const reservations = payload.reservation_observation
  const policy = payload.platform_policy
  if (
    !Array.isArray(payload.groups) ||
    !Array.isArray(payload.unmatched_records) ||
    !isRecord(budget) ||
    !Array.isArray(budget.statuses) ||
    !isRecord(reservations) ||
    !Array.isArray(reservations.statuses) ||
    !isRecord(policy) ||
    !Array.isArray(policy.pricing_versions)
  ) {
    return false
  }
  if (platformAggregate) {
    return (
      payload.groups.every((row) => isRecord(row) && row.tenant_id === null) &&
      budget.statuses.length === 0 &&
      reservations.statuses.every((row) => isRecord(row) && row.tenant_id === null) &&
      payload.unmatched_records.every((row) => isRecord(row) && row.tenant_id === null) &&
      policy.pricing_versions.every(
        (row) => isRecord(row) && row.scope === 'platform' && row.tenant_id === null
      )
    )
  }
  if (!targetTenantId) return false
  return (
    payload.groups.every((row) => isRecord(row) && row.tenant_id === targetTenantId) &&
    budget.statuses.every((row) => isRecord(row) && row.tenant_id === targetTenantId) &&
    reservations.statuses.every((row) => isRecord(row) && row.tenant_id === targetTenantId) &&
    payload.unmatched_records.every((row) => isRecord(row) && row.tenant_id === targetTenantId) &&
    policy.pricing_versions.every(
      (row) => isRecord(row) && (row.tenant_id === null || row.tenant_id === targetTenantId)
    )
  )
}

function appendOptional(params: URLSearchParams, key: string, value: string | null | undefined) {
  const normalized = value?.trim()
  if (normalized) params.set(key, normalized)
}

export function buildAIUsageAccountingSearchParams(
  scope: AIUsageAccountingScope,
  filters: AIUsageAccountingFilters
): URLSearchParams {
  const params = new URLSearchParams({
    from: filters.from,
    to: filters.to,
    bucket: filters.bucket,
    unmatched_limit: String(filters.unmatchedLimit ?? AI_USAGE_UNMATCHED_LIMIT),
  })
  appendOptional(params, 'provider', filters.provider)
  appendOptional(params, 'model', filters.model)
  appendOptional(params, 'workload', filters.workload)
  appendOptional(params, 'currency', filters.currency?.toUpperCase())
  if (scope === 'platform') appendOptional(params, 'tenant_id', filters.tenantId)
  return params
}

export function buildAIUsageAccountingRequestUrl(
  scope: AIUsageAccountingScope,
  filters: AIUsageAccountingFilters,
  format: 'report' | 'csv' = 'report'
): string {
  const prefix = scope === 'platform' ? '/api/admin/usage/ai' : '/api/usage/ai'
  const path = format === 'csv' ? `${prefix}/export` : prefix
  return `${getApiBaseUrl()}${path}?${buildAIUsageAccountingSearchParams(scope, filters)}`
}

async function responseError(response: Response, fallback: string) {
  const payload = await response.json().catch(() => null)
  const code =
    isRecord(payload) && typeof payload.code === 'string' ? payload.code : 'REQUEST_FAILED'
  const message = isRecord(payload) && typeof payload.error === 'string' ? payload.error : fallback
  return new AIUsageAccountingRequestError(response.status, code, message)
}

export async function getAIUsageAccountingReport(
  scope: AIUsageAccountingScope,
  filters: AIUsageAccountingFilters,
  signal?: AbortSignal
): Promise<AIUsageAccountingReport> {
  const response = await authFetch(buildAIUsageAccountingRequestUrl(scope, filters), {
    cache: 'no-store',
    signal,
  })
  if (!response.ok) {
    throw await responseError(response, `AI usage could not be loaded (${response.status}).`)
  }
  const payload = (await response.json()) as unknown
  if (
    !isRecord(payload) ||
    payload.schema !== 'sara.ai-usage-accounting.v1' ||
    payload.scope !== scope ||
    !isRecord(payload.query)
  ) {
    throw invalidResponse()
  }
  const responseTenantId = payload.query.tenant_id
  if (typeof responseTenantId !== 'string' && responseTenantId !== null) throw invalidResponse()
  if (scope === 'platform' && responseTenantId !== requestedTenantId(filters)) {
    throw invalidResponse('The usage service returned a different workspace target.')
  }
  if (
    scope === 'tenant' &&
    (typeof responseTenantId !== 'string' || !UUID_PATTERN.test(responseTenantId))
  ) {
    throw invalidResponse('The usage service did not confirm the active workspace target.')
  }
  const expectedHeader = responseTenantId ? `tenant:${responseTenantId}` : 'platform:all'
  if (response.headers.get('x-sara-ai-usage-target') !== expectedHeader) {
    throw invalidResponse('The usage response target could not be verified.')
  }
  if (
    !responseRowsMatchTarget(
      payload,
      responseTenantId,
      scope === 'platform' && responseTenantId === null
    )
  ) {
    throw invalidResponse('The usage response contained rows outside the verified target.')
  }
  return payload as unknown as AIUsageAccountingReport
}

function exportFilename(response: Response, scope: AIUsageAccountingScope): string {
  const disposition = response.headers.get('content-disposition') ?? ''
  const match = disposition.match(/filename="([^"\r\n]+)"/u)
  return match?.[1] ?? `sara-ai-usage-${scope}.csv`
}

export async function getAIUsageAccountingCsv(
  scope: AIUsageAccountingScope,
  filters: AIUsageAccountingFilters,
  signal?: AbortSignal
): Promise<{ blob: Blob; filename: string }> {
  const response = await authFetch(buildAIUsageAccountingRequestUrl(scope, filters, 'csv'), {
    cache: 'no-store',
    signal,
  })
  if (!response.ok) {
    throw await responseError(
      response,
      `AI usage export could not be downloaded (${response.status}).`
    )
  }
  const confirmedTarget = response.headers.get('x-sara-ai-usage-target')
  if (
    (scope === 'platform' && confirmedTarget !== expectedPlatformTarget(filters)) ||
    (scope === 'tenant' && !isTenantTarget(confirmedTarget))
  ) {
    throw invalidResponse('The usage export target could not be verified.')
  }
  return { blob: await response.blob(), filename: exportFilename(response, scope) }
}

export function saveAIUsageAccountingCsv(input: { blob: Blob; filename: string }): void {
  const url = URL.createObjectURL(input.blob)
  const link = document.createElement('a')
  link.href = url
  link.download = input.filename
  link.click()
  URL.revokeObjectURL(url)
}

export async function downloadAIUsageAccountingCsv(
  scope: AIUsageAccountingScope,
  filters: AIUsageAccountingFilters
): Promise<void> {
  saveAIUsageAccountingCsv(await getAIUsageAccountingCsv(scope, filters))
}

export type AIBudgetPeriodKind = 'day' | 'month'
export type AICostBudgetKey = 'ai-cost-total' | 'ai-cost-test'
export type AIBudgetPolicyMode = 'observe' | 'warn' | 'enforce'

export interface AIBudgetPolicyVersion {
  id: string
  policy_scope?: 'tenant' | 'platform'
  period_kind: AIBudgetPeriodKind
  limit_micros: string
  warning_threshold_bps: number
  mode: AIBudgetPolicyMode
  effective_from: string
  effective_until: string
  open_ended: boolean
  active: boolean
  source_revision: string
  changed_by: string
  changed_by_name: string | null
  changed_at: string
}

export interface AIBudgetPolicyEditLimits {
  currency: string
  min_limit_usd: string
  max_limit_usd: string
  max_decimal_places: number
  min_warning_threshold_bps: number
  max_warning_threshold_bps: number
  modes: AIBudgetPolicyMode[]
  periods: AIBudgetPeriodKind[]
}

export interface AIBudgetPolicyEditView {
  schema: 'sara.ai-budget-policy-edit.v1'
  tenant_id: string
  budget_key?: AICostBudgetKey
  read_at: string
  limits: AIBudgetPolicyEditLimits
  active: Record<AIBudgetPeriodKind, AIBudgetPolicyVersion | null>
  history: AIBudgetPolicyVersion[]
}

export interface AIBudgetPolicyChange {
  budgetKey?: AICostBudgetKey
  period: AIBudgetPeriodKind
  /** Decimal USD with a dot, at most six decimal places. */
  limitUsd: string
  warningThresholdBps: number
  mode: AIBudgetPolicyMode
}

function isBudgetPolicyEditView(payload: unknown): payload is AIBudgetPolicyEditView {
  return (
    isRecord(payload) &&
    payload.schema === 'sara.ai-budget-policy-edit.v1' &&
    isRecord(payload.limits) &&
    isRecord(payload.active) &&
    Array.isArray(payload.history)
  )
}

export async function getAIBudgetPolicy(signal?: AbortSignal, budgetKey: AICostBudgetKey = 'ai-cost-total'): Promise<AIBudgetPolicyEditView> {
  const response = await authFetch(`${getApiBaseUrl()}/api/usage/ai/budget-policy?budget_key=${budgetKey}`, {
    cache: 'no-store',
    signal,
  })
  if (!response.ok) {
    throw await responseError(response, `The AI budget could not be read (${response.status}).`)
  }
  const payload = (await response.json()) as unknown
  if (!isBudgetPolicyEditView(payload)) throw invalidResponse()
  if ((payload.budget_key ?? 'ai-cost-total') !== budgetKey) throw invalidResponse()
  return payload
}

/**
 * Applies a budget change from now on. `policy` is null only when the change was saved but the
 * read-back failed; the caller must then re-read rather than assume the old values.
 */
export async function changeAIBudgetPolicy(
  change: AIBudgetPolicyChange
): Promise<{ changed: boolean; policy: AIBudgetPolicyEditView | null }> {
  const response = await authFetch(`${getApiBaseUrl()}/api/usage/ai/budget-policy`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      budget_key: change.budgetKey ?? 'ai-cost-total',
      period: change.period,
      limit_usd: change.limitUsd,
      warning_threshold_bps: change.warningThresholdBps,
      mode: change.mode,
    }),
  })
  if (!response.ok) {
    throw await responseError(response, `The AI budget could not be changed (${response.status}).`)
  }
  const payload = (await response.json()) as unknown
  if (!isRecord(payload) || typeof payload.changed !== 'boolean') throw invalidResponse()
  return {
    changed: payload.changed,
    policy: isBudgetPolicyEditView(payload.policy) ? payload.policy : null,
  }
}

export type AIUsageTokenPeriod = 'today' | 'days_7' | 'days_30'

export interface AIUsageTokenPeriodCounts {
  from: string
  calls: number
  /** Calls whose outcome reported token counts; the rest are unknown, not zero. */
  calls_counted: number
  input_tokens: string
  cached_input_tokens: string
  output_tokens: string
  reasoning_tokens: string
  total_tokens: string
  calls_cost_known: number
  known_cost_micros: string
}

export interface AIUsageTokenModelRow {
  provider: string
  model: string
  plan_covered: boolean
  periods: Record<AIUsageTokenPeriod, AIUsageTokenPeriodCounts | null>
}

export interface AIUsageTokenCountsView {
  schema: 'sara.ai-usage-token-counts.v1'
  tenant_id: string
  read_at: string
  timezone: 'UTC'
  period_from: Record<AIUsageTokenPeriod, string>
  models: AIUsageTokenModelRow[]
  control_plane_calls_30d: number
}

export async function getAIUsageTokenCounts(signal?: AbortSignal): Promise<AIUsageTokenCountsView> {
  const response = await authFetch(`${getApiBaseUrl()}/api/usage/ai/token-counts`, {
    cache: 'no-store',
    signal,
  })
  if (!response.ok) {
    throw await responseError(response, `The token counts could not be read (${response.status}).`)
  }
  const payload = (await response.json()) as unknown
  if (
    !isRecord(payload) ||
    payload.schema !== 'sara.ai-usage-token-counts.v1' ||
    !Array.isArray(payload.models) ||
    !isRecord(payload.period_from)
  ) {
    throw invalidResponse()
  }
  return payload as unknown as AIUsageTokenCountsView
}
