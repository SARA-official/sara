import { createHash } from 'node:crypto'

export const AI_USAGE_RECONCILIATION_IMPORT_SCHEMA =
  'sara.ai-usage-reconciliation-import.v1' as const
export const AI_USAGE_RECONCILIATION_RESULT_SCHEMA =
  'sara.ai-usage-reconciliation-result.v1' as const

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/=@+-]*$/
const REASON_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,79}$/
const CURRENCY_PATTERN = /^[A-Z]{3}$/
const DIGEST_PATTERN = /^[0-9a-f]{64}$/
const DECIMAL_PATTERN = /^(0|[1-9][0-9]*)$/
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

const MAX_ITEMS_PER_IMPORT = 500
const MAX_PERIOD_MILLISECONDS = 366 * 24 * 60 * 60 * 1000
const MAX_SIGNED_BIGINT = 9_223_372_036_854_775_807n

export type AIUsageReconciliationSourceKind = 'usage_export' | 'invoice' | 'provider_api'
export type AIUsageReconciliationImportState = 'exact' | 'unmatched' | 'disputed' | 'delayed'

export interface NormalizedAIUsageReconciliationItem {
  providerRecordId: string
  providerRequestId: string | null
  reportedModel: string | null
  sku: string
  unit: string
  quantity: bigint | null
  amountMicros: bigint | null
  currency: string | null
  occurredAt: Date
  evidenceAvailableAt: Date
}

export interface NormalizedAIUsageReconciliationImport {
  schema: typeof AI_USAGE_RECONCILIATION_IMPORT_SCHEMA
  tenantId: string
  idempotencyKey: string
  reasonCode: string
  resolvedProvider: string
  credentialAlias: string | null
  sourceKind: AIUsageReconciliationSourceKind
  sourceRef: string
  sourceDigest: string
  periodFrom: Date
  periodUntil: Date
  items: NormalizedAIUsageReconciliationItem[]
}

export interface AIUsageReconciliationResultItem {
  provider_record_id: string
  reconciliation_state: AIUsageReconciliationImportState
  reason_code: string
  matched_attempt_id: string | null
  provider_reported_cost_recorded: boolean
  quantity: string | null
  amount_micros: string | null
  currency: string | null
  occurred_at: string
  evidence_available_at: string
}

export interface AIUsageReconciliationImportResult {
  schema: typeof AI_USAGE_RECONCILIATION_RESULT_SCHEMA
  batch_id: string
  target_tenant_id: string
  resolved_provider: string
  credential_alias: string | null
  source_kind: AIUsageReconciliationSourceKind
  source_ref: string
  source_digest: string
  period_from: string
  period_until: string
  imported_at: string
  item_count: number
  state_counts: Record<AIUsageReconciliationImportState, number>
  items: AIUsageReconciliationResultItem[]
}

export class AIUsageReconciliationImportError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 400
  ) {
    super(message)
    this.name = 'AIUsageReconciliationImportError'
  }
}

function invalid(message: string): never {
  throw new AIUsageReconciliationImportError('AI_RECONCILIATION_INVALID_IMPORT', message)
}

function objectWithOnlyKeys(
  value: unknown,
  allowedKeys: readonly string[],
  label: string
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return invalid(`${label} must be an object`)
  }

  const record = value as Record<string, unknown>
  const allowed = new Set(allowedKeys)
  if (Object.keys(record).some((key) => !allowed.has(key))) {
    return invalid(`${label} contains a field outside the normalized import contract`)
  }
  return record
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    return invalid(`${field} is required`)
  }
  return value
}

function identifier(value: unknown, field: string, maxLength: number): string {
  const parsed = requiredString(value, field)
  if (parsed.length > maxLength || !SAFE_IDENTIFIER_PATTERN.test(parsed)) {
    return invalid(`${field} must be a bounded content-free identifier`)
  }
  return parsed
}

function optionalIdentifier(value: unknown, field: string, maxLength: number): string | null {
  if (value === undefined || value === null) return null
  return identifier(value, field, maxLength)
}

function uuid(value: unknown, field: string): string {
  const parsed = requiredString(value, field).toLowerCase()
  if (!UUID_PATTERN.test(parsed)) return invalid(`${field} must be a UUID`)
  return parsed
}

function optionalUuid(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null
  return uuid(value, field)
}

function timestamp(value: unknown, field: string): Date {
  const parsed = requiredString(value, field)
  if (parsed.length > 40 || !TIMESTAMP_PATTERN.test(parsed)) {
    return invalid(`${field} must be an ISO 8601 timestamp with an explicit offset`)
  }
  const date = new Date(parsed)
  if (!Number.isFinite(date.getTime())) return invalid(`${field} must be a valid timestamp`)
  return date
}

function unsignedBigInt(value: unknown, field: string): bigint | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !DECIMAL_PATTERN.test(value)) {
    return invalid(`${field} must be a canonical decimal string or null`)
  }
  const parsed = BigInt(value)
  if (parsed > MAX_SIGNED_BIGINT) return invalid(`${field} exceeds the supported integer range`)
  return parsed
}

function currency(value: unknown): string | null {
  if (value === undefined || value === null) return null
  const parsed = requiredString(value, 'currency')
  if (!CURRENCY_PATTERN.test(parsed)) return invalid('currency must be an ISO 4217 code')
  return parsed
}

function sourceKind(value: unknown): AIUsageReconciliationSourceKind {
  if (value === 'usage_export' || value === 'invoice' || value === 'provider_api') return value
  return invalid('source_kind is invalid')
}

function normalizeItem(value: unknown, index: number): NormalizedAIUsageReconciliationItem {
  const item = objectWithOnlyKeys(
    value,
    [
      'provider_record_id',
      'provider_request_id',
      'reported_model',
      'sku',
      'unit',
      'quantity',
      'amount_micros',
      'currency',
      'occurred_at',
      'evidence_available_at',
    ],
    `items[${index}]`
  )
  const amountMicros = unsignedBigInt(item.amount_micros, 'amount_micros')
  const parsedCurrency = currency(item.currency)
  if ((amountMicros === null) !== (parsedCurrency === null)) {
    return invalid('amount_micros and currency must either both be known or both be null')
  }

  const occurredAt = timestamp(item.occurred_at, 'occurred_at')
  const evidenceAvailableAt = timestamp(item.evidence_available_at, 'evidence_available_at')
  if (evidenceAvailableAt.getTime() < occurredAt.getTime()) {
    return invalid('evidence_available_at cannot precede occurred_at')
  }

  return {
    providerRecordId: identifier(item.provider_record_id, 'provider_record_id', 200),
    providerRequestId: optionalIdentifier(item.provider_request_id, 'provider_request_id', 200),
    reportedModel: optionalIdentifier(item.reported_model, 'reported_model', 200),
    sku: identifier(item.sku, 'sku', 100),
    unit: identifier(item.unit, 'unit', 100),
    quantity: unsignedBigInt(item.quantity, 'quantity'),
    amountMicros,
    currency: parsedCurrency,
    occurredAt,
    evidenceAvailableAt,
  }
}

function canonicalItem(item: NormalizedAIUsageReconciliationItem) {
  return {
    provider_record_id: item.providerRecordId,
    provider_request_id: item.providerRequestId,
    reported_model: item.reportedModel,
    sku: item.sku,
    unit: item.unit,
    quantity: item.quantity?.toString() ?? null,
    amount_micros: item.amountMicros?.toString() ?? null,
    currency: item.currency,
    occurred_at: item.occurredAt.toISOString(),
    evidence_available_at: item.evidenceAvailableAt.toISOString(),
  }
}

function compareContentFreeIdentifier(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

export function computeAIUsageReconciliationSourceDigest(
  input: Omit<
    NormalizedAIUsageReconciliationImport,
    'idempotencyKey' | 'reasonCode' | 'sourceDigest'
  >
): string {
  const canonical = {
    schema: 'sara.ai-usage-reconciliation-source.v1',
    target_tenant_id: input.tenantId,
    resolved_provider: input.resolvedProvider,
    credential_alias: input.credentialAlias,
    source_kind: input.sourceKind,
    source_ref: input.sourceRef,
    period_from: input.periodFrom.toISOString(),
    period_until: input.periodUntil.toISOString(),
    items: [...input.items]
      .sort((left, right) =>
        compareContentFreeIdentifier(left.providerRecordId, right.providerRecordId)
      )
      .map(canonicalItem),
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

export function parseAIUsageReconciliationImport(
  raw: unknown
): NormalizedAIUsageReconciliationImport {
  const body = objectWithOnlyKeys(
    raw,
    [
      'schema',
      'tenant_id',
      'idempotency_key',
      'reason_code',
      'resolved_provider',
      'credential_alias',
      'source_kind',
      'source_ref',
      'source_digest',
      'period_from',
      'period_until',
      'items',
    ],
    'request body'
  )

  if (body.schema !== AI_USAGE_RECONCILIATION_IMPORT_SCHEMA) {
    return invalid('schema is unsupported')
  }
  const reasonCode = requiredString(body.reason_code, 'reason_code')
  if (!REASON_CODE_PATTERN.test(reasonCode)) {
    return invalid('reason_code must be a bounded content-free reason code')
  }

  const periodFrom = timestamp(body.period_from, 'period_from')
  const periodUntil = timestamp(body.period_until, 'period_until')
  const periodMilliseconds = periodUntil.getTime() - periodFrom.getTime()
  if (periodMilliseconds <= 0 || periodMilliseconds > MAX_PERIOD_MILLISECONDS) {
    return invalid('the import period must be positive and no longer than 366 days')
  }
  if (
    !Array.isArray(body.items) ||
    body.items.length < 1 ||
    body.items.length > MAX_ITEMS_PER_IMPORT
  ) {
    return invalid(`items must contain between 1 and ${MAX_ITEMS_PER_IMPORT} records`)
  }

  const items = body.items.map(normalizeItem)
  const providerRecordIds = new Set<string>()
  for (const item of items) {
    if (providerRecordIds.has(item.providerRecordId)) {
      return invalid('provider_record_id must be unique within an import')
    }
    providerRecordIds.add(item.providerRecordId)
    if (
      item.occurredAt.getTime() < periodFrom.getTime() ||
      item.occurredAt.getTime() >= periodUntil.getTime()
    ) {
      return invalid('each occurred_at must fall within the half-open import period')
    }
  }

  const normalizedWithoutDigest = {
    schema: AI_USAGE_RECONCILIATION_IMPORT_SCHEMA,
    tenantId: uuid(body.tenant_id, 'tenant_id'),
    resolvedProvider: identifier(body.resolved_provider, 'resolved_provider', 100),
    credentialAlias: optionalUuid(body.credential_alias, 'credential_alias'),
    sourceKind: sourceKind(body.source_kind),
    sourceRef: identifier(body.source_ref, 'source_ref', 200),
    periodFrom,
    periodUntil,
    items: items.sort((left, right) =>
      compareContentFreeIdentifier(left.providerRecordId, right.providerRecordId)
    ),
  }
  const sourceDigest = computeAIUsageReconciliationSourceDigest(normalizedWithoutDigest)
  if (body.source_digest !== undefined && body.source_digest !== null) {
    const expected = requiredString(body.source_digest, 'source_digest')
    if (!DIGEST_PATTERN.test(expected) || expected !== sourceDigest) {
      throw new AIUsageReconciliationImportError(
        'AI_RECONCILIATION_DIGEST_MISMATCH',
        'The supplied source digest does not match the server canonical import digest'
      )
    }
  }

  return {
    ...normalizedWithoutDigest,
    idempotencyKey: identifier(body.idempotency_key, 'idempotency_key', 180),
    reasonCode,
    sourceDigest,
  }
}
