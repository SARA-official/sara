import { describe, expect, it, vi } from 'vitest'
import { AIUsagePricingService } from './AIUsagePricingService'
import type {
  AIPriceCatalog,
  AIPriceVersion,
  AIUsageCostEventLedger,
  AppendAIUsageCostEvent,
} from './types'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ATTEMPT = '22222222-2222-4222-8222-222222222222'
const EVENT = '33333333-3333-4333-8333-333333333333'
const OCCURRED_AT = new Date('2026-07-19T12:00:00.000Z')
const CREATED_AT = new Date('2026-07-19T12:00:01.000Z')

const exactPrice: AIPriceVersion = {
  id: '44444444-4444-4444-8444-444444444444',
  scope: 'platform',
  tenantId: null,
  resolvedProvider: 'openai',
  credentialAlias: null,
  exactModel: 'gpt-5.4-mini',
  protocol: 'openai_responses',
  sku: 'input',
  unit: 'token',
  currency: 'USD',
  rateMicros: 2_000_000n,
  unitQuantity: 1_000_000n,
  promptTokensMin: null,
  promptTokensMax: null,
  effectiveFrom: new Date('2026-07-01T00:00:00.000Z'),
  effectiveUntil: new Date('2026-08-01T00:00:00.000Z'),
  sourceKind: 'provider_public',
  sourceRevision: 'openai-2026-07',
}

function input(quantity: number | null) {
  return {
    tenantId: TENANT,
    attemptId: ATTEMPT,
    idempotencyKey: `cost:${ATTEMPT}:input`,
    resolvedProvider: 'openai',
    credentialAlias: null,
    exactModel: 'gpt-5.4-mini',
    protocol: 'openai_responses',
    sku: 'input',
    unit: 'token',
    currency: 'USD',
    quantity,
    occurredAt: OCCURRED_AT,
  }
}

function dependencies(price: AIPriceVersion | null) {
  const catalog: AIPriceCatalog = { resolve: vi.fn(async () => price) }
  const append = vi.fn(async (event: AppendAIUsageCostEvent) => ({ event, duplicate: false }))
  const ledger: AIUsageCostEventLedger = { append }
  const service = new AIUsagePricingService({} as any, {
    catalog,
    ledger,
    now: () => CREATED_AT,
    newEventId: () => EVENT,
  })
  return { service, catalog, append }
}

describe('AIUsagePricingService', () => {
  it('resolves an exact price and appends an immutable estimated event', async () => {
    const { service, catalog, append } = dependencies(exactPrice)

    await expect(service.recordEstimatedCost(input(750))).resolves.toEqual(
      expect.objectContaining({ duplicate: false })
    )
    expect(catalog.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ resolvedProvider: 'openai', exactModel: 'gpt-5.4-mini' })
    )
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        id: EVENT,
        eventType: 'estimated',
        amountMicros: 1_500n,
        priceVersionId: exactPrice.id,
        createdAt: CREATED_AT,
      })
    )
  })

  it('appends explicit unknown evidence when no exact price exists', async () => {
    const { service, append } = dependencies(null)
    await service.recordEstimatedCost(input(750))
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'unknown',
        quantity: 750n,
        amountMicros: null,
        priceVersionId: null,
        reasonCode: 'missing_price',
      })
    )
  })

  it('does not query pricing when usage is missing and still appends unknown evidence', async () => {
    const { service, catalog, append } = dependencies(exactPrice)
    await service.recordEstimatedCost(input(null))
    expect(catalog.resolve).not.toHaveBeenCalled()
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'unknown',
        quantity: null,
        amountMicros: null,
        reasonCode: 'missing_usage',
      })
    )
  })
})
