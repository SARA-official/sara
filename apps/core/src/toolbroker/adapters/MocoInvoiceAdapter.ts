import { ToolBrokerError } from '../errors/ToolBrokerError'
import { mcpReadAdapter } from './McpReadAdapter'
import type {
  MocoInvoicePreview,
  MocoLatestInvoicesIntent,
  ToolBrokerCapabilityCard,
  ToolBrokerConnectionDescriptor,
  ToolBrokerIntent,
  ToolBrokerNormalizationContext,
  ToolBrokerProviderRequest,
  ToolBrokerReadResult,
  ToolBrokerResourceDescriptor,
  ToolBrokerWarning,
} from '../types'
import type { ProviderAdapter } from './ProviderAdapter'
import type { ConnectorRecord, ConnectorRecordQueryInput } from '../../connectors/contracts'
import { createToolBrokerAdapterManifest } from './AdapterManifest'
import { defaultSemanticConnectorAdapters } from './SemanticConnectorAdapters'

const MIN_COUNT = 1
const MAX_COUNT = 100
const ADAPTER_ID = 'moco.invoice.latest_n'
const ADAPTER_VERSION = '1.0.0'

interface NormalizedCandidate {
  preview: MocoInvoicePreview
  invoice_timestamp: number | null
}

interface ExtractedProviderResponse {
  records: unknown[]
  has_more: boolean | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeExternalId(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'bigint') return value.toString()
  return null
}

function normalizeText(
  value: unknown,
  maxLength: number,
  field: string,
  recordRef: string,
  warnings: ToolBrokerWarning[]
): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  if (!normalized) return null
  if (normalized.length <= maxLength) return normalized
  warnings.push({
    code: 'TEXT_TRUNCATED',
    message: `Provider field "${field}" was truncated to keep the preview bounded.`,
    field,
    record_ref: recordRef,
  })
  return normalized.slice(0, maxLength)
}

function normalizeDate(
  value: unknown,
  field: string,
  recordRef: string,
  warnings: ToolBrokerWarning[]
): { value: string | null; timestamp: number | null } {
  if (typeof value !== 'string' || !value.trim()) {
    if (value !== null && value !== undefined && value !== '') {
      warnings.push({
        code: 'INVALID_DATE',
        message: `Provider field "${field}" is not a valid date.`,
        field,
        record_ref: recordRef,
      })
    }
    return { value: null, timestamp: null }
  }

  const normalized = value.trim()
  const timestamp = Date.parse(normalized)
  if (!Number.isFinite(timestamp)) {
    warnings.push({
      code: 'INVALID_DATE',
      message: `Provider field "${field}" is not a valid date.`,
      field,
      record_ref: recordRef,
    })
    return { value: null, timestamp: null }
  }

  return { value: normalized, timestamp }
}

function normalizeAmount(
  value: unknown,
  field: string,
  recordRef: string,
  warnings: ToolBrokerWarning[]
): number | null {
  if (value === null || value === undefined || value === '') return null

  const numericValue =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^-?(?:\d+|\d*\.\d+)$/.test(value.trim())
        ? Number(value.trim())
        : Number.NaN

  if (!Number.isFinite(numericValue)) {
    warnings.push({
      code: 'INVALID_AMOUNT',
      message: `Provider field "${field}" is not a finite numeric amount.`,
      field,
      record_ref: recordRef,
    })
    return null
  }

  return numericValue
}

function pickCustomer(record: Record<string, unknown>): Record<string, unknown> | null {
  if (isRecord(record.customer)) return record.customer
  if (isRecord(record.company)) return record.company
  return null
}

function extractProviderResponse(response: unknown): ExtractedProviderResponse {
  if (Array.isArray(response)) {
    return { records: response, has_more: null }
  }

  if (!isRecord(response) || !Array.isArray(response.data)) {
    throw new ToolBrokerError({
      code: 'PROVIDER_RESPONSE_INVALID',
      message: 'MOCO invoices response must be an array or an object containing a data array.',
      retryable: false,
      provider: 'moco',
      entity: 'invoice',
    })
  }

  const pagination = isRecord(response.pagination)
    ? response.pagination
    : isRecord(response.meta) && isRecord(response.meta.pagination)
      ? response.meta.pagination
      : null
  const hasMore =
    pagination && typeof pagination.has_more === 'boolean' ? pagination.has_more : null

  return { records: response.data, has_more: hasMore }
}

function compareExternalIdsDescending(left: string, right: string): number {
  if (/^\d+$/.test(left) && /^\d+$/.test(right)) {
    const leftNumber = BigInt(left)
    const rightNumber = BigInt(right)
    if (leftNumber > rightNumber) return -1
    if (leftNumber < rightNumber) return 1
    return 0
  }
  if (left > right) return -1
  if (left < right) return 1
  return 0
}

function compareCandidates(left: NormalizedCandidate, right: NormalizedCandidate): number {
  if (left.invoice_timestamp !== null && right.invoice_timestamp === null) return -1
  if (left.invoice_timestamp === null && right.invoice_timestamp !== null) return 1
  if (
    left.invoice_timestamp !== null &&
    right.invoice_timestamp !== null &&
    left.invoice_timestamp !== right.invoice_timestamp
  ) {
    return right.invoice_timestamp - left.invoice_timestamp
  }
  return compareExternalIdsDescending(left.preview.external_id, right.preview.external_id)
}

function normalizeCandidate(
  value: unknown,
  warnings: ToolBrokerWarning[]
): NormalizedCandidate | null {
  if (!isRecord(value)) {
    warnings.push({
      code: 'INVALID_RECORD',
      message: 'MOCO returned a non-object invoice record; the record was omitted.',
    })
    return null
  }

  const externalId = normalizeExternalId(value.id)
  if (!externalId) {
    warnings.push({
      code: 'MISSING_EXTERNAL_ID',
      message: 'MOCO returned an invoice without a stable external ID; the record was omitted.',
      field: 'id',
    })
    return null
  }

  const recordRef = `moco:invoice:${encodeURIComponent(externalId)}`
  const invoiceDate = normalizeDate(value.date, 'date', recordRef, warnings)
  const dueDate = normalizeDate(value.due_date ?? value.dueDate, 'due_date', recordRef, warnings)
  const customer = pickCustomer(value)
  const customerId = normalizeExternalId(customer?.id ?? value.customer_id)
  const customerName = normalizeText(
    customer?.name ?? customer?.display_name ?? value.customer_name,
    240,
    'customer_name',
    recordRef,
    warnings
  )

  return {
    preview: {
      ref: recordRef,
      provider: 'moco',
      entity: 'invoice',
      external_id: externalId,
      identifier: normalizeText(value.identifier, 160, 'identifier', recordRef, warnings),
      date: invoiceDate.value,
      due_date: dueDate.value,
      customer_id: customerId,
      customer_name: customerName,
      status: normalizeText(value.status, 80, 'status', recordRef, warnings),
      net_total: normalizeAmount(value.net_total, 'net_total', recordRef, warnings),
      gross_total: normalizeAmount(value.gross_total, 'gross_total', recordRef, warnings),
      currency: normalizeText(value.currency, 16, 'currency', recordRef, warnings),
    },
    invoice_timestamp: invoiceDate.timestamp,
  }
}

function assertExecutionContext(context: ToolBrokerNormalizationContext): void {
  if (!context.connection_ref.trim()) {
    throw new ToolBrokerError({
      code: 'INVALID_EXECUTION_CONTEXT',
      message: 'Tool Broker normalization requires a connection reference.',
      provider: 'moco',
      entity: 'invoice',
      field: 'connection_ref',
    })
  }
  if (!Number.isFinite(Date.parse(context.fetched_at))) {
    throw new ToolBrokerError({
      code: 'INVALID_EXECUTION_CONTEXT',
      message: 'Tool Broker normalization requires a valid fetched_at timestamp.',
      provider: 'moco',
      entity: 'invoice',
      field: 'fetched_at',
    })
  }
}

export class MocoInvoiceAdapter implements ProviderAdapter<ToolBrokerIntent, MocoInvoicePreview> {
  readonly provider = 'moco' as const
  readonly adapter_id = ADAPTER_ID
  readonly adapter_version = ADAPTER_VERSION
  readonly capability_card: ToolBrokerCapabilityCard = {
    schema: 'sara.toolbroker.capability-card.v2',
    id: ADAPTER_ID,
    version: ADAPTER_VERSION,
    name: 'MOCO invoice read',
    provider: 'moco',
    purpose: 'Read normalized MOCO invoice previews in provider date order.',
    when_to_use: 'Use for read-only questions about MOCO invoices.',
    when_not_to_use: 'Do not use for email evidence, invoice writes, or non-MOCO systems.',
    operations: ['read'],
    entities: ['invoice'],
    modes: ['latest_n'],
    profiles: [],
    required_prepared_data: [],
    optional_prepared_data: [],
    coverage_requirements: ['Return live-read freshness and explicit requested-window coverage.'],
    result_levels: ['preview'],
    risk: 'read_only',
    risk_class: 'low',
    latency_class: 'fast',
    cost_class: 'low',
    normalized_schema_version: 'invoice.preview.v1',
    output_artifact: 'record_preview',
    fallbacks: ['Return a normalized provider error with retryability and safe provider context.'],
    eval_gate: 'semantic_connector_read_eval',
    adapter: {
      id: ADAPTER_ID,
      version: ADAPTER_VERSION,
      manifest_version: 'moco.invoice.v1',
    },
  }
  readonly adapter_manifest = createToolBrokerAdapterManifest({
    card: this.capability_card,
    resourceKeys: ['invoices'],
    collectionPaths: ['/invoices'],
    semanticSortField: 'invoice_date',
    providerSort: { field: 'date', direction: 'desc', expression: 'date desc' },
    modeParameters: {
      latest_n: { page: 1, per_page: 'count', sort_by: 'date desc' },
    },
    projectionVersion: 'invoice-preview.v1',
    canonicalFields: [
      'ref',
      'provider',
      'entity',
      'external_id',
      'identifier',
      'date',
      'due_date',
      'customer_id',
      'customer_name',
      'status',
      'net_total',
      'gross_total',
      'currency',
    ],
  })

  matchesConnection(connection: ToolBrokerConnectionDescriptor): boolean {
    try {
      const hostname = new URL(connection.base_url).hostname.toLowerCase()
      return hostname === 'mocoapp.com' || hostname.endsWith('.mocoapp.com')
    } catch {
      return false
    }
  }

  matchesResource(resource: ToolBrokerResourceDescriptor): boolean {
    if (resource.resource_key.toLowerCase() !== 'invoices') return false
    return resource.operations.some(
      (operation) =>
        operation.method.toUpperCase() === 'GET' &&
        operation.path.replace(/\/+$/, '') === '/invoices'
    )
  }

  canHandle(intent: ToolBrokerIntent): intent is MocoLatestInvoicesIntent {
    return (
      intent.operation === 'read' &&
      intent.entity === 'invoice' &&
      intent.mode === 'latest_n' &&
      ((!intent.provider && !intent.providers) ||
        intent.provider === 'moco' ||
        intent.providers?.includes('moco')) &&
      intent.result_level === 'preview'
    )
  }

  validateIntent(intent: ToolBrokerIntent): MocoLatestInvoicesIntent {
    if (!this.canHandle(intent)) {
      throw new ToolBrokerError({
        code: 'UNSUPPORTED_INTENT',
        message: 'The MOCO invoice adapter supports only read/invoice/latest_n preview intents.',
        provider: 'moco',
        entity: 'invoice',
      })
    }
    if (!Number.isInteger(intent.count) || intent.count < MIN_COUNT || intent.count > MAX_COUNT) {
      throw new ToolBrokerError({
        code: 'INVALID_ARGUMENT',
        message: `Invoice count must be an integer between ${MIN_COUNT} and ${MAX_COUNT}.`,
        provider: 'moco',
        entity: 'invoice',
        field: 'count',
        safe_details: {
          minimum: MIN_COUNT,
          maximum: MAX_COUNT,
          received: intent.count,
        },
      })
    }
    return { ...intent, provider: 'moco', count: intent.count ?? 3 }
  }

  buildRequest(intent: ToolBrokerIntent): ToolBrokerProviderRequest {
    const validated = this.validateIntent(intent)
    return {
      method: 'GET',
      path: '/invoices',
      query: {
        page: 1,
        per_page: validated.count,
        sort_by: 'date desc',
      },
    }
  }

  normalize(
    response: unknown,
    intent: ToolBrokerIntent,
    context: ToolBrokerNormalizationContext
  ): ToolBrokerReadResult<MocoInvoicePreview> {
    const validated = this.validateIntent(intent)
    assertExecutionContext(context)
    const extracted = extractProviderResponse(response)
    const warnings: ToolBrokerWarning[] = []
    const candidates = extracted.records
      .map((record) => normalizeCandidate(record, warnings))
      .filter((candidate): candidate is NormalizedCandidate => candidate !== null)
      .sort(compareCandidates)

    const uniqueCandidates: NormalizedCandidate[] = []
    const seenRefs = new Set<string>()
    for (const candidate of candidates) {
      if (seenRefs.has(candidate.preview.ref)) {
        warnings.push({
          code: 'DUPLICATE_RECORD',
          message: 'A duplicate MOCO invoice record was omitted.',
          record_ref: candidate.preview.ref,
        })
        continue
      }
      seenRefs.add(candidate.preview.ref)
      uniqueCandidates.push(candidate)
    }

    const records = uniqueCandidates.slice(0, validated.count).map((candidate) => candidate.preview)
    const isCompleteForRequest = records.length === validated.count
    if (!isCompleteForRequest) {
      warnings.push({
        code: 'RESULT_COUNT_INCOMPLETE',
        message: `MOCO returned ${records.length} usable invoices for a request of ${validated.count}.`,
      })
    }

    return {
      status: isCompleteForRequest ? 'success' : 'partial',
      intent: {
        operation: 'read',
        entity: 'invoice',
        mode: 'latest_n',
        provider: 'moco',
        count: validated.count,
        coverage_goal: 'bounded',
        result_level: 'preview',
      },
      records,
      coverage: {
        status: isCompleteForRequest ? 'complete_for_request' : 'partial',
        scope: 'requested_window',
        requested_count: validated.count,
        returned_count: records.length,
        examined_count: extracted.records.length,
        normalized_count: uniqueCandidates.length,
        omitted_count: Math.max(0, uniqueCandidates.length - records.length),
        provider_page: 1,
        provider_page_size: validated.count,
        semantic_sort: {
          field: 'invoice_date',
          direction: 'desc',
        },
        provider_sort: {
          field: 'date',
          direction: 'desc',
          expression: 'date desc',
        },
        has_more: extracted.has_more,
        negative_claims_allowed: false,
      },
      freshness: {
        source_mode: context.source_mode,
        status: context.freshness_status ?? (context.source_mode === 'live' ? 'fresh' : 'unknown'),
        fetched_at: context.fetched_at,
        source_updated_at: context.source_updated_at ?? null,
      },
      provenance: {
        provider: 'moco',
        connection_ref: context.connection_ref,
        resource: 'invoices',
        operation: 'GET /invoices',
        request_ref: context.request_ref ?? null,
        adapter: {
          id: ADAPTER_ID,
          version: ADAPTER_VERSION,
        },
        source_refs: records.map((record) => record.ref),
      },
      trust: {
        tier: 'connected_provider',
        data_classification: 'untrusted_observation',
        prompt_authority: false,
        tool_control_authority: false,
      },
      warnings,
    }
  }

  buildRecordQuery(intent: ToolBrokerIntent): ConnectorRecordQueryInput {
    const validated = this.validateIntent(intent)
    return {
      limit: validated.count,
      offset: 0,
      sort: { field_key: 'date', direction: 'desc' },
    }
  }

  normalizeRecords(
    records: ConnectorRecord[],
    intent: ToolBrokerIntent,
    context: ToolBrokerNormalizationContext
  ): ToolBrokerReadResult<MocoInvoicePreview> {
    return this.normalize(
      records.map((record) => ({ ...record.payload_json, id: record.external_id })),
      intent,
      context
    )
  }
}

type AnyProviderAdapter = ProviderAdapter<ToolBrokerIntent, unknown>

/**
 * Canonical model-advertised provider adapters. Historical compatibility adapters are deliberately
 * not listed here; they remain available through `defaultToolBrokerRuntimeAdapters` for exact
 * version-pinned dispatch of existing runs.
 */
export function defaultToolBrokerCapabilityAdapters(): AnyProviderAdapter[] {
  return [...defaultSemanticConnectorAdapters(), mcpReadAdapter]
}

/** Adapters executable by the Broker, including historical exact-version compatibility entries. */
export function defaultToolBrokerRuntimeAdapters(): AnyProviderAdapter[] {
  return [new MocoInvoiceAdapter(), ...defaultToolBrokerCapabilityAdapters()]
}

/**
 * Compatibility surface for older direct reads that select only provider/entity/mode. Exact
 * capability calls use `defaultToolBrokerCapabilityAdapters`; keeping this narrower surface avoids
 * making an existing provider-only MOCO read ambiguous with its overlapping reviewed capability.
 */
export function defaultToolBrokerDirectReadAdapters(): AnyProviderAdapter[] {
  return defaultSemanticConnectorAdapters()
}
