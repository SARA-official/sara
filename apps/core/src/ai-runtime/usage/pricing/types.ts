export const AI_COST_CALCULATION_VERSION = 'ai-cost-micros-half-up-v1'

export type AIPriceScope = 'platform' | 'tenant'
export type AIPriceSourceKind =
  | 'provider_public'
  | 'provider_reported'
  | 'contract'
  | 'manual'
  | 'migration'

export type AIUsageCostEventType =
  | 'estimated'
  | 'provider_reported'
  | 'reconciled'
  | 'adjustment'
  | 'unknown'

export interface AIPriceLookup {
  tenantId: string
  resolvedProvider: string
  credentialAlias: string | null
  exactModel: string
  protocol: string
  sku: string
  unit: string
  currency: string
  occurredAt: Date
  /**
   * Prompt-token conditions apply to every SKU in a priced request. Actual
   * settlement must provide the reported prompt count. A reservation may
   * instead provide an upper bound; a missing upper bound selects the most
   * expensive possible matching band.
   */
  promptTokens?:
    | { mode: 'actual'; count: AIUsageQuantity }
    | { mode: 'conservative'; upperBound: AIUsageQuantity }
}

export interface AIPriceVersion {
  id: string
  scope: AIPriceScope
  tenantId: string | null
  resolvedProvider: string
  credentialAlias: string | null
  exactModel: string
  protocol: string
  sku: string
  unit: string
  currency: string
  rateMicros: bigint
  unitQuantity: bigint
  /** Inclusive prompt-token bounds. Two nulls mean an unconditioned price. */
  promptTokensMin: bigint | null
  promptTokensMax: bigint | null
  effectiveFrom: Date
  effectiveUntil: Date
  sourceKind: AIPriceSourceKind
  sourceRevision: string
}

export interface AIUsageCostEvent {
  id: string
  tenantId: string
  attemptId: string
  idempotencyKey: string
  eventType: AIUsageCostEventType
  sku: string
  unit: string
  quantity: bigint | null
  amountMicros: bigint | null
  currency: string | null
  priceVersionId: string | null
  relatedCostEventId: string | null
  reasonCode: string
  calculationVersion: string
  sourceRef: string | null
  occurredAt: Date
  createdAt: Date
}

export type AppendAIUsageCostEvent = AIUsageCostEvent

export interface AppendAIUsageCostEventResult {
  event: AIUsageCostEvent
  duplicate: boolean
}

export interface AIPriceCatalog {
  resolve(input: AIPriceLookup): Promise<AIPriceVersion | null>
}

export interface AIUsageCostEventLedger {
  append(input: AppendAIUsageCostEvent): Promise<AppendAIUsageCostEventResult>
}

export type AIUsageQuantity = bigint | number | string | null | undefined

export interface RecordEstimatedAIUsageCostInput extends AIPriceLookup {
  attemptId: string
  idempotencyKey: string
  quantity: AIUsageQuantity
  sourceRef?: string | null
}
