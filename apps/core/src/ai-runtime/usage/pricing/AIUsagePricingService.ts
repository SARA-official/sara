import { ConcurrentWrites, readTogether } from '../ConcurrentWrites'
import { randomUUID } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { AIUsagePricingError, buildEstimatedCostDecision, selectEffectivePrice } from './pricing'
import type {
  AIPriceCatalog,
  AIPriceLookup,
  AIPriceSourceKind,
  AIPriceVersion,
  AIUsageCostEvent,
  AIUsageCostEventLedger,
  AppendAIUsageCostEvent,
  AppendAIUsageCostEventResult,
  RecordEstimatedAIUsageCostInput,
} from './types'

const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/=@+-]*$/
const CURRENCY_PATTERN = /^[A-Z]{3}$/

function requireIdentifier(value: string, field: string, maxLength: number): void {
  if (!value || value.length > maxLength || !SAFE_IDENTIFIER_PATTERN.test(value)) {
    throw new AIUsagePricingError(
      'AI_COST_INVALID_IDENTIFIER',
      `${field} must be a bounded content-free identifier`
    )
  }
}

function requireDate(value: Date, field: string): void {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new AIUsagePricingError('AI_COST_INVALID_DATE', `${field} must be a valid date`)
  }
}

function parseDatabaseBigInt(value: string, field: string, allowZero: boolean): bigint {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new AIUsagePricingError('AI_PRICING_INVALID_ROW', `${field} is not an integer`)
  }
  const parsed = BigInt(value)
  if (parsed < 0n || (!allowZero && parsed === 0n)) {
    throw new AIUsagePricingError('AI_PRICING_INVALID_ROW', `${field} is outside its valid range`)
  }
  return parsed
}

export function mapPriceRow(row: {
  id: string
  scope: 'platform' | 'tenant'
  tenant_id: string | null
  resolved_provider: string
  credential_alias: string | null
  exact_model: string
  protocol: string
  sku: string
  unit: string
  currency: string
  rate_micros: string
  unit_quantity: string
  prompt_tokens_min: string | null
  prompt_tokens_max: string | null
  effective_from: Date
  effective_until: Date
  source_kind: AIPriceSourceKind
  source_revision: string
}): AIPriceVersion {
  return {
    id: row.id,
    scope: row.scope,
    tenantId: row.tenant_id,
    resolvedProvider: row.resolved_provider,
    credentialAlias: row.credential_alias,
    exactModel: row.exact_model,
    protocol: row.protocol,
    sku: row.sku,
    unit: row.unit,
    currency: row.currency,
    rateMicros: parseDatabaseBigInt(row.rate_micros, 'rate_micros', true),
    unitQuantity: parseDatabaseBigInt(row.unit_quantity, 'unit_quantity', false),
    promptTokensMin:
      row.prompt_tokens_min === null
        ? null
        : parseDatabaseBigInt(row.prompt_tokens_min, 'prompt_tokens_min', true),
    promptTokensMax:
      row.prompt_tokens_max === null
        ? null
        : parseDatabaseBigInt(row.prompt_tokens_max, 'prompt_tokens_max', true),
    effectiveFrom: row.effective_from,
    effectiveUntil: row.effective_until,
    sourceKind: row.source_kind,
    sourceRevision: row.source_revision,
  }
}

export class KyselyAIPriceCatalog implements AIPriceCatalog {
  constructor(private readonly db: Kysely<Database>) {}

  /** A stored version never changes, and `selectEffectivePrice` picks by unit and time. So everybody who prices the same
   * model at this moment, for each of its units, shares one read. It is not kept: a new price counts from the next read. */
  async resolve(input: AIPriceLookup): Promise<AIPriceVersion | null> {
    const key = [input.tenantId, input.credentialAlias ?? null, input.resolvedProvider, input.exactModel, input.protocol, input.currency]
    return selectEffectivePrice(await readTogether(this.db, 'ai_pricing_version', key, () => this.readModelPrices(input)), input)
  }

  private async readModelPrices(input: AIPriceLookup): Promise<AIPriceVersion[]> {
    const rows = await this.db
      .selectFrom('ai_pricing_version')
      .select([
        'id',
        'scope',
        'tenant_id',
        'resolved_provider',
        'credential_alias',
        'exact_model',
        'protocol',
        'sku',
        'unit',
        'currency',
        'rate_micros',
        'unit_quantity',
        'prompt_tokens_min',
        'prompt_tokens_max',
        'effective_from',
        'effective_until',
        'source_kind',
        'source_revision',
      ])
      .where('resolved_provider', '=', input.resolvedProvider)
      .where('exact_model', '=', input.exactModel)
      .where('protocol', '=', input.protocol)
      .where('currency', '=', input.currency)
      .where((expression) =>
        expression.or([
          expression('scope', '=', 'platform'),
          expression.and([
            expression('scope', '=', 'tenant'),
            expression('tenant_id', '=', input.tenantId),
          ]),
        ])
      )
      .where((expression) =>
        input.credentialAlias
          ? expression.or([
              expression('credential_alias', 'is', null),
              expression('credential_alias', '=', input.credentialAlias),
            ])
          : expression('credential_alias', 'is', null)
      )
      .execute()

    return rows.map(mapPriceRow)
  }
}

function mapCostEventRow(row: {
  id: string
  tenant_id: string
  attempt_id: string
  idempotency_key: string
  event_type: AIUsageCostEvent['eventType']
  sku: string
  unit: string
  quantity: string | null
  amount_micros: string | null
  currency: string | null
  price_version_id: string | null
  related_cost_event_id: string | null
  reason_code: string
  calculation_version: string
  source_ref: string | null
  occurred_at: Date
  created_at: Date
}): AIUsageCostEvent {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    attemptId: row.attempt_id,
    idempotencyKey: row.idempotency_key,
    eventType: row.event_type,
    sku: row.sku,
    unit: row.unit,
    quantity: row.quantity === null ? null : BigInt(row.quantity),
    amountMicros: row.amount_micros === null ? null : BigInt(row.amount_micros),
    currency: row.currency,
    priceVersionId: row.price_version_id,
    relatedCostEventId: row.related_cost_event_id,
    reasonCode: row.reason_code,
    calculationVersion: row.calculation_version,
    sourceRef: row.source_ref,
    occurredAt: row.occurred_at,
    createdAt: row.created_at,
  }
}

function validateCostEvent(input: AppendAIUsageCostEvent): void {
  requireIdentifier(input.idempotencyKey, 'idempotencyKey', 200)
  requireIdentifier(input.sku, 'sku', 100)
  requireIdentifier(input.unit, 'unit', 100)
  requireIdentifier(input.reasonCode, 'reasonCode', 100)
  requireIdentifier(input.calculationVersion, 'calculationVersion', 100)
  if (input.sourceRef !== null) requireIdentifier(input.sourceRef, 'sourceRef', 200)
  requireDate(input.occurredAt, 'occurredAt')
  requireDate(input.createdAt, 'createdAt')
  if (input.currency !== null && !CURRENCY_PATTERN.test(input.currency)) {
    throw new AIUsagePricingError('AI_COST_INVALID_CURRENCY', 'currency must be an ISO 4217 code')
  }
  if (input.quantity !== null && input.quantity < 0n) {
    throw new AIUsagePricingError('AI_COST_INVALID_INTEGER', 'quantity must be non-negative')
  }
  if (input.eventType === 'unknown') {
    if (input.amountMicros !== null) {
      throw new AIUsagePricingError(
        'AI_COST_INVALID_EVENT',
        'unknown cost events cannot contain a numeric amount'
      )
    }
    return
  }
  if (input.amountMicros === null || input.currency === null) {
    throw new AIUsagePricingError(
      'AI_COST_INVALID_EVENT',
      'known cost events require an amount and currency'
    )
  }
  if (input.eventType !== 'adjustment' && input.amountMicros < 0n) {
    throw new AIUsagePricingError(
      'AI_COST_INVALID_EVENT',
      'only adjustment events may contain a negative amount'
    )
  }
  if (input.eventType === 'estimated' && (!input.priceVersionId || input.quantity === null)) {
    throw new AIUsagePricingError(
      'AI_COST_INVALID_EVENT',
      'estimated events require usage and an immutable price version link'
    )
  }
}

function sameIdempotentPayload(left: AIUsageCostEvent, right: AppendAIUsageCostEvent): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.attemptId === right.attemptId &&
    left.idempotencyKey === right.idempotencyKey &&
    left.eventType === right.eventType &&
    left.sku === right.sku &&
    left.unit === right.unit &&
    left.quantity === right.quantity &&
    left.amountMicros === right.amountMicros &&
    left.currency === right.currency &&
    left.priceVersionId === right.priceVersionId &&
    left.relatedCostEventId === right.relatedCostEventId &&
    left.reasonCode === right.reasonCode &&
    left.calculationVersion === right.calculationVersion &&
    left.sourceRef === right.sourceRef &&
    left.occurredAt.getTime() === right.occurredAt.getTime()
  )
}

export class KyselyAIUsageCostEventLedger implements AIUsageCostEventLedger {
  private readonly events: ConcurrentWrites<AppendAIUsageCostEvent, AIUsageCostEvent | null>

  constructor(private readonly db: Kysely<Database>) {
    this.events = ConcurrentWrites.of(db, 'cost_event', inputs => this.insertEvents(inputs))
  }

  private async insertEvents(inputs: AppendAIUsageCostEvent[]): Promise<(AIUsageCostEvent | null)[]> {
    const rows = await this.db
      .insertInto('ai_usage_cost_event')
      .values(inputs.map(input => ({
        id: input.id,
        tenant_id: input.tenantId,
        attempt_id: input.attemptId,
        idempotency_key: input.idempotencyKey,
        event_type: input.eventType,
        sku: input.sku,
        unit: input.unit,
        quantity: input.quantity,
        amount_micros: input.amountMicros,
        currency: input.currency,
        price_version_id: input.priceVersionId,
        related_cost_event_id: input.relatedCostEventId,
        reason_code: input.reasonCode,
        calculation_version: input.calculationVersion,
        source_ref: input.sourceRef,
        occurred_at: input.occurredAt,
        created_at: input.createdAt,
      })))
      .onConflict((conflict) => conflict.columns(['tenant_id', 'idempotency_key']).doNothing())
      .returningAll()
      .execute()
    const inserted = new Map(rows.map(row => [String(row.id), mapCostEventRow(row)]))
    return inputs.map(input => inserted.get(input.id) ?? null)
  }

  async append(input: AppendAIUsageCostEvent): Promise<AppendAIUsageCostEventResult> {
    validateCostEvent(input)
    const event = await this.events.run(input)
    if (event) return { event, duplicate: false }

    const existingRow = await this.db
      .selectFrom('ai_usage_cost_event')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('idempotency_key', '=', input.idempotencyKey)
      .executeTakeFirstOrThrow()
    const existing = mapCostEventRow(existingRow)
    if (!sameIdempotentPayload(existing, input)) {
      throw new AIUsagePricingError(
        'AI_COST_IDEMPOTENCY_CONFLICT',
        'Cost-event idempotency key was already used for a different immutable payload'
      )
    }
    return { event: existing, duplicate: true }
  }
}

export class AIUsagePricingService {
  private readonly catalog: AIPriceCatalog
  private readonly ledger: AIUsageCostEventLedger
  private readonly now: () => Date
  private readonly newEventId: () => string

  constructor(
    db: Kysely<Database>,
    dependencies: {
      catalog?: AIPriceCatalog
      ledger?: AIUsageCostEventLedger
      now?: () => Date
      newEventId?: () => string
    } = {}
  ) {
    this.catalog = dependencies.catalog ?? new KyselyAIPriceCatalog(db)
    this.ledger = dependencies.ledger ?? new KyselyAIUsageCostEventLedger(db)
    this.now = dependencies.now ?? (() => new Date())
    this.newEventId = dependencies.newEventId ?? randomUUID
  }

  async appendCostEvent(
    input: Omit<AppendAIUsageCostEvent, 'id' | 'createdAt'>
  ): Promise<AppendAIUsageCostEventResult> {
    return this.ledger.append({ ...input, id: this.newEventId(), createdAt: this.now() })
  }

  async recordEstimatedCost(
    input: RecordEstimatedAIUsageCostInput
  ): Promise<AppendAIUsageCostEventResult> {
    const quantityMissing = input.quantity === null || input.quantity === undefined
    const price = quantityMissing ? null : await this.catalog.resolve(input)
    const decision = buildEstimatedCostDecision({
      quantity: input.quantity,
      currency: input.currency,
      price,
    })

    return this.appendCostEvent({
      tenantId: input.tenantId,
      attemptId: input.attemptId,
      idempotencyKey: input.idempotencyKey,
      eventType: decision.eventType,
      sku: input.sku,
      unit: input.unit,
      quantity: decision.quantity,
      amountMicros: decision.amountMicros,
      currency: decision.currency,
      priceVersionId: decision.priceVersionId,
      relatedCostEventId: null,
      reasonCode: decision.reasonCode,
      calculationVersion: decision.calculationVersion,
      sourceRef: input.sourceRef ?? null,
      occurredAt: input.occurredAt,
    })
  }
}
