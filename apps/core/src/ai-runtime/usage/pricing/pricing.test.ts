import { describe, expect, it } from 'vitest'
import {
  AIUsagePricingError,
  buildEstimatedCostDecision,
  calculateProratedMicros,
  selectEffectivePrice,
  toNonNegativeBigInt,
} from './pricing'
import type { AIPriceLookup, AIPriceVersion } from './types'

const TENANT = '11111111-1111-4111-8111-111111111111'
const CREDENTIAL = '22222222-2222-4222-8222-222222222222'
const OCCURRED_AT = new Date('2026-07-19T12:00:00.000Z')

const lookup: AIPriceLookup = {
  tenantId: TENANT,
  resolvedProvider: 'openai',
  credentialAlias: CREDENTIAL,
  exactModel: 'gpt-5.4-mini',
  protocol: 'openai_responses',
  sku: 'input',
  unit: 'token',
  currency: 'USD',
  occurredAt: OCCURRED_AT,
}

function price(id: string, overrides: Partial<AIPriceVersion> = {}): AIPriceVersion {
  return {
    id,
    scope: 'platform',
    tenantId: null,
    resolvedProvider: lookup.resolvedProvider,
    credentialAlias: null,
    exactModel: lookup.exactModel,
    protocol: lookup.protocol,
    sku: lookup.sku,
    unit: lookup.unit,
    currency: lookup.currency,
    rateMicros: 2_000_000n,
    unitQuantity: 1_000_000n,
    promptTokensMin: null,
    promptTokensMax: null,
    effectiveFrom: new Date('2026-07-01T00:00:00.000Z'),
    effectiveUntil: new Date('2026-08-01T00:00:00.000Z'),
    sourceKind: 'provider_public',
    sourceRevision: 'openai-2026-07',
    ...overrides,
  }
}

describe('exact AI pricing resolution', () => {
  it('uses deterministic tenant and credential precedence', () => {
    const platformGeneric = price('platform-generic')
    const platformCredential = price('platform-credential', {
      credentialAlias: CREDENTIAL,
    })
    const tenantGeneric = price('tenant-generic', {
      scope: 'tenant',
      tenantId: TENANT,
    })
    const tenantCredential = price('tenant-credential', {
      scope: 'tenant',
      tenantId: TENANT,
      credentialAlias: CREDENTIAL,
    })

    expect(
      selectEffectivePrice(
        [platformGeneric, tenantGeneric, platformCredential, tenantCredential],
        lookup
      )?.id
    ).toBe('tenant-credential')
    expect(
      selectEffectivePrice([platformGeneric, platformCredential, tenantGeneric], lookup)?.id
    ).toBe('tenant-generic')
    expect(selectEffectivePrice([platformGeneric, platformCredential], lookup)?.id).toBe(
      'platform-credential'
    )
  })

  it('does not guess compatible providers, models, protocols, SKUs, units, or currencies', () => {
    const mismatches = [
      price('provider', { resolvedProvider: 'openai_compatible' }),
      price('model', { exactModel: 'gpt-5.4' }),
      price('protocol', { protocol: 'openai_chat_completions' }),
      price('sku', { sku: 'output' }),
      price('unit', { unit: 'request' }),
      price('currency', { currency: 'EUR' }),
    ]

    expect(selectEffectivePrice(mismatches, lookup)).toBeNull()
  })

  it('fails closed if equal-precedence effective rows are ambiguous', () => {
    expect(() => selectEffectivePrice([price('a'), price('b')], lookup)).toThrowError(
      expect.objectContaining({ code: 'AI_PRICING_AMBIGUOUS' })
    )
  })

  it('selects prompt-token bands at the boundary and reserves the highest possible band', () => {
    const generic = price('generic', { rateMicros: 500_000n })
    const lower = price('lower', {
      rateMicros: 100_000n,
      promptTokensMin: 0n,
      promptTokensMax: 100_000n,
    })
    const upper = price('upper', {
      rateMicros: 500_000n,
      promptTokensMin: 100_001n,
      promptTokensMax: null,
    })
    const candidates = [generic, lower, upper]

    expect(
      selectEffectivePrice(candidates, {
        ...lookup,
        promptTokens: { mode: 'actual', count: 100_000 },
      })?.id
    ).toBe('lower')
    expect(
      selectEffectivePrice(candidates, {
        ...lookup,
        promptTokens: { mode: 'actual', count: 100_001 },
      })?.id
    ).toBe('upper')
    expect(
      selectEffectivePrice(candidates, {
        ...lookup,
        promptTokens: { mode: 'conservative', upperBound: 100_000 },
      })?.id
    ).toBe('lower')
    expect(
      selectEffectivePrice(candidates, {
        ...lookup,
        promptTokens: { mode: 'conservative', upperBound: null },
      })?.id
    ).toBe('upper')
    expect(
      selectEffectivePrice(candidates, {
        ...lookup,
        promptTokens: { mode: 'actual', count: null },
      })
    ).toBeNull()
    expect(selectEffectivePrice(candidates, lookup)).toBeNull()
  })

  it('uses half-open effective windows', () => {
    const expired = price('expired', { effectiveUntil: OCCURRED_AT })
    const active = price('active', { effectiveFrom: OCCURRED_AT })
    expect(selectEffectivePrice([expired, active], lookup)?.id).toBe('active')
  })
})

describe('integer-micro cost decisions', () => {
  it('uses deterministic round-half-up arithmetic', () => {
    expect(calculateProratedMicros({ rateMicros: 5n, quantity: 1n, unitQuantity: 2n })).toBe(3n)
    expect(
      calculateProratedMicros({ rateMicros: 2_000_000n, quantity: 750n, unitQuantity: 1_000_000n })
    ).toBe(1_500n)
  })

  it('records missing usage as unknown rather than zero', () => {
    expect(
      buildEstimatedCostDecision({ quantity: null, currency: 'USD', price: price('known') })
    ).toEqual(
      expect.objectContaining({
        eventType: 'unknown',
        amountMicros: null,
        priceVersionId: null,
        reasonCode: 'missing_usage',
      })
    )
  })

  it('records a missing price as unknown even when usage is numeric zero', () => {
    expect(buildEstimatedCostDecision({ quantity: 0, currency: 'USD', price: null })).toEqual(
      expect.objectContaining({
        eventType: 'unknown',
        quantity: 0n,
        amountMicros: null,
        reasonCode: 'missing_price',
      })
    )
  })

  it('allows a known zero only when an exact price version was applied', () => {
    expect(
      buildEstimatedCostDecision({ quantity: 0, currency: 'USD', price: price('known') })
    ).toEqual(
      expect.objectContaining({
        eventType: 'estimated',
        quantity: 0n,
        amountMicros: 0n,
        priceVersionId: 'known',
      })
    )
  })

  it('rejects unsafe, fractional, negative, and oversized quantities', () => {
    for (const invalid of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '01', 'not-a-number']) {
      expect(() => toNonNegativeBigInt(invalid)).toThrow(AIUsagePricingError)
    }
  })
})
