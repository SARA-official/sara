import { z } from 'zod'
import type { AIUsageReconciliationState } from '../../../config/database'

export const AI_USAGE_ACCOUNTING_SCHEMA = 'sara.ai-usage-accounting.v1' as const
export const AI_USAGE_ACCOUNTING_EXPORT_SCHEMA = 'sara.ai-usage-accounting-export.v1' as const

export type AIUsageAccountingScope = 'tenant' | 'platform'
export type AIUsageTimeBucket = 'hour' | 'day' | 'month'
export type AIUsageQualityLabel = 'complete' | 'partial' | 'unknown'

const safeIdentifier = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/=@+-]*$/)

const rawQuerySchema = z
  .object({
    from: z.string().datetime({ offset: true }),
    to: z.string().datetime({ offset: true }),
    bucket: z.enum(['hour', 'day', 'month']).default('day'),
    provider: safeIdentifier.optional(),
    model: safeIdentifier.optional(),
    workload: safeIdentifier.optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    tenant_id: z.string().uuid().optional(),
    unmatched_limit: z.coerce.number().int().min(1).max(500).default(100),
  })
  .strict()

export interface AIUsageAccountingQuery {
  scope: AIUsageAccountingScope
  tenantId: string | null
  from: Date
  to: Date
  bucket: AIUsageTimeBucket
  provider: string | null
  model: string | null
  workload: string | null
  currency: string | null
  unmatchedLimit: number
}

export class AIUsageAccountingContractError extends Error {
  readonly code = 'INVALID_AI_USAGE_QUERY'

  constructor(message: string) {
    super(message)
    this.name = 'AIUsageAccountingContractError'
  }
}

export function parseAIUsageAccountingQuery(input: {
  raw: unknown
  scope: AIUsageAccountingScope
  authenticatedTenantId: string | null
}): AIUsageAccountingQuery {
  const parsed = rawQuerySchema.safeParse(input.raw)
  if (!parsed.success) {
    throw new AIUsageAccountingContractError(parsed.error.issues[0]?.message ?? 'Invalid query')
  }
  if (input.scope === 'tenant' && parsed.data.tenant_id) {
    throw new AIUsageAccountingContractError('Tenant usage queries cannot select another tenant')
  }
  if (input.scope === 'tenant' && !input.authenticatedTenantId) {
    throw new AIUsageAccountingContractError('An active tenant is required')
  }

  const from = new Date(parsed.data.from)
  const to = new Date(parsed.data.to)
  const durationMs = to.getTime() - from.getTime()
  if (!(durationMs > 0)) {
    throw new AIUsageAccountingContractError('to must be later than from')
  }
  if (durationMs > 366 * 24 * 60 * 60 * 1000) {
    throw new AIUsageAccountingContractError('Usage query windows cannot exceed 366 days')
  }
  if (
    input.scope === 'platform' &&
    parsed.data.bucket === 'hour' &&
    durationMs > 31 * 24 * 60 * 60 * 1000
  ) {
    throw new AIUsageAccountingContractError(
      'Platform hourly usage query windows cannot exceed 31 days'
    )
  }

  return {
    scope: input.scope,
    tenantId:
      input.scope === 'tenant' ? input.authenticatedTenantId : (parsed.data.tenant_id ?? null),
    from,
    to,
    bucket: parsed.data.bucket,
    provider: parsed.data.provider ?? null,
    model: parsed.data.model ?? null,
    workload: parsed.data.workload ?? null,
    currency: parsed.data.currency ?? null,
    unmatchedLimit: parsed.data.unmatched_limit,
  }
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

export interface AIUsageReconciliationSummary {
  counts: AIUsageReconciliationCounts
  last_evidence_at: string | null
  reconciled_through: string | null
  unresolved_since: string | null
  lag_seconds: number | null
  lag_as_of: string
  lag_basis: 'earliest_unresolved' | 'latest_resolved' | 'unknown'
  quality: AIUsageQualityLabel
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

export type AIUsageLiabilityQuality = 'known' | 'partial' | 'unknown'

export interface AIUsageReservationStatus {
  tenant_id: string | null
  currency: string
  lifecycle_counts: Record<AIUsageReservationLifecycleState, number>
  liability_quality_counts: Record<AIUsageLiabilityQuality, number>
  known_liability_amount_micros: string | null
  quality: AIUsageQualityLabel
}

export type AIUsagePricePrecedence =
  | 'tenant_credential_override'
  | 'tenant_default_override'
  | 'platform_credential_default'
  | 'platform_default'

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
  precedence: AIUsagePricePrecedence
  source_kind: 'provider_public' | 'provider_reported' | 'contract' | 'manual' | 'migration'
  source_revision: string
  effective_from: string
  effective_until: string
}

export interface AIUsageAccountingReport {
  schema: typeof AI_USAGE_ACCOUNTING_SCHEMA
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
  reconciliation: AIUsageReconciliationSummary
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
