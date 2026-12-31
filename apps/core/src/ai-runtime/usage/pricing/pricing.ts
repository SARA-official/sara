import {
  AI_COST_CALCULATION_VERSION,
  type AIPriceLookup,
  type AIPriceVersion,
  type AIUsageQuantity,
} from './types'

const POSTGRES_BIGINT_MAX = 9_223_372_036_854_775_807n

export class AIUsagePricingError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'AIUsagePricingError'
  }
}

function sameExactDimensions(price: AIPriceVersion, input: AIPriceLookup): boolean {
  return (
    price.resolvedProvider === input.resolvedProvider &&
    price.exactModel === input.exactModel &&
    price.protocol === input.protocol &&
    price.sku === input.sku &&
    price.unit === input.unit &&
    price.currency === input.currency
  )
}

function effectiveAt(price: AIPriceVersion, occurredAt: Date): boolean {
  const instant = occurredAt.getTime()
  return (
    Number.isFinite(instant) &&
    price.effectiveFrom.getTime() <= instant &&
    instant < price.effectiveUntil.getTime()
  )
}

function isPromptTokenConditioned(price: AIPriceVersion): boolean {
  return price.promptTokensMin !== null || price.promptTokensMax !== null
}

function validatePromptTokenCondition(price: AIPriceVersion): void {
  if (
    (price.promptTokensMin !== null && price.promptTokensMin < 0n) ||
    (price.promptTokensMax !== null && price.promptTokensMax < 0n) ||
    (price.promptTokensMin !== null &&
      price.promptTokensMax !== null &&
      price.promptTokensMin > price.promptTokensMax)
  ) {
    throw new AIUsagePricingError(
      'AI_PRICING_INVALID_ROW',
      `Price ${price.id} has an invalid prompt-token condition`
    )
  }
}

function containsPromptTokenCount(price: AIPriceVersion, count: bigint): boolean {
  return (
    (price.promptTokensMin === null || count >= price.promptTokensMin) &&
    (price.promptTokensMax === null || count <= price.promptTokensMax)
  )
}

function intersectsPromptTokenUpperBound(price: AIPriceVersion, upperBound: bigint): boolean {
  // Prompt-token counts are non-negative, so a band is possible below an
  // upper bound exactly when its inclusive lower edge is not above the bound.
  return price.promptTokensMin === null || price.promptTokensMin <= upperBound
}

function compareUnitRates(left: AIPriceVersion, right: AIPriceVersion): number {
  const leftScaled = left.rateMicros * right.unitQuantity
  const rightScaled = right.rateMicros * left.unitQuantity
  return leftScaled < rightScaled ? -1 : leftScaled > rightScaled ? 1 : 0
}

function selectPromptTokenPrice(
  candidates: readonly AIPriceVersion[],
  input: AIPriceLookup
): AIPriceVersion | null {
  for (const price of candidates) validatePromptTokenCondition(price)

  const condition = input.promptTokens
  if (!condition) return null

  if (condition.mode === 'actual') {
    const count = toNonNegativeBigInt(condition.count, 'promptTokens.count')
    if (count === null) return null
    const matches = candidates.filter((price) => containsPromptTokenCount(price, count))
    if (matches.length > 1) {
      throw new AIUsagePricingError(
        'AI_PRICING_AMBIGUOUS',
        `Multiple prompt-token price bands match: ${matches
          .map((price) => price.id)
          .sort()
          .join(',')}`
      )
    }
    return matches[0] ?? null
  }

  const upperBound = toNonNegativeBigInt(
    condition.upperBound,
    'promptTokens.upperBound'
  )
  const possible =
    upperBound === null
      ? [...candidates]
      : candidates.filter((price) => intersectsPromptTokenUpperBound(price, upperBound))
  if (possible.length === 0) return null

  // A reservation may not know which band the provider will report. Reserve
  // the highest possible unit rate, with the immutable id as a stable tie-break.
  return possible.sort(
    (left, right) => compareUnitRates(right, left) || left.id.localeCompare(right.id)
  )[0]
}

/**
 * Higher scopes win deterministically without provider/model compatibility guesses:
 * tenant+credential, tenant generic, platform+credential, platform generic.
 */
function precedence(price: AIPriceVersion, input: AIPriceLookup): number {
  const credentialMatches =
    input.credentialAlias !== null && price.credentialAlias === input.credentialAlias
  const isGeneric = price.credentialAlias === null

  if (price.scope === 'tenant') {
    if (price.tenantId !== input.tenantId) return -1
    if (credentialMatches) return 400
    if (isGeneric) return 300
    return -1
  }

  if (price.tenantId !== null) return -1
  if (credentialMatches) return 200
  if (isGeneric) return 100
  return -1
}

/** Selects one exact effective price or fails closed if equal-precedence rows overlap. */
export function selectEffectivePrice(
  candidates: readonly AIPriceVersion[],
  input: AIPriceLookup
): AIPriceVersion | null {
  const matches = candidates
    .map((price) => ({ price, precedence: precedence(price, input) }))
    .filter(
      ({ price, precedence: rank }) =>
        rank >= 0 && sameExactDimensions(price, input) && effectiveAt(price, input.occurredAt)
    )

  if (matches.length === 0) return null

  const highest = Math.max(...matches.map((candidate) => candidate.precedence))
  const scoped = matches
    .filter((candidate) => candidate.precedence === highest)
    .map(({ price }) => price)
  const conditioned = scoped.filter(isPromptTokenConditioned)
  if (conditioned.length > 0) {
    return selectPromptTokenPrice(conditioned, input)
  }

  if (scoped.length !== 1) {
    throw new AIUsagePricingError(
      'AI_PRICING_AMBIGUOUS',
      `Multiple exact price versions have equal precedence: ${scoped
        .map((price) => price.id)
        .sort()
        .join(',')}`
    )
  }

  return scoped[0]
}

export function toNonNegativeBigInt(value: AIUsageQuantity, field = 'quantity'): bigint | null {
  if (value === null || value === undefined) return null

  let parsed: bigint
  if (typeof value === 'bigint') {
    parsed = value
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new AIUsagePricingError('AI_COST_INVALID_INTEGER', `${field} must be a safe integer`)
    }
    parsed = BigInt(value)
  } else if (/^(0|[1-9][0-9]*)$/.test(value)) {
    parsed = BigInt(value)
  } else {
    throw new AIUsagePricingError('AI_COST_INVALID_INTEGER', `${field} must be an integer`)
  }

  if (parsed < 0n || parsed > POSTGRES_BIGINT_MAX) {
    throw new AIUsagePricingError(
      'AI_COST_INTEGER_OUT_OF_RANGE',
      `${field} is outside the PostgreSQL BIGINT range`
    )
  }
  return parsed
}

/** Returns integer currency micros using deterministic round-half-up semantics. */
export function calculateProratedMicros(input: {
  rateMicros: bigint
  quantity: bigint
  unitQuantity: bigint
}): bigint {
  if (input.rateMicros < 0n || input.quantity < 0n || input.unitQuantity <= 0n) {
    throw new AIUsagePricingError(
      'AI_COST_INVALID_PRICE',
      'Price rate and quantity must be non-negative and unit quantity must be positive'
    )
  }

  const numerator = input.rateMicros * input.quantity
  const amount = (numerator * 2n + input.unitQuantity) / (input.unitQuantity * 2n)
  if (amount > POSTGRES_BIGINT_MAX) {
    throw new AIUsagePricingError(
      'AI_COST_INTEGER_OUT_OF_RANGE',
      'Calculated cost exceeds the PostgreSQL BIGINT range'
    )
  }
  return amount
}

export type EstimatedCostDecision =
  | {
      eventType: 'estimated'
      quantity: bigint
      amountMicros: bigint
      currency: string
      priceVersionId: string
      reasonCode: 'exact_price_applied'
      calculationVersion: typeof AI_COST_CALCULATION_VERSION
    }
  | {
      eventType: 'unknown'
      quantity: bigint | null
      amountMicros: null
      currency: string
      priceVersionId: null
      reasonCode: 'missing_usage' | 'missing_price'
      calculationVersion: typeof AI_COST_CALCULATION_VERSION
    }

/** Missing usage or price remains explicitly unknown; it is never coerced to zero. */
export function buildEstimatedCostDecision(input: {
  quantity: AIUsageQuantity
  currency: string
  price: AIPriceVersion | null
}): EstimatedCostDecision {
  const quantity = toNonNegativeBigInt(input.quantity)
  if (quantity === null) {
    return {
      eventType: 'unknown',
      quantity: null,
      amountMicros: null,
      currency: input.currency,
      priceVersionId: null,
      reasonCode: 'missing_usage',
      calculationVersion: AI_COST_CALCULATION_VERSION,
    }
  }

  if (!input.price) {
    return {
      eventType: 'unknown',
      quantity,
      amountMicros: null,
      currency: input.currency,
      priceVersionId: null,
      reasonCode: 'missing_price',
      calculationVersion: AI_COST_CALCULATION_VERSION,
    }
  }

  return {
    eventType: 'estimated',
    quantity,
    amountMicros: calculateProratedMicros({
      rateMicros: input.price.rateMicros,
      quantity,
      unitQuantity: input.price.unitQuantity,
    }),
    currency: input.price.currency,
    priceVersionId: input.price.id,
    reasonCode: 'exact_price_applied',
    calculationVersion: AI_COST_CALCULATION_VERSION,
  }
}
