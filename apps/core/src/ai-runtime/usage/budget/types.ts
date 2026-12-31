import type { NormalizedProviderUsage, ProviderUsageQuality } from '../providerAttempt'

export type AIBudgetPolicyMode = 'observe' | 'warn' | 'enforce'
export const AI_COST_BUDGET_KEYS = ['ai-cost-total', 'ai-cost-test'] as const
export type AICostBudgetKey = typeof AI_COST_BUDGET_KEYS[number]
export function isAICostBudgetKey(value: string): value is AICostBudgetKey {
  return value === 'ai-cost-total' || value === 'ai-cost-test'
}
export type AIBudgetLiabilityQuality = 'known' | 'partial' | 'unknown'
export type AIBudgetLifecycleState =
  | 'reserve'
  | 'settle'
  | 'release'
  | 'expire'
  | 'unknown-liability'

export interface AIBudgetReservationEstimate {
  sku: string
  unit: string
  quantity: bigint | null
  complete: boolean
  /** Serialized request input bound, priced separately from the native output bound. */
  inputQuantity?: bigint
  /** Request output ceiling or the existing empirical reserve when no designed ceiling exists. */
  outputQuantity?: bigint
}

export interface AIBudgetReservationDecisionRow {
  reservationId: string
  policyVersionId: string
  budgetKey: string
  currency: string
  policyMode: AIBudgetPolicyMode
  periodStart: Date
  periodEnd: Date
  estimateAmountMicros: bigint | null
  estimateQuality: AIBudgetLiabilityQuality
  limitMicros: bigint
  currentKnownLiabilityMicros: bigint
  currentUnknownLiabilityCount: number
  utilizationBps: bigint
  warning: boolean
  wouldBlock: boolean
  decisionQuality: 'complete' | 'partial' | 'unknown'
  duplicate: boolean
}

export interface AIBudgetReservationDecision {
  configured: boolean
  mode: 'observe/warn' | 'enforce'
  enforcementActive: boolean
  wouldBlock: boolean
  quality: 'complete' | 'partial' | 'unknown' | 'unconfigured'
  reservations: AIBudgetReservationDecisionRow[]
}

/**
 * A reservation whose own estimate is known and costs nothing (a plan-covered model, for example).
 * Such a call cannot move a currency budget, so no budget predicate may refuse it — however much
 * other calls have already used in the period. An unknown or partial estimate is never "zero".
 */
export function isKnownZeroCostReservation(
  row: Pick<AIBudgetReservationDecisionRow, 'estimateQuality' | 'estimateAmountMicros'>
): boolean {
  return row.estimateQuality === 'known' && row.estimateAmountMicros === 0n
}

export function isAIBudgetEnforcementDenied(decision: AIBudgetReservationDecision): boolean {
  return decision.reservations.some(
    (row) =>
      row.policyMode === 'enforce' &&
      row.wouldBlock &&
      row.decisionQuality === 'complete' &&
      !isKnownZeroCostReservation(row)
  )
}

export interface AIBudgetReservationDecisionObservation {
  configured: boolean
  policyCount: number
  warningCount: number
  wouldBlockCount: number
  quality: AIBudgetReservationDecision['quality']
  duplicateCount: number
  enforcementActive: boolean
  warningCode: 'AI_BUDGET_COST_UNKNOWN' | null
}

export interface AIBudgetReservationDecisionObserver {
  observe(input: AIBudgetReservationDecisionObservation): Promise<void> | void
}

export type AIBudgetProviderNotDeliveredProofCode =
  | 'transport_not_started'
  | 'cancelled_before_transport'
  /** Provider answered HTTP 429 or 5xx and reported no usage (no completion delivered). */
  | 'provider_error_no_usage'
  /** Provider call timed out with no HTTP response and no usage. */
  | 'provider_timeout_no_response'
  /** Exact provider context-capacity rejection, no completion or reported usage. */
  | 'provider_capacity_rejection_no_usage'

const providerNotDeliveredProofBrand: unique symbol = Symbol('provider-not-delivered-proof')

export interface AIBudgetProviderNotDeliveredProof {
  readonly code: AIBudgetProviderNotDeliveredProofCode
  readonly [providerNotDeliveredProofBrand]: true
}

/**
 * The only construction path for a budget release proof. Callers must classify
 * the provider failure before transport; arbitrary reason strings are not accepted.
 */
export function createAIBudgetProviderNotDeliveredProof(
  code: AIBudgetProviderNotDeliveredProofCode
): AIBudgetProviderNotDeliveredProof {
  const proof: AIBudgetProviderNotDeliveredProof = {
    code,
    [providerNotDeliveredProofBrand]: true,
  }
  return Object.freeze(proof)
}

export interface AIBudgetTransitionRow {
  reservationId: string
  policyVersionId: string
  currency: string
  lifecycleState: AIBudgetLifecycleState
  liabilityAmountMicros: bigint | null
  liabilityQuality: AIBudgetLiabilityQuality
  duplicate: boolean
}

export interface AIBudgetAttemptCostContext {
  tenantId: string
  attemptId: string
  resolvedProvider: string
  credentialAlias: string | null
  exactModel: string
  protocol: string
  lane: string
  startedAt: Date
}

export interface AIBudgetReservationAuthority {
  /** Provisional terminal estimate; never a claim of delivered or metered actual usage. */
  settleRequestBound?(input: {
    tenantId: string
    attemptId: string
    currency: string | null
    observedAt: Date
  }): Promise<AIBudgetTransitionRow[]>
  reserve(input: {
    tenantId: string
    attemptId: string
    idempotencyKey: string
    estimate: AIBudgetReservationEstimate
    reservedAt: Date
  }): Promise<AIBudgetReservationDecisionRow[]>
  transition(input: {
    tenantId: string
    attemptId: string
    currency: string | null
    lifecycleState: 'settle' | 'unknown-liability'
    actualAmountMicros: bigint | null
    costEventCount: number
    reasonCode: string
    observedAt: Date
    idempotencyKey: string
  }): Promise<AIBudgetTransitionRow[]>
  releaseNotDelivered(input: {
    tenantId: string
    attemptId: string
    proofCode: AIBudgetProviderNotDeliveredProofCode
    observedAt: Date
    idempotencyKey: string
  }): Promise<AIBudgetTransitionRow[]>
  expireStale(input: {
    tenantId: string
    reservedBefore: Date
    observedAt: Date
    idempotencyKey: string
    limit: number
  }): Promise<number>
  loadAttemptCostContext(input: {
    tenantId: string
    attemptId: string
  }): Promise<AIBudgetAttemptCostContext>
  listCostCurrencies(input: {
    tenantId: string
    attemptId: string
    context: AIBudgetAttemptCostContext
  }): Promise<string[]>
}

export interface AIBudgetReservationBoundary {
  recoverTerminalReservations?(input: {
    tenantId: string
    reservedBefore: Date
    observedAt?: Date
    limit?: number
    attemptIds?: readonly string[]
  }): Promise<{ recoveredCount: number; failedCount: number; limitReached: boolean;
    releasedCount?: number; settledCount?: number; skippedCount?: number; orphanedCount?: number }>
  reserve(input: {
    tenantId: string
    attemptId: string
    idempotencyKey: string
    estimate: AIBudgetReservationEstimate
    reservedAt?: Date
  }): Promise<AIBudgetReservationDecision>
  settleActual(input: {
    tenantId: string
    attemptId: string
    usage: NormalizedProviderUsage
    usageQuality: ProviderUsageQuality
    observedAt?: Date
  }): Promise<AIBudgetTransitionRow[]>
  retainUnknownLiability(input: {
    tenantId: string
    attemptId: string
    reasonCode: string
    observedAt?: Date
  }): Promise<AIBudgetTransitionRow[]>
  releaseNotDelivered(input: {
    tenantId: string
    attemptId: string
    proof: AIBudgetProviderNotDeliveredProof
    observedAt?: Date
  }): Promise<AIBudgetTransitionRow[]>
  expireStale(input: {
    tenantId: string
    reservedBefore: Date
    observedAt?: Date
    idempotencyKey: string
    limit?: number
  }): Promise<number>
}
