import { MOCO_OPEN_INVOICE_READ_INSTRUCTION } from '../ReadCoverageModelView'
import { assistantReadDisplayLabels } from '../../coreengine/presenter/sanitizeAssistantOutput'
import { ToolBrokerError } from '../errors/ToolBrokerError'
import { pipedriveMentionedUsers } from '../../connectors/adapters/PipedriveDiscussionRead'
import type {
  ToolBrokerCapabilityCard,
  ToolBrokerConnectionDescriptor,
  ToolBrokerIntent,
  MocoInvoiceAggregate,
  MocoOpenInvoiceView,
  MocoInvoiceMoneyTotal,
  ToolBrokerNormalizationContext,
  ToolBrokerProviderRequest,
  ToolBrokerReadResult,
  ToolBrokerResourceDescriptor,
  ToolBrokerSemanticPreview,
  ToolBrokerWarning,
} from '../types'
import type {
  ConnectorRecord,
  ConnectorRecordQueryInput,
  ConnectorResourceOperation,
} from '../../connectors/contracts'
import type { ProviderAdapter } from './ProviderAdapter'
import {
  TOOL_BROKER_ADAPTER_REPLAY_INPUT_SCHEMA,
  createToolBrokerAdapterManifest,
  type ToolBrokerAdapterManifestRecord,
  type ToolBrokerAdapterReplayInputV1,
} from './AdapterManifest'
import {
  DOLIBARR_INVOICE_SEARCH_FIELDS,
  DOLIBARR_THIRDPARTY_SEARCH_FIELDS,
  buildDolibarrDateSqlFilter,
  buildDolibarrSqlFilters,
  joinDolibarrSqlFilters,
} from './DolibarrSqlFilter'

const MAX_COUNT = 100
const DEFAULT_COUNT = 3
const INTERACTION_EXCERPT_MAX_CHARS = 800

type SemanticEntity = 'invoice' | 'interaction' | 'contact' | 'customer' | 'deal' | 'activity'
type SemanticMode = 'latest_n' | 'search' | 'get_detail' | 'aggregate'
type OrderDirection = 'asc' | 'desc'

/** Inclusive calendar-day bounds (YYYY-MM-DD); either side may be open. */
interface ReadPeriod {
  from: string | null
  to: string | null
}

/** One exact filter the provider documents a request parameter for. */
interface TypedFilterSpec {
  parameter: string
  /** What the value must be, for the rejection the model reads. */
  expects: string
  /** The provider value, or null when the given value cannot be sent as this parameter. */
  coerce: (raw: unknown) => string | number | null
}

/**
 * What one read does with the inputs that are not `query`: ordering, period, exact filters and
 * entities. Built once per path and used by the request builder AND the result builder, so what
 * was sent and what the result says about it cannot drift apart. Every input ends up either in
 * the request (`direction`, `period`, `filterParameters`) or in `notes` — never in neither.
 */
interface ReadPlan {
  direction: OrderDirection
  /** An explicit ordering was requested and this path honours it. */
  orderRequested: boolean
  /** Set only when the provider request carries the period. */
  period: ReadPeriod | null
  /** Provider parameter -> value, for exact filters the provider documents. */
  filterParameters: Record<string, string | number>
  /** Validated typed filters applied locally to the provider records actually examined. */
  localFilterParameters: Record<string, string | number>
  notes: ToolBrokerWarning[]
  /** The provider applies something the record store cannot: the read must go to the provider. */
  providerOnly: boolean
}

interface AdapterConfig {
  provider: string
  id: string
  version: string
  /** Provider-specific executable identity may differ from the neutral capability facade. */
  technicalAdapterId?: string
  technicalAdapterVersion?: string
  normalizedSchemaVersion?: string
  name: string
  purpose: string
  whenToUse: string
  whenNotToUse: string
  entities: SemanticEntity[]
  modes: SemanticMode[]
  resourceKeys: string[]
  resourcePaths: string[]
  semanticSortField: string
  providerSort: { field: string; direction: 'asc' | 'desc'; expression: string } | null
  manifest: {
    modeParameters: Record<string, Record<string, string | number | boolean>>
    queryParameter?: string | null
    projectionVersion: string
    canonicalFields: string[]
    textLimits?: Record<string, number>
  }
  /**
   * Free-text match applied by the adapter over the records the provider already returned.
   *
   * Only set this where the provider declares NO searchable parameter for the resource. It runs on
   * the live path alone — the synced path's search is executed by the record store — and it can
   * only see what a bounded page contained, so `buildResult` marks every filtered result `partial`
   * and forbids a negative claim.
   */
  clientFilter?: (record: ToolBrokerSemanticPreview, query: string) => boolean
  /**
   * The provider's documented ordering expression for a direction, when it has one. Absent means
   * the list read cannot be ordered through the request; a requested order is then reported as
   * not applied on the live path.
   */
  providerOrderExpression?: (direction: OrderDirection) => string
  /**
   * The request parameters that carry `providerOrderExpression`. A live window is only "the N
   * oldest" or "the N newest" when one of them was actually in the request that was sent.
   */
  providerOrderParameters?: readonly string[]
  /** True when the provider documents a period filter on the list read and `buildQuery` sends it. */
  providerFiltersPeriod?: boolean
  /** `filters` keys (lower case) the provider documents an exact request parameter for. */
  typedFilters?: Record<string, TypedFilterSpec>
  /** Typed predicates with no documented provider filter; their coverage stays page-bounded. */
  localFilters?: Record<string, TypedFilterSpec>
  localFilterMatch?: (
    record: ToolBrokerSemanticPreview,
    filters: Readonly<Record<string, string | number>>
  ) => boolean
  buildQuery: (
    intent: ToolBrokerIntent,
    externalId: string | undefined,
    plan: ReadPlan
  ) => Record<string, string | number | boolean>
  normalizeRecord: (
    record: Record<string, unknown>,
    intent: ToolBrokerIntent,
    context: ToolBrokerNormalizationContext,
    warnings: ToolBrokerWarning[]
  ) => ToolBrokerSemanticPreview | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeId(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function pipedriveUserId(value: unknown): number | null {
  const scalar = isRecord(value) ? value.value ?? value.id : value
  if (typeof scalar !== 'number' &&
    (typeof scalar !== 'string' || !/^[1-9]\d*$/.test(scalar.trim()))) return null
  const id = Number(scalar)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

function pipedriveRoleMatch(value: unknown, context: ToolBrokerNormalizationContext): boolean | null {
  const connected = pipedriveUserId(context.connected_provider_user_id)
  const role = pipedriveUserId(value)
  return connected === null || role === null ? null : connected === role
}

function text(value: unknown, max = 240): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const valueText = String(value).trim()
  return valueText ? valueText.slice(0, max) : null
}

function decodeHtmlEntities(value: string): string {
  const named = value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")

  return named
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => {
      const codePoint = Number.parseInt(hex, 16)
      return Number.isInteger(codePoint) && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : ' '
    })
    .replace(/&#(\d+);/g, (_match, decimal: string) => {
      const codePoint = Number.parseInt(decimal, 10)
      return Number.isInteger(codePoint) && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : ' '
    })
}

function boundedPlainText(
  value: unknown,
  maxChars: number
): { value: string | null; truncated: boolean } {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return { value: null, truncated: false }
  }
  const normalized = decodeHtmlEntities(String(value))
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!normalized) return { value: null, truncated: false }
  if (normalized.length <= maxChars) return { value: normalized, truncated: false }
  return { value: `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`, truncated: true }
}

function numberValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) {
    return Number(value)
  }
  return null
}

function dateValue(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim() || !Number.isFinite(Date.parse(value))) return null
  return value.trim()
}

function nested(record: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    const value = record[key]
    if (value !== undefined && value !== null) return value
  }
  return null
}

function nestedName(value: unknown): string | null {
  if (!isRecord(value)) return text(value)
  return text(nested(value, 'name', 'title', 'display_name', 'label'))
}

/**
 * The first non-empty line of a postal address block.
 *
 * Moco invoices carry no customer object, only `customer_id` and `recipient_address`
 * (company, recipient, street, one per line), whose first line is the billed company. Without
 * this the preview cannot name the customer of any Moco invoice.
 */
export function firstAddressLine(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const line = value
    .split(/\r?\n/)
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate.length > 0)
  return line ? text(line) : null
}

const REPLAY_PRIMITIVE_FIELDS = [
  'id',
  'external_id',
  'externalId',
  'uuid',
  'identifier',
  'ref',
  'subject',
  'title',
  'name',
  'date',
  'datef',
  'add_time',
  'created_at',
  'update_time',
  'customer_name',
  'company_name',
  'status',
  'status_text',
  'state',
  'total',
  'total_ht',
  'net_total',
  'value',
  'amount',
  'invoiceNumber',
  'invoiceDate',
  'sumNet',
  'sumGross',
  'currency',
  'currency_code',
  'customer_id',
  'socid',
  'org_id',
  'org_name',
  'deal_id',
  'lead_id',
  'person_id',
  'discussion_kind',
  'note_id',
  'comment_id',
  'user_id',
  'owner_id', 'assigned_user_name', 'creator_user_id', 'done', 'due_date', 'due_time', 'type',
]

const REPLAY_NESTED_FIELDS = [
  'contact',
  'customer',
  'company',
  'organization',
  'person',
  'deal',
  'user',
  'lead',
]

function replayNestedProjection(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null
  const output: Record<string, unknown> = {}
  for (const key of ['id', 'name', 'title', 'display_name', 'label', 'email']) {
    const nestedValue = value[key]
    if (
      typeof nestedValue === 'string' ||
      typeof nestedValue === 'number' ||
      typeof nestedValue === 'boolean'
    ) {
      output[key] = nestedValue
    }
  }
  return Object.keys(output).length > 0 ? output : null
}

function replayRecordProjection(value: unknown, entity: string, provider: string): Record<string, unknown> | null {
  if (!isRecord(value)) return null
  const payload = isRecord(value.payload_json)
    ? { ...value.payload_json, id: value.external_id, display_name: value.display_name }
    : value
  const output: Record<string, unknown> = {}
  for (const key of [...REPLAY_PRIMITIVE_FIELDS, 'reversal']) {
    const fieldValue = payload[key]
    if (fieldValue === null && ['owner_id', 'user_id', 'creator_user_id'].includes(key)) {
      output[key] = null
    }
    if (
      typeof fieldValue === 'string' ||
      typeof fieldValue === 'number' ||
      typeof fieldValue === 'boolean'
    ) {
      output[key] = fieldValue
    }
  }
  if (provider === 'hubspot' && entity === 'contact') {
    const properties = isRecord(payload.properties) ? payload.properties : {}
    output.properties = Object.fromEntries(
      ['firstname', 'lastname', 'email'].filter(key => typeof properties[key] === 'string')
        .map(key => [key, properties[key]])
    )
    for (const key of ['createdAt', 'updatedAt']) {
      if (typeof payload[key] === 'string') output[key] = payload[key]
    }
  }
  for (const key of REPLAY_NESTED_FIELDS) {
    const projected = replayNestedProjection(payload[key])
    if (projected) output[key] = projected
  }
  for (const key of ['owner_id', 'user_id', 'creator_user_id']) {
    if (!isRecord(payload[key])) continue
    const id = payload[key] as Record<string, unknown>
    output[key] = Object.fromEntries(Object.entries(id).filter(([field, value]) =>
      ['id', 'value'].includes(field) &&
      (value === null || typeof value === 'string' || typeof value === 'number')))
  }
  // Pipedrive carries a contact's organization as `org_id: {name, value}`; keep just those two.
  if (isRecord(payload.org_id)) {
    const organization: Record<string, unknown> = {}
    for (const key of ['name', 'value']) {
      const part = payload.org_id[key]
      if (typeof part === 'string' || typeof part === 'number') organization[key] = part
    }
    if (Object.keys(organization).length > 0) output.org_id = organization
  }
  // Only the line the preview derives `customer_name` from; the rest of the address is not needed.
  const recipientLine = firstAddressLine(payload.recipient_address)
  if (recipientLine) output.recipient_address = recipientLine
  const sevdeskRecipientLine = firstAddressLine(payload.address)
  if (sevdeskRecipientLine) output.address = sevdeskRecipientLine
  if (entity === 'activity' && typeof payload.note === 'string') output.note = payload.note
  if (entity === 'interaction') {
    if (payload.discussion_kind === 'note' || payload.discussion_kind === 'comment') {
      if (typeof payload.content === 'string') output.content = payload.content
      if (Array.isArray(payload.mentioned_users)) output.mentioned_users = payload.mentioned_users
      return Object.keys(output).length > 0 ? output : null
    }
    const content = boundedPlainText(
      nested(payload, 'content', 'note', 'body', 'text', 'description'),
      INTERACTION_EXCERPT_MAX_CHARS
    )
    if (content.value) output.content = content.value
  }
  return Object.keys(output).length > 0 ? output : null
}

/** Keys under which the connected providers wrap a record list. */
const RECORD_LIST_KEYS = ['data', 'items', 'results', 'objects'] as const

/**
 * Why a 2xx body (or one element of it) is an error report rather than data, or null.
 *
 * The Broker rejects non-2xx responses before normalization, so what arrives here with an error
 * shape is a provider soft error (`{success:false,...}` — Pipedrive), an error object served with
 * 200 by a proxy or a misconfigured base URL (`{error:{code,message}}` — Dolibarr's error shape,
 * `{error,error_description}` — OAuth), or an HTML gateway page. A real record carries an
 * identity; an error report does not, which is what keeps a record with an `error` field of its
 * own from being mistaken for one.
 */
function providerErrorSignal(value: unknown): { reason: string; code: string | null } | null {
  if (!isRecord(value)) return null
  const rawCode =
    value.errorCode ??
    value.error_code ??
    (isRecord(value.error) ? (value.error.code ?? value.error.status) : null) ??
    (typeof value.error === 'string' ? value.error : null)
  const code =
    (typeof rawCode === 'string' || typeof rawCode === 'number') &&
    /^[\w.-]{1,40}$/.test(String(rawCode))
      ? String(rawCode)
      : null
  if (value.success === false) return { reason: 'success=false', code }
  const identified = normalizeId(nested(value, 'id', 'external_id', 'externalId', 'uuid')) !== null
  if (identified) return null
  if (value.error !== undefined && value.error !== null && value.error !== false) {
    return { reason: 'error object', code }
  }
  if (Array.isArray(value.errors) && value.errors.length > 0) return { reason: 'errors list', code }
  return null
}

function invalidProviderResponse(
  provider: string,
  entity: string,
  reason: string,
  code: string | null
): ToolBrokerError {
  return new ToolBrokerError({
    code: 'PROVIDER_RESPONSE_INVALID',
    message: `The ${provider} provider answered the ${entity} read with ${reason}${
      code ? ` (provider code ${code})` : ''
    } instead of records. This is a provider or connection error, not an empty result: do not report that no ${entity} records exist.`,
    retryable: false,
    provider,
    entity,
    safe_details: { reason, ...(code ? { provider_code: code } : {}) },
  })
}

/**
 * The record list of a provider response, or a `PROVIDER_RESPONSE_INVALID` rejection.
 *
 * Same rule the legacy `MocoInvoiceAdapter` always enforced ("must be an array or an object
 * containing a data array"), widened to the list wrappers the other providers use. Before this,
 * anything that was not a list normalized to `[]`, i.e. an expired token or a gateway page read
 * as "the provider has no records" (connector filter audit 2026-10-05 #5).
 *
 * The uConnector hands over a body that is not a list as a single element (`[{error:...}]`), so
 * the elements are checked as well as the envelope. Genuinely empty answers stay empty: `[]`,
 * `{data: []}`, Pipedrive's `{success: true, data: null}`, and an absent body.
 */
function extractRecords(response: unknown, provider: string, entity: string): unknown[] {
  if (response === null || response === undefined) return []
  const checked = (records: unknown[]): unknown[] => {
    for (const record of records) {
      const signal = providerErrorSignal(record)
      if (signal) throw invalidProviderResponse(provider, entity, signal.reason, signal.code)
    }
    return records
  }
  if (Array.isArray(response)) return checked(response)
  if (!isRecord(response)) {
    throw invalidProviderResponse(
      provider,
      entity,
      typeof response === 'string' ? 'a text or HTML page' : `a ${typeof response} body`,
      null
    )
  }
  const signal = providerErrorSignal(response)
  if (signal) throw invalidProviderResponse(provider, entity, signal.reason, signal.code)
  for (const key of RECORD_LIST_KEYS) {
    if (Array.isArray(response[key])) return checked(response[key] as unknown[])
  }
  if (RECORD_LIST_KEYS.some((key) => key in response && response[key] === null)) return []
  // A body that identifies itself is one record (a detail read handed over unwrapped).
  if (normalizeId(nested(response, 'id', 'external_id', 'externalId', 'uuid')) !== null) {
    return [response]
  }
  throw invalidProviderResponse(provider, entity, 'an object without a record list', null)
}

function externalIdFromRef(ref: string | undefined): string | undefined {
  if (!ref) return undefined
  const value = ref.split(':').pop()?.trim()
  return value || undefined
}

function operationFor(
  resource: ToolBrokerResourceDescriptor,
  paths: string[]
): ConnectorResourceOperation | null {
  const normalizedPaths = new Set(paths.map((path) => path.replace(/\/$/, '').toLowerCase()))
  return (
    resource.operations.find(
      (operation) =>
        operation.method.toUpperCase() === 'GET' &&
        normalizedPaths.has(operation.path.replace(/\/$/, '').toLowerCase())
    ) ??
    resource.operations.find((operation) => operation.method.toUpperCase() === 'GET') ??
    null
  )
}

function buildPreview(
  provider: string,
  entity: SemanticEntity,
  record: Record<string, unknown>,
  context: ToolBrokerNormalizationContext,
  warnings: ToolBrokerWarning[]
): ToolBrokerSemanticPreview | null {
  const externalId = normalizeId(nested(record, 'id', 'external_id', 'externalId', 'uuid'))
  if (!externalId) {
    warnings.push({
      code: 'MISSING_EXTERNAL_ID',
      message: `The ${provider} provider returned a ${entity} without a stable external ID.`,
    })
    return null
  }

  const ref = `${provider}:${entity}:${encodeURIComponent(externalId)}`
  const customer = nested(record, 'customer', 'company', 'organization', 'person')
  const customerName =
    nestedName(customer) ??
    text(nested(record, 'customer_name', 'company_name')) ??
    firstAddressLine(record.recipient_address)
  const date = dateValue(nested(record, 'date', 'datef', 'add_time', 'created_at', 'update_time'))
  const title = text(nested(record, 'identifier', 'ref', 'subject', 'title', 'name'))
  const status = text(nested(record, 'status', 'status_text', 'state'))
  const amount = numberValue(nested(record, 'total', 'total_ht', 'net_total', 'value', 'amount'))
  const currency = text(nested(record, 'currency', 'currency_code'), 16)

  return {
    ref,
    provider,
    entity,
    external_id: externalId,
    title,
    subtitle: [customerName, date, status].filter(Boolean).join(' · ') || null,
    date,
    // `socid` is Dolibarr's thirdparty id on an invoice.
    customer_id: normalizeId(
      isRecord(customer) ? customer.id : nested(record, 'customer_id', 'socid')
    ),
    customer_name: customerName,
    status,
    amount,
    currency,
    fields: {
      source_mode: context.source_mode,
    },
  }
}

function card(config: AdapterConfig): ToolBrokerCapabilityCard {
  return {
    schema: 'sara.toolbroker.capability-card.v2',
    id: config.id,
    version: config.version,
    name: config.name,
    provider: config.provider,
    purpose: config.purpose,
    when_to_use: config.whenToUse,
    when_not_to_use: config.whenNotToUse,
    ...(config.typedFilters && Object.keys(config.typedFilters).length ? {
      filter_contract: Object.fromEntries(Object.entries(config.typedFilters)
        .map(([field, spec]) => [field, spec.expects])),
    } : {}),
    operations: ['read'],
    entities: config.entities,
    modes: config.modes,
    profiles: [],
    required_prepared_data: [],
    optional_prepared_data: ['uconnector_record', 'uconnector_record_field_index'],
    coverage_requirements: [
      'Return freshness, pagination, and completeness state with every result.',
      'Never turn a bounded page into an exhaustive negative claim.',
    ],
    result_levels: ['preview', 'summary', 'full'],
    risk: 'read_only',
    risk_class: 'low',
    latency_class: 'fast',
    cost_class: 'low',
    normalized_schema_version: config.normalizedSchemaVersion ?? 'semantic.preview.v1',
    output_artifact: 'record_preview',
    fallbacks: [
      'Use synced records, then safe live GET, then return precise setup or coverage state.',
    ],
    eval_gate: 'semantic_connector_read_eval',
    adapter: {
      id: config.technicalAdapterId ?? config.id,
      version: config.technicalAdapterVersion ?? config.version,
      manifest_version: `${config.technicalAdapterId ?? config.id}.v1`,
    },
  }
}

export class ConfiguredSemanticAdapter implements ProviderAdapter<
  ToolBrokerIntent,
  ToolBrokerSemanticPreview
> {
  readonly provider: string
  readonly adapter_id: string
  readonly adapter_version: string
  readonly capability_card: ToolBrokerCapabilityCard
  readonly adapter_manifest: ToolBrokerAdapterManifestRecord

  constructor(private readonly config: AdapterConfig) {
    this.provider = config.provider
    this.adapter_id = config.technicalAdapterId ?? config.id
    this.adapter_version = config.technicalAdapterVersion ?? config.version
    this.capability_card = card(config)
    this.adapter_manifest = createToolBrokerAdapterManifest({
      card: this.capability_card,
      resourceKeys: config.resourceKeys,
      collectionPaths: config.resourcePaths,
      semanticSortField: config.semanticSortField,
      providerSort: config.providerSort,
      modeParameters: config.manifest.modeParameters,
      queryParameter: config.manifest.queryParameter,
      projectionVersion: config.manifest.projectionVersion,
      canonicalFields: config.manifest.canonicalFields,
      textLimits: config.manifest.textLimits,
    })
  }

  matchesConnection(connection: ToolBrokerConnectionDescriptor): boolean {
    const host = (() => {
      try {
        return new URL(connection.base_url).hostname.toLowerCase()
      } catch {
        return ''
      }
    })()
    return this.config.provider === 'moco'
      ? host === 'mocoapp.com' || host.endsWith('.mocoapp.com')
      : this.config.provider === 'sevdesk'
        ? host === 'my.sevdesk.de' && (() => {
            const url = new URL(connection.base_url)
            return url.protocol === 'https:' && !url.port && !url.search && !url.hash &&
              url.pathname.replace(/\/+$/, '') === '/api/v1'
          })()
      : this.config.provider === 'dolibarr'
        ? String(connection.metadata_json.provider ?? '')
            .toLowerCase()
            .includes('dolibarr') ||
          String(connection.metadata_json.system ?? '')
            .toLowerCase()
            .includes('dolibarr') ||
          connection.base_url.toLowerCase().includes('/htdocs/api') ||
          connection.base_url.toLowerCase().includes('/api/index.php')
      : this.config.provider === 'custom'
        ? typeof connection.connector_key === 'string' &&
          /^custom\.[a-z0-9][a-z0-9-]{0,62}$/.test(connection.connector_key)
      : this.config.provider === 'hubspot'
        ? host === 'api.hubapi.com' && (() => {
            const url = new URL(connection.base_url)
            return url.protocol === 'https:' && !url.port
          })()
        : host === 'pipedrive.com' ||
          host === 'api.pipedrive.com' ||
          host.endsWith('.pipedrive.com')
  }

  matchesResource(resource: ToolBrokerResourceDescriptor): boolean {
    const key = resource.resource_key.toLowerCase()
    const keyMatch = this.config.resourceKeys.some((candidate) => candidate === key)
    if (this.config.provider === 'sevdesk') {
      return keyMatch && resource.operations.some((operation) =>
        operation.method.toUpperCase() === 'GET' && operation.path.replace(/\/$/, '') === '/Invoice')
    }
    if (this.config.provider === 'custom') {
      return keyMatch && resource.operations.some((operation) => operation.method.toUpperCase() === 'GET')
    }
    const normalizedPaths = new Set(
      this.config.resourcePaths.map((path) => path.replace(/\/$/, '').toLowerCase())
    )
    const exactReadOperation = resource.operations.find(
      (operation) =>
        operation.method.toUpperCase() === 'GET' &&
        normalizedPaths.has(operation.path.replace(/\/$/, '').toLowerCase())
    )
    return keyMatch && Boolean(exactReadOperation)
  }

  canHandle(intent: ToolBrokerIntent): intent is ToolBrokerIntent {
    const providerMatches =
      !intent.provider && !intent.providers
        ? true
        : intent.provider === this.config.provider ||
          intent.providers?.includes(this.config.provider)
    return Boolean(
      intent.operation === 'read' &&
      providerMatches &&
      this.config.entities.includes(intent.entity as SemanticEntity) &&
      this.config.modes.includes((intent.mode ?? 'search') as SemanticMode) &&
      (intent.result_level ?? 'preview') !== 'full_with_raw'
    )
  }

  validateIntent(intent: ToolBrokerIntent): ToolBrokerIntent {
    if (!this.canHandle(intent)) {
      throw new ToolBrokerError({
        code: 'UNSUPPORTED_INTENT',
        message: `The ${this.provider} semantic adapter does not support this read intent.`,
        provider: this.provider,
        entity: intent.entity,
      })
    }
    const count = intent.count ?? DEFAULT_COUNT
    if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) {
      throw new ToolBrokerError({
        code: 'INVALID_ARGUMENT',
        message: 'Read count must be an integer between 1 and 100.',
        provider: this.provider,
        entity: intent.entity,
        field: 'count',
        safe_details: { received: intent.count, minimum: 1, maximum: MAX_COUNT },
      })
    }
    if (intent.mode === 'get_detail' && !externalIdFromRef(intent.record_ref)) {
      throw new ToolBrokerError({
        code: 'INVALID_ARGUMENT',
        message: 'A stable record reference is required for detail reads.',
        provider: this.provider,
        entity: intent.entity,
        field: 'record_ref',
      })
    }
    if (this.config.provider === 'sevdesk' && intent.mode === 'get_detail' &&
        (!intent.record_ref?.startsWith('sevdesk:invoice:') ||
          !/^[1-9]\d*$/.test(externalIdFromRef(intent.record_ref) ?? ''))) {
      throw new ToolBrokerError({ code: 'INVALID_ARGUMENT', provider: this.provider,
        entity: intent.entity, field: 'record_ref',
        message: 'sevDesk detail reads require the sevdesk:invoice:<positive integer id> reference returned by the same provider.' })
    }
    return {
      ...intent,
      provider: this.provider,
      mode: intent.mode ?? 'search',
      count,
      coverage_goal: intent.coverage_goal ?? 'bounded',
      result_level: intent.result_level ?? 'preview',
    }
  }

  buildRequest(intent: ToolBrokerIntent): ToolBrokerProviderRequest {
    const validated = this.validateIntent(intent)
    const externalId = externalIdFromRef(validated.record_ref)
    const path =
      validated.mode === 'get_detail'
        ? `${this.config.resourcePaths[0]!.replace(/\/$/, '')}/${encodeURIComponent(externalId!)}`
        : this.config.resourcePaths[0]!
    return {
      method: 'GET',
      path,
      query: this.config.buildQuery(
        validated,
        externalId,
        planRead(this.config, validated, 'live')
      ),
    }
  }

  /**
   * True when the provider request carries a period or an exact filter. The uConnector record
   * store cannot be trusted to express either (its filters depend on per-activation field typing),
   * while the provider applies them exactly — same reasoning as the Moco customer filter. The
   * Broker then reads the provider instead of the synced copy.
   */
  requiresProviderRead(intent: ToolBrokerIntent): boolean {
    // Invoice dates and fulltextSearch are provider facts; the generic synced projection cannot
    // establish sevDesk search or ordering coverage.
    if (this.config.provider === 'sevdesk') return true
    // Discussions need live comments; activities need the current connected assignee and cursor scope.
    if (['pipedrive.crm.interaction.search', 'pipedrive.crm.activity.search'].includes(this.adapter_id)) return true
    return planRead(this.config, this.validateIntent(intent), 'live').providerOnly
  }

  buildRequestForResource(
    intent: ToolBrokerIntent,
    resource: ToolBrokerResourceDescriptor
  ): ToolBrokerProviderRequest {
    const validated = this.validateIntent(intent)
    const operation = this.config.provider === 'sevdesk'
      ? resource.operations.find((candidate) => candidate.method.toUpperCase() === 'GET' &&
          candidate.path.replace(/\/$/, '') === '/Invoice')
      : operationFor(resource, this.config.resourcePaths)
    if (!operation) return this.buildRequest(validated)
    const externalId = externalIdFromRef(validated.record_ref)
    let path = operation.path
    if (validated.mode === 'get_detail' && externalId) {
      path = path.includes('{')
        ? path.replace(/\{[^}]+\}/, encodeURIComponent(externalId))
        : `${path.replace(/\/$/, '')}/${encodeURIComponent(externalId)}`
    }
    return {
      method: 'GET',
      path,
      query: this.config.buildQuery(
        validated,
        externalId,
        planRead(this.config, validated, 'live')
      ),
    }
  }

  /** The request parameters that carry the ordering, for the Broker's declared-parameter guard. */
  get providerOrderParameters(): readonly string[] {
    return this.config.providerOrderParameters ?? []
  }

  private sendsProviderOrder(intent: ToolBrokerIntent): boolean {
    const query = this.buildRequest(intent).query
    return this.providerOrderParameters.some((parameter) => parameter in query)
  }

  buildRecordQuery(intent: ToolBrokerIntent): ConnectorRecordQueryInput {
    const validated = this.validateIntent(intent)
    const query: ConnectorRecordQueryInput = {
      limit: Math.min(validated.count ?? DEFAULT_COUNT, 100),
      offset: 0,
      // The record store orders the whole synced copy, so oldest-first is exact here.
      sort: {
        field_key: this.config.semanticSortField,
        direction: planRead(this.config, validated, 'synced').direction,
      },
    }
    if (validated.mode === 'search' && validated.query?.trim())
      query.search = validated.query.trim()
    if (validated.mode === 'get_detail') {
      const externalId = externalIdFromRef(validated.record_ref)
      if (externalId)
        query.filters = [{ field_key: 'external_id', operator: 'eq', value: externalId }]
    }
    return query
  }

  normalizeRecords(
    records: ConnectorRecord[],
    intent: ToolBrokerIntent,
    context: ToolBrokerNormalizationContext
  ): ToolBrokerReadResult<ToolBrokerSemanticPreview> {
    const warnings: ToolBrokerWarning[] = []
    const normalized = records
      .map((record) =>
        this.config.normalizeRecord(
          { ...record.payload_json, id: record.external_id, display_name: record.display_name },
          intent,
          context,
          warnings
        )
      )
      .filter((record): record is ToolBrokerSemanticPreview => Boolean(record))
    return this.buildResult(normalized, intent, context, warnings, records.length, false)
  }

  normalize(
    response: unknown,
    intent: ToolBrokerIntent,
    context: ToolBrokerNormalizationContext
  ): ToolBrokerReadResult<ToolBrokerSemanticPreview> {
    const warnings: ToolBrokerWarning[] = []
    const sourceRecords = extractRecords(response, this.provider, intent.entity)
    const normalized = sourceRecords
      .filter(isRecord)
      .map((record) => this.config.normalizeRecord(record, intent, context, warnings))
      .filter((record): record is ToolBrokerSemanticPreview => Boolean(record))
    return this.buildResult(normalized, intent, context, warnings, context.moco_complete_collection ? sourceRecords.length : normalized.length, true)
  }

  captureReplayInput(
    records: unknown[],
    intent: ToolBrokerIntent,
    context: ToolBrokerNormalizationContext,
    normalizationPath: 'live' | 'synced'
  ): ToolBrokerAdapterReplayInputV1 {
    const validated = this.validateIntent(intent)
    const projectedRecords = records
      .map((record) => replayRecordProjection(record, validated.entity, this.provider))
      .filter((record): record is Record<string, unknown> => Boolean(record))
    return {
      schema: TOOL_BROKER_ADAPTER_REPLAY_INPUT_SCHEMA,
      adapter_id: this.adapter_id,
      adapter_version: this.adapter_version,
      normalization_path: normalizationPath,
      intent: validated,
      context: { ...context },
      examined_count: normalizationPath === 'live' ? projectedRecords.length : records.length,
      records: projectedRecords,
    }
  }

  replayNormalization(
    input: ToolBrokerAdapterReplayInputV1
  ): ToolBrokerReadResult<ToolBrokerSemanticPreview> {
    if (
      input.schema !== TOOL_BROKER_ADAPTER_REPLAY_INPUT_SCHEMA ||
      input.adapter_id !== this.adapter_id ||
      input.adapter_version !== this.adapter_version
    ) {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message: 'Historical replay input does not match this adapter executor.',
        provider: this.provider,
      })
    }
    const intent = this.validateIntent(input.intent)
    const warnings: ToolBrokerWarning[] = []
    const normalized = input.records
      .map((record) => this.config.normalizeRecord(record, intent, input.context, warnings))
      .filter((record): record is ToolBrokerSemanticPreview => Boolean(record))
    return this.buildResult(
      normalized,
      intent,
      input.context,
      warnings,
      input.examined_count,
      input.normalization_path === 'live'
    )
  }

  private buildResult(
    records: ToolBrokerSemanticPreview[],
    intent: ToolBrokerIntent,
    context: ToolBrokerNormalizationContext,
    warnings: ToolBrokerWarning[],
    examinedCount: number,
    liveResponse: boolean
  ): ToolBrokerReadResult<ToolBrokerSemanticPreview> {
    const count = intent.count ?? DEFAULT_COUNT
    const mocoComplete = this.adapter_id === 'moco.invoice.semantic' &&
      context.moco_complete_collection === true && isCollectionRead(intent)
    const query = intent.query?.trim() ?? ''
    const plan = planRead(this.config, intent, liveResponse ? 'live' : 'synced')
    const locallyFiltered =
      liveResponse &&
      Object.keys(plan.localFilterParameters).length > 0 &&
      Boolean(this.config.localFilterMatch)
    const requestedStatuses = mocoComplete && typeof plan.filterParameters.status === 'string'
      ? new Set(plan.filterParameters.status.split(',')) : null
    const statusMatched = requestedStatuses ? records.filter(record => requestedStatuses.has(record.status ?? '')) : records
    const typedMatched = locallyFiltered
      ? statusMatched.filter((record) =>
          this.config.localFilterMatch!(record, plan.localFilterParameters)
        )
      : statusMatched
    /*
     * The client filter is a live-path-only device. `normalizeRecords` is fed by the uConnector
     * record store, which already applied the search server-side (`buildRecordQuery`), so
     * re-filtering there would both double-filter and slander a genuine server-side match as
     * "client_side".
     */
    const clientFiltered =
      liveResponse && Boolean(this.config.clientFilter) && intent.mode === 'search' && query !== ''
    const queryParameter = this.config.manifest.queryParameter
    const providerQueryApplied = Boolean(queryParameter && queryParameter in this.buildRequest(intent).query)
    const queryNotApplied = query !== '' && isCollectionRead(intent) && (
      (intent.mode !== 'search' && this.provider !== 'sevdesk') ||
      (liveResponse && intent.mode === 'search' && !clientFiltered && !providerQueryApplied)
    )
    const matched = clientFiltered
      ? typedMatched.filter((record) => this.config.clientFilter!(record, query))
      : typedMatched
    /*
     * Rule 1 for everything that is not `query`: ordering, period, exact filters, entities. The
     * plan is the same one the request was built from; whatever it could not put into the request
     * is stated here, in the result the model reads.
     */
    warnings.push(...plan.notes)
    if (this.adapter_id === 'moco.invoice.semantic' && !mocoComplete &&
      typeof plan.filterParameters.status === 'string' &&
      !plan.filterParameters.status.split(',').includes('draft')) {
      warnings.push({
        code: 'PARTIAL_RESULT',
        field: 'filters.status',
        message: 'Draft invoices were excluded by the requested status filter. This read does not establish whether drafts exist. Omit any claim that there are no drafts; only a source with explicit draft status and complete coverage (or complete status_totals) can establish that.',
      })
    }
    if (locallyFiltered) {
      const localFilterSummary = Object.entries(plan.localFilterParameters)
        .map(([field, value]) => `${field}=${String(value).slice(0, 80)}`)
        .join(', ')
      warnings.push({
        code: 'LOCAL_FILTER_PAGE_ONLY',
        field: 'filters',
        message: `Typed local filters (${localFilterSummary}) were applied to ${records.length} provider records examined so far; continue with read_cursor while coverage.has_more is true to reach additional matching records.`,
      })
    }
    const sorted = [...matched].sort((left, right) => {
      const leftTime = left.date ? Date.parse(left.date) : 0
      const rightTime = right.date ? Date.parse(right.date) : 0
      if (plan.direction === 'desc') {
        return rightTime - leftTime || right.external_id.localeCompare(left.external_id)
      }
      // Oldest first: undated records last. Records sharing a date are listed by their number or
      // title ascending, so a tie has one stable order here whatever order the source used.
      if (!left.date || !right.date) return left.date ? -1 : right.date ? 1 : 0
      return leftTime - rightTime || tieOrder(left, right)
    })
    const mocoAggregate = this.provider === 'moco' && intent.mode === 'aggregate'
    // Aggregate mode returns the grouped result, never the provider's invoice rows.
    const resultRecords = mocoAggregate ? [] : mocoComplete ? sorted : sorted.slice(0, count)
    /*
     * A client-side filter over a bounded page is NEVER complete for the request: it saw one page,
     * not the resource. Saying otherwise is the false negative presented as fact that this whole
     * change exists to remove.
     */
    const complete = mocoComplete ? !clientFiltered && !queryNotApplied :
      !mocoAggregate && resultRecords.length >= count && !clientFiltered && !locallyFiltered && !queryNotApplied &&
      !(liveResponse && this.provider === 'sevdesk' && isCollectionRead(intent))
    if (!mocoAggregate && !mocoComplete && resultRecords.length < count) {
      warnings.push({
        code: 'RESULT_COUNT_INCOMPLETE',
        message: `${this.provider} returned ${resultRecords.length} usable records for a request of ${count}.`,
      })
    }
    /*
     * A full window is a window, not the resource. Found 2026-10-05 (conversation 15471eae): "die
     * älteste Rechnung an Muehlhof" was read as the 100 newest invoices, the window came back full
     * with `status: success` and no note, and the last row was presented as the oldest. And the
     * other pole (conversation 8f53b866): read oldest first, a full window was taken to mean that
     * still older invoices might exist. So a full window states exactly what it guarantees and
     * what it does not. The Broker withdraws the note when the source itself reports that nothing
     * lies beyond, and downgrades it when the ordering parameter never reached the provider.
     */
    const listRead = !mocoAggregate && isCollectionRead(intent)
    // The record store orders the whole synced copy; a provider orders only when the request
    // carried its ordering parameter.
    const orderApplied = !liveResponse || this.sendsProviderOrder(intent)
    if (listRead && !mocoComplete && resultRecords.length >= count && this.adapter_id !== 'pipedrive.crm.interaction.search') {
      warnings.push(
        resultWindowWarning({
          returned: resultRecords.length,
          direction: plan.direction,
          orderApplied,
          lastDate: resultRecords[resultRecords.length - 1]?.date ?? null,
        })
      )
    }
    if (listRead && orderApplied) {
      const tie = leadingDateTie(resultRecords)
      if (tie) {
        warnings.push(
          resultOrderTieWarning({
            direction: plan.direction,
            date: tie.date,
            titles: tie.records.map((record) => record.title ?? record.external_id),
            reachesWindowEnd:
              tie.records.length === resultRecords.length && resultRecords.length >= count,
          })
        )
      }
    }
    if (mocoAggregate) {
      warnings.push({
        code: 'MOCO_AGGREGATE_AWAITING_COVERAGE',
        message:
          'Moco invoice totals are withheld until the explicit period has complete provider-page coverage.',
      })
    }
    /*
     * A filter is never dropped silently. A search-mode name alone does not prove that a query
     * parameter or a local text filter exists. This also covers collection adapters whose search
     * contract supports typed filters but no free-text term. sevDesk explicitly sends fulltextSearch
     * for latest_n as well as search; other latest_n queries retain their existing warning.
     * The broker may still apply the filter itself (Moco customer resolution) and then withdraws
     * this warning at the service boundary.
     */
    if (queryNotApplied) {
      warnings.push(queryNotAppliedWarning(this.provider, intent.mode, query))
    }
    if (clientFiltered) {
      warnings.push({
        code: 'SEARCH_FILTERED_CLIENT_SIDE',
        message: `The provider has no free-text search on this resource. ${matched.length} of ${records.length} provider records examined so far matched '${query}'; matching was local to those records. Check coverage.has_more and follow the continuation for any remaining pages.`,
      })
    }
    const roleFields = this.provider !== 'pipedrive' ? [] : intent.entity === 'activity'
      ? ['assigned_to_me', 'created_by_me'] : intent.entity === 'deal'
        ? ['owner_is_me', 'created_by_me'] : intent.entity === 'interaction'
          ? ['mentioned_to_me', 'created_by_me'] : []
    const roleCoverage = roleFields.length === 0 ? {} : {
      role_counts_scope: 'returned_records' as const,
      role_counts_record_count: resultRecords.length,
      connected_provider_user_id: pipedriveUserId(context.connected_provider_user_id),
      role_unknown_counts: Object.fromEntries(roleFields.map((field) => [field,
        resultRecords.filter((record) => typeof record.fields[field] !== 'boolean').length])),
      ...Object.fromEntries(roleFields.map((field) => [field + '_count',
        pipedriveUserId(context.connected_provider_user_id) === null ||
          resultRecords.some((record) => typeof record.fields[field] !== 'boolean') ? null :
          resultRecords.filter((record) => record.fields[field] === true).length])),
    }
    return {
      status: complete ? 'success' : 'partial',
      intent: {
        operation: 'read',
        entity: intent.entity,
        mode: intent.mode,
        provider: this.provider,
        count,
        coverage_goal: mocoAggregate ? 'exhaustive' : (intent.coverage_goal ?? 'bounded'),
        result_level: (intent.result_level ?? 'preview') as 'preview',
        ...(query ? { query } : {}),
        ...(intent.filters ? { filters: intent.filters } : {}),
      },
      records: resultRecords,
      ...(this.adapter_id === 'moco.invoice.semantic' && (intent.mode === 'latest_n' || intent.mode === 'search')
        ? { moco_open_invoices: buildMocoOpenInvoiceView(mocoComplete ? records : resultRecords, warnings, mocoComplete) } : {}),
      ...(mocoComplete ? { status_totals: Object.fromEntries(MOCO_INVOICE_STATUSES
          .filter(status => !context.moco_collection_statuses || context.moco_collection_statuses.includes(status))
          .map(status =>
          [status, records.filter(record => record.status === status).length])) } : {}),
      coverage: {
        ...roleCoverage,
        status: complete ? 'complete_for_request' : 'partial',
        scope:
          intent.mode === 'search'
            ? 'search_scope'
            : intent.mode === 'get_detail'
              ? 'record_scope'
              : 'requested_window',
        completeness: mocoAggregate
          ? 'partial'
          : mocoComplete && complete ? 'complete_for_request' : liveResponse
            ? 'bounded'
            : complete
              ? 'complete_for_request'
              : 'partial',
        requested_count: count,
        returned_count: resultRecords.length,
        examined_count: examinedCount,
        normalized_count: sorted.length,
        omitted_count: Math.max(0, sorted.length - resultRecords.length),
        ...(mocoComplete && requestedStatuses
          ? { filter_mode: 'local_typed' as const, filtered_from_n: records.length,
              provider_query_applied: false }
          : clientFiltered
          ? {
              filter_mode: 'client_side' as const,
              filtered_from_n: records.length,
              provider_query_applied: false,
            }
          : locallyFiltered
            ? {
                filter_mode: 'local_typed' as const,
                filtered_from_n: records.length,
              }
          : queryNotApplied
            ? { provider_query_applied: false }
            : {}),
        provider_page: liveResponse ? 1 : null,
        provider_page_size: mocoAggregate ? MAX_COUNT : count,
        semantic_sort: { field: this.config.semanticSortField, direction: plan.direction },
        provider_sort:
          liveResponse && plan.orderRequested && this.config.providerOrderExpression && this.config.providerSort
            ? {
                field: this.config.providerSort.field,
                direction: plan.direction,
                expression: this.config.providerOrderExpression(plan.direction),
              }
            : this.config.providerSort,
        has_more: mocoAggregate ? true : mocoComplete ? false : liveResponse ? null : sorted.length > resultRecords.length,
        negative_claims_allowed: false,
      },
      freshness: {
        source_mode: context.source_mode,
        status: context.freshness_status ?? (context.source_mode === 'live' ? 'fresh' : 'unknown'),
        fetched_at: context.fetched_at,
        source_updated_at: context.source_updated_at ?? null,
      },
      provenance: {
        provider: this.provider,
        connection_ref: context.connection_ref,
        resource: this.config.resourceKeys[0]!,
        operation: `${this.buildRequest(intent).method} ${this.buildRequest(intent).path}`,
        request_ref: context.request_ref ?? null,
        adapter: { id: this.adapter_id, version: this.adapter_version },
        source_refs: (mocoComplete ? records : resultRecords).map((record) => record.ref),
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
}

function invoiceRecord(
  provider: string,
  record: Record<string, unknown>,
  _intent: ToolBrokerIntent,
  context: ToolBrokerNormalizationContext,
  warnings: ToolBrokerWarning[]
): ToolBrokerSemanticPreview | null {
  const preview = buildPreview(provider, 'invoice', record, context, warnings)
  if (!preview || provider !== 'moco' || !context.moco_complete_collection) return preview
  const amount = parseExactDecimal(nested(record, 'total', 'total_ht', 'net_total', 'value', 'amount'))
  return { ...preview, display_labels: assistantReadDisplayLabels(preview.status), fields: { ...preview.fields,
    amount_exact: amount ? formatExactDecimal(amount) : null,
    reversal: record.reversal === undefined ? false : record.reversal } }
}

function sevdeskInvoiceRecord(
  record: Record<string, unknown>,
  _intent: ToolBrokerIntent,
  context: ToolBrokerNormalizationContext,
  warnings: ToolBrokerWarning[]
): ToolBrokerSemanticPreview | null {
  const preview = buildPreview('sevdesk', 'invoice', {
    id: record.id,
    identifier: record.invoiceNumber,
    date: record.invoiceDate,
    customer: record.contact,
    recipient_address: record.address,
    status: record.status,
    net_total: record.sumNet,
    currency: record.currency,
  }, context, warnings)
  return preview ? {
    ...preview,
    fields: { ...preview.fields, amount_basis: 'net', gross_amount: numberValue(record.sumGross) },
  } : null
}

function interactionRecord(
  provider: string,
  record: Record<string, unknown>,
  intent: ToolBrokerIntent,
  context: ToolBrokerNormalizationContext,
  warnings: ToolBrokerWarning[]
): ToolBrokerSemanticPreview | null {
  const preview = buildPreview(provider, 'interaction', record, context, warnings)
  if (!preview) return null
  const discussion = record.discussion_kind === 'note' || record.discussion_kind === 'comment'
  const fullContent = discussion
    ? boundedPlainText(nested(record, 'content', 'note', 'body', 'text', 'description'), Number.MAX_SAFE_INTEGER)
    : null

  const content = boundedPlainText(
    nested(record, 'content', 'note', 'body', 'text', 'description'),
    INTERACTION_EXCERPT_MAX_CHARS
  )
  if (content.truncated) {
    warnings.push({
      code: 'TEXT_TRUNCATED',
      message: discussion
        ? `Interaction ${preview.ref} has an excerpt of ${INTERACTION_EXCERPT_MAX_CHARS} characters; its complete text is in content_text.`
        : `Interaction ${preview.ref} was truncated to ${INTERACTION_EXCERPT_MAX_CHARS} characters.`,
      record_ref: preview.ref,
    })
  }

  const deal = record.deal
  const contact = record.person
  const organization = record.organization
  const author = record.user
  const dealTitle = nestedName(deal)
  const contactName = nestedName(contact)
  const organizationName = nestedName(organization)
  const authorName = nestedName(author)
  const authorEmail = isRecord(author) ? text(author.email, 320) : null
  const query = intent.query?.trim().toLowerCase() || null
  const matchFields = query
    ? [
        ['content', fullContent?.value ?? content.value],
        ['deal', dealTitle],
        ['person', contactName],
        ['organization', organizationName],
        ['author', authorName],
        ['author_email', authorEmail],
      ]
        .filter((candidate) => candidate[1]?.toLowerCase().includes(query))
        .map((candidate) => candidate[0])
    : []

  const title = dealTitle ?? organizationName ?? contactName ?? preview.title ?? 'Pipedrive note'
  return {
    ...preview,
    ...(record.discussion_kind === 'comment' ? { ref: `pipedrive:interaction:comment:${encodeURIComponent(preview.external_id)}` } : {}),
    title,
    subtitle: [authorName, preview.date, organizationName ?? contactName]
      .filter(Boolean)
      .join(' · '),
    customer_id:
      normalizeId(isRecord(organization) ? (organization.id ?? record.org_id) : record.org_id) ??
      preview.customer_id,
    customer_name: organizationName ?? contactName ?? preview.customer_name,
    fields: {
      ...preview.fields,
      content_excerpt: content.value,
      content_truncated: content.truncated,
      ...(discussion ? {
        content_text: fullContent?.value ?? null,
        discussion_kind: record.discussion_kind,
        note_id: record.note_id,
        comment_id: record.comment_id ?? null,
        author_id: record.user_id,
        created_by_me: pipedriveRoleMatch(record.user_id, context),
        mentioned_to_me: pipedriveUserId(context.connected_provider_user_id) === null ||
          typeof record.content !== 'string' ? null :
          pipedriveMentionedUsers(record.content).some((user) =>
            pipedriveRoleMatch(user.id, context) === true),
        mentioned_users: Array.isArray(record.mentioned_users)
          ? record.mentioned_users : pipedriveMentionedUsers(record.content),
      } : {}),
      match_fields: matchFields,
      author_name: authorName,
      author_email: authorEmail,
      deal_id: normalizeId(isRecord(deal) ? (deal.id ?? record.deal_id) : record.deal_id),
      deal_title: dealTitle,
      lead_id: normalizeId(
        isRecord(record.lead) ? (record.lead.id ?? record.lead_id) : record.lead_id
      ),
      person_id: normalizeId(
        isRecord(contact) ? (contact.id ?? record.person_id) : record.person_id
      ),
      person_name: contactName,
      organization_id: normalizeId(
        isRecord(organization) ? (organization.id ?? record.org_id) : record.org_id
      ),
      organization_name: organizationName,
    },
  }
}

function activityRecord(
  record: Record<string, unknown>,
  context: ToolBrokerNormalizationContext,
  warnings: ToolBrokerWarning[]
): ToolBrokerSemanticPreview | null {
  const preview = buildPreview('pipedrive', 'activity', record, context, warnings)
  if (!preview) return null
  const date = dateValue(record.due_date) ?? preview.date
  const status = record.done === true ? 'done' : record.done === false ? 'open' : null
  return { ...preview, date, status,
    subtitle: [text(record.assigned_user_name), date, status].filter(Boolean).join(' · ') || null,
    fields: { ...preview.fields,
      assigned_user_id: record.owner_id ?? null,
      assigned_to_me: pipedriveRoleMatch(record.owner_id, context),
      created_by_me: pipedriveRoleMatch(record.creator_user_id, context),
      assigned_user_name: text(record.assigned_user_name),
      creator_user_id: record.creator_user_id ?? null,
      done: record.done ?? null, due_date: record.due_date ?? null, due_time: record.due_time ?? null,
      type: record.type ?? null, deal_id: record.deal_id ?? null,
      person_id: record.person_id ?? null, organization_id: record.org_id ?? null,
      note_html: typeof record.note === 'string' ? record.note : null,
      note_text: boundedPlainText(record.note, Number.MAX_SAFE_INTEGER).value,
    },
  }
}

function contactRecord(
  provider: string,
  entity: 'contact' | 'customer',
  record: Record<string, unknown>,
  _intent: ToolBrokerIntent,
  context: ToolBrokerNormalizationContext,
  warnings: ToolBrokerWarning[]
): ToolBrokerSemanticPreview | null {
  const preview = buildPreview(provider, entity, record, context, warnings)
  if (!preview || provider !== 'pipedrive' || entity !== 'contact') return preview
  /*
   * Pipedrive returns the organization a contact belongs to as `org_id: {name, value, ...}` plus,
   * on v1 list responses, a flat `org_name` (Pipedrive API reference, "Get all" contacts
   * response; the URL is in the conformance fixture). Neither is one of the
   * generic customer keys `buildPreview` reads, so the preview used to show the contact without
   * the company it belongs to.
   */
  const organization = record.org_id
  const organizationName =
    (isRecord(organization) ? text(organization.name) : null) ?? text(record.org_name)
  const organizationId = normalizeId(
    isRecord(organization) ? (organization.value ?? organization.id) : organization
  )
  if (!organizationName && !organizationId) return preview
  return {
    ...preview,
    subtitle: [organizationName, preview.date, preview.status].filter(Boolean).join(' · ') || null,
    customer_id: organizationId ?? preview.customer_id,
    customer_name: organizationName ?? preview.customer_name,
    fields: {
      ...preview.fields,
      organization_id: organizationId,
      organization_name: organizationName,
    },
  }
}

function hubspotContactRecord(
  record: Record<string, unknown>,
  intent: ToolBrokerIntent,
  context: ToolBrokerNormalizationContext,
  warnings: ToolBrokerWarning[]
): ToolBrokerSemanticPreview | null {
  const properties = isRecord(record.properties) ? record.properties : {}
  const name = [text(properties.firstname), text(properties.lastname)].filter(Boolean).join(' ')
  return contactRecord('hubspot', 'contact', {
    ...record,
    name: name || text(properties.email),
    created_at: record.createdAt,
    update_time: record.updatedAt,
  }, intent, context, warnings)
}

function dealRecord(
  provider: string,
  record: Record<string, unknown>,
  _intent: ToolBrokerIntent,
  context: ToolBrokerNormalizationContext,
  warnings: ToolBrokerWarning[]
): ToolBrokerSemanticPreview | null {
  const preview = buildPreview(provider, 'deal', record, context, warnings)
  if (!preview) return null
  const person = record.person_id
  const organization = record.org_id
  // Current v2 deals use owner_id. Retain the existing legacy user_id projection only when
  // owner_id is absent; an explicit null owner must stay unknown.
  const owner = Object.prototype.hasOwnProperty.call(record, 'owner_id') ? record.owner_id : record.user_id
  // Both deal capabilities and their provider queries order by update_time, not creation time.
  const date = dateValue(record.update_time)
  const customerName =
    (isRecord(person) ? nestedName(person) : null) ??
    (isRecord(organization) ? nestedName(organization) : null) ??
    preview.customer_name
  return {
    ...preview,
    date,
    subtitle: [customerName, date, preview.status].filter(Boolean).join(' · ') || null,
    customer_id:
      normalizeId(isRecord(person) ? person.value ?? person.id : person) ??
      normalizeId(isRecord(organization) ? organization.value ?? organization.id : organization),
    customer_name: customerName,
    fields: {
      ...preview.fields,
      person_id: normalizeId(isRecord(person) ? person.value ?? person.id : person),
      person_name: isRecord(person) ? nestedName(person) : null,
      organization_id: normalizeId(
        isRecord(organization) ? organization.value ?? organization.id : organization
      ),
      organization_name: isRecord(organization) ? nestedName(organization) : null,
      owner_id: normalizeId(isRecord(owner) ? owner.value ?? owner.id : owner),
      ...(provider === 'pipedrive' ? {
        owner_is_me: pipedriveRoleMatch(owner, context),
        created_by_me: pipedriveRoleMatch(record.creator_user_id, context),
      } : {}),
      creator_user_id: record.creator_user_id ?? null,
      add_time: dateValue(record.add_time),
      update_time: date,
    },
  }
}

/*
 * A detail read addresses one record by path. `modeParameters.get_detail` has always declared that
 * it sends nothing; the builders used to contradict it by appending the list query's paging and
 * sort keys to `/invoices/{id}`. Honouring the manifest is both correct and what keeps the
 * declared-parameter guard from warning about keys the adapter never meant to send.
 */
function isCollectionRead(intent: ToolBrokerIntent): boolean {
  return intent.mode !== 'get_detail'
}

export function queryNotAppliedWarning(
  provider: string,
  mode: string,
  query: string
): ToolBrokerWarning {
  return {
    code: 'QUERY_NOT_APPLIED',
    field: 'query',
    message: `The ${provider} read in mode=${mode} did not apply the filter '${query}': these records are NOT filtered by it. ${mode === 'search'
      ? 'This resource has no applied free-text search. Use a supported typed filter or a capability with a declared text-search contract; this result cannot answer that text restriction.'
      : 'To filter by customer or text, repeat the read with mode=search and query set to just the name or term.'}`,
  }
}

/**
 * The free-text term, but only in `search` mode.
 *
 * The model routinely puts a natural-language restatement of the whole request into `query` on a
 * `latest_n` read ("Letzte 3 MOCO Rechnungen in Datumsreihenfolge" is in the live ledger). While
 * the parameter was being ignored that was harmless. Now that these adapters send a filter the
 * provider actually honours, forwarding it on a non-search read would turn "the latest three
 * invoices" into zero results.
 */
function searchTerm(intent: ToolBrokerIntent): string | null {
  if (intent.mode !== 'search') return null
  const query = intent.query?.trim()
  return query ? query : null
}

const NOT_FILTERED = 'These records are NOT filtered by it.'

/** `filters` keys that carry a name. A name is not an exact id and is never guessed into one. */
const NAME_FILTER_KEYS = new Set([
  'customer',
  'customer_name',
  'company',
  'company_name',
  'organization',
  'organization_name',
  'client',
  'thirdparty',
  'contact',
  'name',
])

function providerLabel(provider: string): string {
  return provider.charAt(0).toUpperCase() + provider.slice(1)
}

function periodBound(
  value: unknown,
  field: 'date_range' | 'time_range',
  config: AdapterConfig,
  intent: ToolBrokerIntent
): string | null {
  if (value === undefined || value === null) return null
  const date = mocoCalendarDate(value)
  if (!date) {
    throw new ToolBrokerError({
      code: 'INVALID_ARGUMENT',
      message: `${providerLabel(config.provider)} ${intent.entity} ${field} boundaries must be valid calendar dates in ISO datetimes.`,
      provider: config.provider,
      entity: intent.entity,
      field,
    })
  }
  return date
}

/** The requested period and the field it came from; `date_range` wins over `time_range`. */
function requestedPeriod(
  config: AdapterConfig,
  intent: ToolBrokerIntent
): { period: ReadPeriod; field: 'date_range' | 'time_range' } | null {
  const candidates = [
    ['date_range', intent.date_range?.from, intent.date_range?.to],
    ['time_range', intent.time_range?.start, intent.time_range?.end],
  ] as const
  for (const [field, from, to] of candidates) {
    const period = {
      from: periodBound(from, field, config, intent),
      to: periodBound(to, field, config, intent),
    }
    if (!period.from && !period.to) continue
    if (period.from && period.to && period.from > period.to) {
      throw new ToolBrokerError({
        code: 'INVALID_ARGUMENT',
        message: `${providerLabel(config.provider)} ${intent.entity} ${field} must not end before it starts.`,
        provider: config.provider,
        entity: intent.entity,
        field,
      })
    }
    return { period, field }
  }
  return null
}

function periodText(period: ReadPeriod): string {
  return period.from && period.to
    ? `${period.from}..${period.to}`
    : period.from
      ? `from ${period.from}`
      : `until ${period.to}`
}

export const RESULT_WINDOW_LIMITED_CODE = 'RESULT_WINDOW_LIMITED' as const
export const RESULT_ORDER_TIE_CODE = 'RESULT_ORDER_TIE' as const

function tieOrder(left: ToolBrokerSemanticPreview, right: ToolBrokerSemanticPreview): number {
  return (
    (left.title ?? '').localeCompare(right.title ?? '', 'en', { numeric: true }) ||
    left.external_id.localeCompare(right.external_id, 'en', { numeric: true })
  )
}

/** The leading records of an ordered window when two or more of them share the leading date. */
function leadingDateTie(
  records: ToolBrokerSemanticPreview[]
): { date: string; records: ToolBrokerSemanticPreview[] } | null {
  const first = records[0]
  if (!first?.date) return null
  const time = Date.parse(first.date)
  if (Number.isNaN(time)) return null
  let length = 1
  while (
    length < records.length &&
    records[length]!.date &&
    Date.parse(records[length]!.date!) === time
  ) {
    length += 1
  }
  return length > 1 ? { date: first.date, records: records.slice(0, length) } : null
}

/**
 * The note every full result window carries, for every semantic connector adapter. It states
 * exactly what the window guarantees and what it does not, because each half was already read
 * wrongly once: a newest-first window was answered as if its last row were the oldest record, and
 * an oldest-first window was reported with "still older records may exist".
 *
 *  - order applied by the source, oldest first: these ARE the oldest; only newer ones lie beyond.
 *  - order applied by the source, newest first: these ARE the newest; only older ones lie beyond.
 *  - order not applied by the source: neither end is known.
 */
export function resultWindowWarning(input: {
  returned: number
  direction: OrderDirection
  orderApplied: boolean
  lastDate?: string | null
}): ToolBrokerWarning {
  const head = `${input.returned} records were returned. Check coverage.has_more and follow the continuation to read any remaining pages.`
  const tail =
    'A total or a superlative over another field (largest, smallest, highest amount) requires all remaining pages; coverage.source_total, when present, names the provider scope counted.'
  if (!input.orderApplied) {
    return {
      code: RESULT_WINDOW_LIMITED_CODE,
      message: `${head} No date order was applied by the provider: these are one provider page in the provider's own order. Nothing is guaranteed about either end: both older and newer records may lie beyond the window, so neither the oldest nor the newest record can be concluded from it. ${tail}`,
    }
  }
  const held = input.direction === 'desc' ? 'newest' : 'oldest'
  const beyond = input.direction === 'desc' ? 'older' : 'newer'
  const wrong = input.direction === 'desc' ? 'newer' : 'older'
  const other = input.direction === 'desc' ? 'oldest' : 'newest'
  const otherWords =
    input.direction === 'desc' ? 'oldest / first / earliest' : 'newest / latest / last'
  const boundary = input.lastDate
    ? ` The one exception is the boundary date: further records dated exactly ${input.lastDate.slice(0, 32)}, like the last row, may lie beyond as well.`
    : ''
  return {
    code: RESULT_WINDOW_LIMITED_CODE,
    message: `${head} The source ordered this read by date, ${held} first. GUARANTEED: these are the ${input.returned} ${held} by date of this read, and the first row carries the ${held} date; no ${wrong} record lies beyond the window. Do not tell the user that ${wrong} records might exist. NOT GUARANTEED: that the list is complete. Only ${beyond} records can lie beyond the window, so the last row is NOT the ${other} record overall.${boundary} For a question about the ${otherWords} record repeat this read with order_by=${other}_first, keep every other input, and ask for a few records (count 5) so that a tie on the date is visible. ${tail}`,
  }
}

/**
 * Two or more leading records share the date the read is ordered by, so "the oldest" (or "the
 * newest") is not one record by date alone. Found 2026-10-05 (conversation 8f53b866): AR-2019-0010
 * and AR-2019-0011 carry the same date and one of them was named as the oldest.
 */
export function resultOrderTieWarning(input: {
  direction: OrderDirection
  date: string
  titles: string[]
  reachesWindowEnd: boolean
}): ToolBrokerWarning {
  const end = input.direction === 'desc' ? 'newest' : 'oldest'
  const shown = input.titles.slice(0, 5).map((title) => title.slice(0, 80))
  const names = `${shown.join(', ')}${input.titles.length > shown.length ? ', ...' : ''}`
  return {
    code: RESULT_ORDER_TIE_CODE,
    message: `Tie on the date: ${input.titles.length} records share the ${end} date ${input.date.slice(0, 32)} (${names}). By date alone none of them is the single ${end} record: name all of them, or say which tie-break you use. Within one date this list is ordered by number or title${input.direction === 'asc' ? ' ascending' : ''}, which is not a provider fact.${
      input.reachesWindowEnd
        ? ' Every record in the window carries this date, so more records with the same date may lie beyond it: repeat with a larger count to see all of them.'
        : ''
    }`,
  }
}

function planRead(
  config: AdapterConfig,
  intent: ToolBrokerIntent,
  path: 'live' | 'synced'
): ReadPlan {
  const plan: ReadPlan = {
    direction: 'desc',
    orderRequested: false,
    period: null,
    filterParameters: {},
    localFilterParameters: {},
    notes: [],
    providerOnly: false,
  }
  // A detail read addresses one record by id; there is nothing to order or narrow.
  if (!isCollectionRead(intent)) return plan
  const aggregate = intent.mode === 'aggregate'
  const resource = `${providerLabel(config.provider)} ${config.resourceKeys[0]}`
  const searchHint = config.modes.includes('search') ? ' with mode=search' : ''
  const typedFilters = config.typedFilters ?? {}
  const filterHint =
    Object.keys(typedFilters).length > 0
      ? `Exact filters this read supports: ${Object.keys(typedFilters).join(', ')}.`
      : 'This read supports no exact filters.'
  const note = (code: 'UNSUPPORTED_FILTER' | 'UNSUPPORTED_SORT', field: string, message: string) =>
    plan.notes.push({ code, field, message })

  // Ordering: `sort` and `order_by`.
  const orderFields: string[] = []
  let requested: OrderDirection | null = null
  if (intent.sort) {
    const sortField = String(intent.sort.semantic_field ?? '')
      .trim()
      .toLowerCase()
    const sortable = ['date', config.semanticSortField, config.providerSort?.field ?? config.semanticSortField].map((field) =>
      field.toLowerCase()
    )
    if (aggregate) {
      note(
        'UNSUPPORTED_SORT',
        'sort',
        'sort was not applied: mode=aggregate returns totals, not an ordered list.'
      )
    } else if (!sortable.includes(sortField)) {
      note(
        'UNSUPPORTED_SORT',
        'sort',
        `sort by '${sortField.slice(0, 80)}' was not applied: ${resource} can only be ordered by date (sort.semantic_field='date'). The records are ordered by date instead.`
      )
    } else {
      requested = intent.sort.direction === 'asc' ? 'asc' : 'desc'
      orderFields.push('sort')
    }
  }
  if (intent.order_by) {
    const orderBy = String(intent.order_by)
    if (aggregate) {
      note(
        'UNSUPPORTED_SORT',
        'order_by',
        'order_by was not applied: mode=aggregate returns totals, not an ordered list.'
      )
    } else if (orderBy !== 'newest_first' && orderBy !== 'oldest_first') {
      note(
        'UNSUPPORTED_SORT',
        'order_by',
        `order_by=${orderBy.slice(0, 40)} was not applied: ${resource} can only be ordered newest_first or oldest_first. The records are ordered by date instead.`
      )
    } else {
      const direction: OrderDirection = orderBy === 'oldest_first' ? 'asc' : 'desc'
      if (requested && requested !== direction) {
        note(
          'UNSUPPORTED_SORT',
          'order_by',
          `order_by=${orderBy} was not applied: it contradicts sort.direction=${requested}, which was used.`
        )
      } else {
        requested = direction
        orderFields.push('order_by')
      }
    }
  }
  if (requested) {
    if (path === 'synced' || config.providerOrderExpression || config.provider === 'sevdesk') {
      plan.direction = requested
      plan.orderRequested = true
    } else {
      for (const field of orderFields) {
        note(
          'UNSUPPORTED_SORT',
          field,
          `${field} was not applied: ${resource} has no documented ordering parameter on this read. The records are one provider page in the provider's own order${
            requested === 'asc' ? ', NOT the oldest records' : ''
          }.`
        )
      }
    }
  }

  // Period: `date_range` and `time_range`.
  if (aggregate) {
    // The aggregate builder owns its period: it requires date_range and proves it page by page.
    if (intent.time_range) {
      note(
        'UNSUPPORTED_FILTER',
        'time_range',
        'time_range was not applied: mode=aggregate takes its period from date_range only.'
      )
    }
  } else {
    const wanted = requestedPeriod(config, intent)
    if (wanted?.field === 'date_range' && intent.time_range) {
      note(
        'UNSUPPORTED_FILTER',
        'time_range',
        'time_range was not applied: date_range is set as well and takes precedence. Send only one of them.'
      )
    }
    if (wanted && path === 'live' && config.providerFiltersPeriod) {
      plan.period = wanted.period
      plan.providerOnly = true
    } else if (wanted) {
      note(
        'UNSUPPORTED_FILTER',
        wanted.field,
        config.providerFiltersPeriod
          ? `${wanted.field} ${periodText(wanted.period)} was not applied to the synced copy of ${resource}: these records are NOT limited to that period.`
          : `${wanted.field} ${periodText(wanted.period)} was not applied: ${resource} has no documented period parameter on this read. These records are NOT limited to that period; compare each record's date yourself.`
      )
    }
  }

  // Exact filters: `filters`.
  if (isRecord(intent.filters)) {
    for (const [rawKey, raw] of Object.entries(intent.filters)) {
      if (raw === undefined || raw === null || raw === '') continue
      const key = rawKey.trim().toLowerCase()
      const shownKey = rawKey.slice(0, 60)
      if (aggregate) {
        note(
          'UNSUPPORTED_FILTER',
          'filters',
          `filters.${shownKey} was not applied: mode=aggregate totals cover every record of the period.`
        )
        continue
      }
      const spec = typedFilters[key]
      if (!spec) {
        const localSpec = config.localFilters?.[key]
        if (localSpec) {
          const value = localSpec.coerce(raw)
          if (value === null) {
            throw new ToolBrokerError({
              code: 'INVALID_ARGUMENT',
              message: `filters.${shownKey} must be ${localSpec.expects}.`,
              provider: config.provider,
              entity: intent.entity,
              field: 'filters',
              safe_details: { key: shownKey },
            })
          }
          plan.localFilterParameters[key] = value
          plan.providerOnly = true
          continue
        }
        note(
          'UNSUPPORTED_FILTER',
          'filters',
          NAME_FILTER_KEYS.has(key)
            ? `filters.${shownKey} was not applied: it is a name, not an exact id. ${NOT_FILTERED} To filter by a name, pass it as query${searchHint}. ${filterHint}`
            : `filters.${shownKey} was not applied: ${resource} has no documented parameter for it. ${NOT_FILTERED} ${filterHint}`
        )
        continue
      }
      const value = spec.coerce(raw)
      if (value === null) {
        throw new ToolBrokerError({
          code: 'INVALID_ARGUMENT',
          message: `filters.${shownKey} must be ${spec.expects}.`,
          provider: config.provider,
          entity: intent.entity,
          field: 'filters',
          safe_details: { key: shownKey, provider_parameter: spec.parameter },
        })
      }
      plan.providerOnly = true
      if (path === 'synced') {
        note(
          'UNSUPPORTED_FILTER',
          'filters',
          `filters.${shownKey} was not applied to the synced copy of ${resource}. ${NOT_FILTERED}`
        )
        continue
      }
      const existing = plan.filterParameters[spec.parameter]
      if (existing !== undefined && existing !== value) {
        throw new ToolBrokerError({
          code: 'INVALID_ARGUMENT',
          message: `filters.${shownKey} contradicts another filter for the same ${resource} parameter (${spec.parameter}).`,
          provider: config.provider,
          entity: intent.entity,
          field: 'filters',
        })
      }
      plan.filterParameters[spec.parameter] = value
    }
  }

  // Entities are names; no provider parameter takes a name as an exact filter.
  if (Array.isArray(intent.entities) && intent.entities.length > 0) {
    const names = intent.entities
      .map((entity) => text(entity?.value, 80))
      .filter((value): value is string => Boolean(value))
      .slice(0, 5)
      .join(', ')
    note(
      'UNSUPPORTED_FILTER',
      'entities',
      aggregate
        ? `entities (${names}) were not applied: mode=aggregate totals cover every record of the period.`
        : `entities (${names}) were not applied: ${resource} takes a name only as query${searchHint}, and exact ids only in filters. These records are NOT limited to those entities. ${filterHint}`
    )
  }
  return plan
}

function exactId(raw: unknown): string | null {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw > 0 ? String(raw) : null
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  return /^[1-9]\d{0,17}$/.test(value) ? value : null
}

function exactIdList(raw: unknown): string | null {
  const parts = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [raw]
  if (parts.length === 0 || parts.length > 50) return null
  const ids = parts.map(exactId)
  return ids.every((id): id is string => id !== null) ? [...new Set(ids)].join(',') : null
}

function oneOf(allowed: readonly string[], multiple: boolean): (raw: unknown) => string | null {
  return (raw) => {
    const parts = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : []
    const values = parts.map((part) => (typeof part === 'string' ? part.trim().toLowerCase() : ''))
    if (values.length === 0 || (!multiple && values.length !== 1)) return null
    return values.every((value) => allowed.includes(value)) ? [...new Set(values)].join(',') : null
  }
}

function uuidValue(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim().toLowerCase()
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value) ? value : null
}

function referenceValue(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null
  const value = String(raw).trim()
  return /^[\p{L}\p{N}][\p{L}\p{N} ._/-]{0,63}$/u.test(value) ? value : null
}

/*
 * Moco GET /invoices documents: status, date_from, date_to, identifier, term, company_id,
 * project_id (https://everii-group.github.io/mocoapp-api-docs/sections/invoices.html), and
 * ordering as `sort_by=<field> asc|desc` for every list
 * (https://everii-group.github.io/mocoapp-api-docs/ , "Sorting").
 */
const MOCO_INVOICE_STATUSES = [
  'draft',
  'created',
  'sent',
  'partially_paid',
  'paid',
  'overdue',
  'ignored',
] as const
const MOCO_COMPANY_FILTER: TypedFilterSpec = {
  parameter: 'company_id',
  expects: 'a Moco company id (a positive integer); pass a customer NAME as query instead',
  coerce: exactId,
}
const MOCO_INVOICE_FILTERS: Record<string, TypedFilterSpec> = {
  company_id: MOCO_COMPANY_FILTER,
  customer_id: MOCO_COMPANY_FILTER,
  project_id: {
    parameter: 'project_id',
    expects: 'a Moco project id (a positive integer)',
    coerce: exactId,
  },
  status: {
    parameter: 'status',
    expects: `open or unpaid (excluding drafts), or one or more of ${MOCO_INVOICE_STATUSES.join(', ')}`,
    coerce: raw => typeof raw === 'string' && ['open', 'unpaid'].includes(raw.trim().toLowerCase())
      ? MOCO_OPEN_INVOICE_STATUSES.join(',')
      : oneOf(MOCO_INVOICE_STATUSES, true)(raw),
  },
  identifier: {
    parameter: 'identifier',
    expects: 'an invoice number such as R1903-003',
    coerce: referenceValue,
  },
}

/*
 * Dolibarr GET /invoices (htdocs/compta/facture/class/api_invoices.class.php, index()):
 * sortfield, sortorder, limit, page, thirdparty_ids ("Thirdparty ids to filter", t.fk_soc IN),
 * status ("draft | unpaid | paid | cancelled"), sqlfilters. GET /thirdparties
 * (htdocs/societe/class/api_thirdparties.class.php, index()): sortfield, sortorder, limit, page,
 * mode (1 customers, 2 prospects, 3 neither, 4 suppliers), category, sqlfilters.
 */
const DOLIBARR_THIRDPARTY_IDS_FILTER: TypedFilterSpec = {
  parameter: 'thirdparty_ids',
  expects:
    'one or more Dolibarr thirdparty ids (positive integers); pass a customer NAME as query instead',
  coerce: exactIdList,
}
const DOLIBARR_INVOICE_FILTERS: Record<string, TypedFilterSpec> = {
  thirdparty_ids: DOLIBARR_THIRDPARTY_IDS_FILTER,
  thirdparty_id: DOLIBARR_THIRDPARTY_IDS_FILTER,
  socid: DOLIBARR_THIRDPARTY_IDS_FILTER,
  customer_id: DOLIBARR_THIRDPARTY_IDS_FILTER,
  status: {
    parameter: 'status',
    expects: 'one of draft, unpaid, paid, cancelled',
    coerce: oneOf(['draft', 'unpaid', 'paid', 'cancelled'], false),
  },
}
const DOLIBARR_THIRDPARTY_MODES: Record<string, number> = {
  customer: 1,
  prospect: 2,
  other: 3,
  supplier: 4,
}
const DOLIBARR_THIRDPARTY_MODE_FILTER: TypedFilterSpec = {
  parameter: 'mode',
  expects: 'one of customer, prospect, supplier, other',
  coerce: (raw) =>
    typeof raw === 'string' ? (DOLIBARR_THIRDPARTY_MODES[raw.trim().toLowerCase()] ?? null) : null,
}
const DOLIBARR_CATEGORY_FILTER: TypedFilterSpec = {
  parameter: 'category',
  expects: 'a Dolibarr category id (a positive integer)',
  coerce: exactId,
}
const DOLIBARR_CUSTOMER_FILTERS: Record<string, TypedFilterSpec> = {
  type: DOLIBARR_THIRDPARTY_MODE_FILTER,
  mode: DOLIBARR_THIRDPARTY_MODE_FILTER,
  category: DOLIBARR_CATEGORY_FILTER,
  category_id: DOLIBARR_CATEGORY_FILTER,
}

/*
 * Pipedrive GET /v1/notes (https://developers.pipedrive.com/docs/api/v1/Notes#getNotes):
 * user_id, lead_id (uuid), deal_id, person_id, org_id, start, limit,
 * sort ("field_name_1 ASC, field_name_2 DESC"; supported fields include add_time),
 * start_date / end_date ("The date in format of YYYY-MM-DD from/until which notes to fetch").
 */
const pipedriveIdFilter = (parameter: string, what: string): TypedFilterSpec => ({
  parameter,
  expects: `a Pipedrive ${what} id (a positive integer)`,
  coerce: exactId,
})
const PIPEDRIVE_ORGANIZATION_FILTER = pipedriveIdFilter('org_id', 'organization')
const PIPEDRIVE_CONTACT_FILTER = pipedriveIdFilter('person_id', 'contact')
const PIPEDRIVE_USER_FILTER = pipedriveIdFilter('user_id', 'user')
const PIPEDRIVE_NOTE_FILTERS: Record<string, TypedFilterSpec> = {
  org_id: PIPEDRIVE_ORGANIZATION_FILTER,
  organization_id: PIPEDRIVE_ORGANIZATION_FILTER,
  customer_id: PIPEDRIVE_ORGANIZATION_FILTER,
  contact_id: PIPEDRIVE_CONTACT_FILTER,
  person_id: PIPEDRIVE_CONTACT_FILTER,
  deal_id: pipedriveIdFilter('deal_id', 'deal'),
  lead_id: { parameter: 'lead_id', expects: 'a Pipedrive lead id (a UUID)', coerce: uuidValue },
  user_id: PIPEDRIVE_USER_FILTER,
  author_id: PIPEDRIVE_USER_FILTER,
}
const PIPEDRIVE_ACTIVITY_ASSIGNEE: TypedFilterSpec = {
  parameter: 'owner_id', expects: 'me or a positive Pipedrive user id',
  coerce: (raw) => raw === 'me' ? 'me' : exactId(raw),
}
const PIPEDRIVE_ACTIVITY_FILTERS: Record<string, TypedFilterSpec> = {
  assigned_to: PIPEDRIVE_ACTIVITY_ASSIGNEE,
  owner_id: PIPEDRIVE_ACTIVITY_ASSIGNEE,
  done: { parameter: 'done', expects: 'true or false',
    coerce: (raw) => raw === true || raw === 'true' ? 'true'
      : raw === false || raw === 'false' ? 'false' : null },
  status: { parameter: 'done', expects: 'open or done',
    coerce: (raw) => raw === 'open' ? 'false' : raw === 'done' ? 'true' : null },
}
const PIPEDRIVE_DEAL_FILTERS: Record<string, TypedFilterSpec> = {
  owner_id: PIPEDRIVE_ACTIVITY_ASSIGNEE,
  status: {
    parameter: 'status',
    expects: 'open, won, or lost',
    coerce: oneOf(['open', 'won', 'lost'], false),
  },
}
const PIPEDRIVE_DEAL_LOCAL_FILTERS: Record<string, TypedFilterSpec> = {
  amount_gt: {
    parameter: 'amount_gt',
    expects: 'a finite non-negative number',
    coerce: (raw) => {
      const value =
        typeof raw === 'number'
          ? raw
          : typeof raw === 'string' && raw.trim()
            ? Number(raw.trim())
            : Number.NaN
      return Number.isFinite(value) && value >= 0 ? value : null
    },
  },
  currency: {
    parameter: 'currency',
    expects: 'a three-letter currency code such as EUR',
    coerce: (raw) => {
      const value = typeof raw === 'string' ? raw.trim().toUpperCase() : ''
      return /^[A-Z]{3}$/.test(value) ? value : null
    },
  },
}

const dolibarrListQuery = (
  intent: ToolBrokerIntent,
  plan: ReadPlan,
  searchFields: readonly string[],
  dateField: string
): Record<string, string | number | boolean> => {
  if (!isCollectionRead(intent)) return {}
  const sqlfilters = joinDolibarrSqlFilters(
    buildDolibarrSqlFilters(searchFields, searchTerm(intent)),
    plan.period ? buildDolibarrDateSqlFilter(dateField, plan.period) : null
  )
  return {
    limit: intent.count ?? DEFAULT_COUNT,
    sortfield: dateField,
    sortorder: plan.direction === 'asc' ? 'ASC' : 'DESC',
    ...plan.filterParameters,
    ...(sqlfilters ? { sqlfilters } : {}),
  }
}

const invoiceQuery = (
  intent: ToolBrokerIntent,
  _externalId: string | undefined,
  plan: ReadPlan
): Record<string, string | number | boolean> =>
  dolibarrListQuery(intent, plan, DOLIBARR_INVOICE_SEARCH_FIELDS, 't.datef')

const SEVDESK_CONTACT_FILTER: TypedFilterSpec = {
  parameter: 'contact[id]',
  expects: 'a sevDesk Contact id (a positive integer)',
  coerce: exactId,
}
const SEVDESK_INVOICE_FILTERS: Record<string, TypedFilterSpec> = {
  contact_id: SEVDESK_CONTACT_FILTER,
  customer_id: SEVDESK_CONTACT_FILTER,
  invoice_number: { parameter: 'invoiceNumber', expects: 'an exact invoice number',
    coerce: (raw) => typeof raw === 'string' && raw.trim() ? raw.trim() : null },
  status: { parameter: 'status', expects: '100 (draft), 200 (open), 750 (partly paid), or 1000 (paid)',
    coerce: (raw) => {
      const value = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : NaN
      return [100, 200, 750, 1000].includes(value) ? value : null
    } },
}

const sevdeskInvoiceQuery = (
  intent: ToolBrokerIntent,
  _externalId: string | undefined,
  plan: ReadPlan
): Record<string, string | number | boolean> => {
  if (!isCollectionRead(intent)) return {}
  const range = intent.date_range
    ? { from: intent.date_range.from, to: intent.date_range.to }
    : { from: intent.time_range?.start, to: intent.time_range?.end }
  // https://api.sevdesk.de/openapi.yaml documents these in info.description and the Invoice tag,
  // not just operation.parameters. Discovery projects those reviewed declarations for the guard.
  // No documented invoice-date order is assumed: the Broker scans pages and sorts the records.
  return {
    limit: MAX_COUNT,
    offset: 0,
    countAll: true,
    embed: 'contact',
    showAll: true,
    ...plan.filterParameters,
    ...('contact[id]' in plan.filterParameters ? { 'contact[objectName]': 'Contact' } : {}),
    ...(plan.period?.from && range.from ? { startDate: Math.floor(Date.parse(range.from) / 1000) } : {}),
    ...(plan.period?.to && range.to ? { endDate: Math.floor(Date.parse(range.to) / 1000) } : {}),
    ...(intent.query?.trim() ? { fulltextSearch: intent.query.trim() } : {}),
  }
}

const dolibarrCustomerQuery = (
  intent: ToolBrokerIntent,
  _externalId: string | undefined,
  plan: ReadPlan
): Record<string, string | number | boolean> =>
  dolibarrListQuery(intent, plan, DOLIBARR_THIRDPARTY_SEARCH_FIELDS, 't.datec')

const mocoInvoiceQuery = (
  intent: ToolBrokerIntent,
  _externalId: string | undefined,
  plan: ReadPlan
): Record<string, string | number | boolean> => {
  if (!isCollectionRead(intent)) return {}
  const term = searchTerm(intent)
  const period = mocoInvoicePeriod(intent)
  if (intent.mode === 'aggregate' && !period) {
    throw new ToolBrokerError({
      code: 'INVALID_ARGUMENT',
      message: 'A Moco invoice aggregate requires explicit date_range.from and date_range.to.',
      provider: 'moco',
      entity: 'invoice',
      field: 'date_range',
    })
  }
  if (intent.date_range && !period) {
    throw new ToolBrokerError({
      code: 'INVALID_ARGUMENT',
      message: 'Moco invoice date_range boundaries must be valid calendar dates in ISO datetimes.',
      provider: 'moco',
      entity: 'invoice',
      field: 'date_range',
    })
  }
  assertMocoInvoiceGroupBy(intent, period)
  // `date_range` needs both bounds here (checked above); `time_range` always carries both.
  const dates = period ?? {
    date_from: plan.period?.from ?? null,
    date_to: plan.period?.to ?? null,
  }
  return {
    page: 1,
    per_page: intent.mode === 'aggregate' ? MAX_COUNT : (intent.count ?? DEFAULT_COUNT),
    // The aggregate proves its coverage against exactly `date desc`; the plan never reorders it.
    sort_by: `date ${plan.direction}`,
    ...(dates.date_from ? { date_from: dates.date_from } : {}),
    ...(dates.date_to ? { date_to: dates.date_to } : {}),
    ...plan.filterParameters,
    // `term` is the name Moco declares on GET /invoices; `search` was never one of its parameters.
    ...(term ? { term } : {}),
  }
}

interface MocoInvoicePeriod {
  date_from: string
  date_to: string
}

/** Invoice modes on which the broker resolves a customer name to the provider's customer id. */
const INVOICE_CUSTOMER_FILTER_MODES = new Set(['latest_n', 'search'])

/** `filters` keys that name the customer of an invoice. */
const CUSTOMER_NAME_FILTER_KEYS = new Set([
  'customer',
  'customer_name',
  'company',
  'company_name',
  'client',
  'thirdparty',
  'organization',
  'organization_name',
])

export interface InvoiceCustomerFilterSource {
  /** The customer name to resolve. */
  query: string
  /** The input that carried it; its "not applied" note is withdrawn once the filter is applied. */
  field: 'query' | 'filters' | 'entities'
  /** The `filters` key, when `field` is `filters`. */
  key?: string
}

/**
 * The customer name an invoice list read asks for, and where it was given: `query` first, then a
 * name-valued `filters` key (`customer: 'Muehlhof'`), then a single company entity. Null when an
 * exact customer id is already in `filters` — the id is in the request and a name must not
 * override it.
 */
function invoiceCustomerFilterSource(
  intent: ToolBrokerIntent,
  exactIdKeys: readonly string[]
): InvoiceCustomerFilterSource | null {
  if (!INVOICE_CUSTOMER_FILTER_MODES.has(intent.mode)) return null
  const filters = Object.entries(isRecord(intent.filters) ? intent.filters : {}).filter(
    ([, value]) => value !== undefined && value !== null && value !== ''
  )
  if (filters.some(([key]) => exactIdKeys.includes(key.trim().toLowerCase()))) return null
  const query = intent.query?.trim()
  if (query) return { query: query.slice(0, 200), field: 'query' }
  for (const [key, value] of filters) {
    if (!CUSTOMER_NAME_FILTER_KEYS.has(key.trim().toLowerCase())) continue
    if (typeof value === 'string' && value.trim()) {
      return { query: value.trim().slice(0, 200), field: 'filters', key }
    }
  }
  const entities = Array.isArray(intent.entities) ? intent.entities : []
  const only = entities.length === 1 ? entities[0] : null
  if (only?.kind === 'company' && typeof only.value === 'string' && only.value.trim()) {
    return { query: only.value.trim().slice(0, 200), field: 'entities' }
  }
  return null
}

/**
 * The customer/text filter the broker must apply to a Moco invoice list read, or null.
 *
 * `latest_n` used to drop `query` silently ("die letzten 3 Muehlhof Rechnungen" returned the three
 * newest invoices of the whole account). Both list modes now resolve it: first to a Moco company
 * (exact `company_id` filter), else to Moco's `term` full-text search.
 */
export function mocoInvoiceCustomerFilterSource(
  adapterId: string,
  intent: ToolBrokerIntent
): InvoiceCustomerFilterSource | null {
  if (adapterId !== 'moco.invoice.semantic') return null
  return invoiceCustomerFilterSource(intent, ['company_id', 'customer_id'])
}

export function mocoInvoiceCustomerFilterQuery(
  adapterId: string,
  intent: ToolBrokerIntent
): string | null {
  return mocoInvoiceCustomerFilterSource(adapterId, intent)?.query ?? null
}

/**
 * The customer name the broker resolves to a Dolibarr thirdparty before an invoice list read.
 *
 * The invoice list carries `socid`, never the customer's name, and its only free-text column is
 * the invoice number (`t.ref`), so a customer name could not filter invoices at all: `latest_n`
 * ignored it and `search` looked for it in invoice numbers.
 */
export function dolibarrInvoiceCustomerFilterSource(
  adapterId: string,
  intent: ToolBrokerIntent
): InvoiceCustomerFilterSource | null {
  if (adapterId !== 'dolibarr.invoice.semantic') return null
  return invoiceCustomerFilterSource(intent, [
    'thirdparty_ids',
    'thirdparty_id',
    'socid',
    'customer_id',
  ])
}

/** True for the adapter's own "not applied" note about the input the customer name came from. */
export function isInvoiceCustomerFilterNote(
  warning: ToolBrokerWarning,
  source: InvoiceCustomerFilterSource
): boolean {
  if (source.field === 'query') return warning.code === 'QUERY_NOT_APPLIED'
  if (warning.code !== 'UNSUPPORTED_FILTER' || warning.field !== source.field) return false
  return (
    source.field === 'entities' ||
    warning.message.startsWith(`filters.${(source.key ?? '').slice(0, 60)} `)
  )
}

export const DOLIBARR_CUSTOMER_LOOKUP_LIMIT = 25

/**
 * The `GET /thirdparties` query that looks a customer name up: the same `sqlfilters` predicate
 * over `t.nom` / `t.name_alias` the customer search already sends. Null when the name carries
 * nothing searchable once escaped.
 */
export function dolibarrCustomerLookupQuery(name: string): Record<string, string | number> | null {
  const sqlfilters = buildDolibarrSqlFilters(DOLIBARR_THIRDPARTY_SEARCH_FIELDS, name)
  return sqlfilters ? { sqlfilters, limit: DOLIBARR_CUSTOMER_LOOKUP_LIMIT } : null
}

/**
 * The invoice read once the customer is known: no free text (it named the customer, not an
 * invoice number) and the thirdparty id as the documented exact filter `thirdparty_ids`.
 */
export function dolibarrInvoiceIntentForCustomer(
  intent: ToolBrokerIntent,
  thirdpartyId: string
): ToolBrokerIntent {
  return {
    ...intent,
    query: undefined,
    filters: { ...(isRecord(intent.filters) ? intent.filters : {}), thirdparty_ids: thirdpartyId },
  }
}

export interface MocoCustomerCompany {
  id: string
  name: string
}

export interface MocoCustomerSelection {
  matched: MocoCustomerCompany | null
  /** Other companies that matched as well as `matched` did; reported, never silently discarded. */
  alternatives: MocoCustomerCompany[]
}

interface CustomerCompanyShape {
  nameKeys: readonly string[]
  /** Further names the lookup searched; they rank a record but are never shown as its name. */
  aliasKeys: readonly string[]
  isCustomer: (record: Record<string, unknown>) => boolean
}

/**
 * Pick the company a customer query names from a provider lookup response.
 *
 * Rank: exact name, then name starting with the query, then name containing it (all
 * case-insensitive). Customers outrank suppliers/organizations, which cannot be invoiced.
 * Equally ranked companies are returned as `alternatives` so the result can say the choice
 * was ambiguous.
 */
function selectCustomerCompany(
  records: unknown[],
  query: string,
  shape: CustomerCompanyShape
): MocoCustomerSelection {
  const needle = query.trim().toLocaleLowerCase('de')
  const ranked: Array<{ company: MocoCustomerCompany; rank: number }> = []
  const seen = new Set<string>()
  for (const record of records) {
    if (!isRecord(record)) continue
    const id = normalizeId(record.id)
    const name = text(nested(record, ...shape.nameKeys))
    if (!id || !name || seen.has(id)) continue
    const nameRank = [name, ...shape.aliasKeys.map((key) => text(record[key]))]
      .filter((candidate): candidate is string => Boolean(candidate))
      .map((candidate) => {
        const haystack = candidate.toLocaleLowerCase('de')
        return haystack === needle
          ? 0
          : haystack.startsWith(needle)
            ? 1
            : haystack.includes(needle)
              ? 2
              : -1
      })
      .filter((rank) => rank >= 0)
      .sort((left, right) => left - right)[0]
    if (nameRank === undefined) continue
    seen.add(id)
    ranked.push({ company: { id, name }, rank: nameRank * 2 + (shape.isCustomer(record) ? 0 : 1) })
  }
  if (ranked.length === 0) return { matched: null, alternatives: [] }
  ranked.sort((left, right) => left.rank - right.rank)
  const best = ranked[0]!
  return {
    matched: best.company,
    alternatives: ranked
      .slice(1)
      .filter((candidate) => candidate.rank === best.rank)
      .map((candidate) => candidate.company)
      .slice(0, 5),
  }
}

/** Pick the Moco company a customer query names, from a `GET /companies?term=` response. */
export function selectMocoCustomerCompany(
  records: unknown[],
  query: string
): MocoCustomerSelection {
  return selectCustomerCompany(records, query, {
    nameKeys: ['name'],
    aliasKeys: [],
    isCustomer: (record) =>
      typeof record.type === 'string' && record.type.toLowerCase() === 'customer',
  })
}

/**
 * Pick the Dolibarr thirdparty a customer query names, from a `GET /thirdparties` response:
 * `name`, `name_alias`, and `client` (1 = customer, 3 = customer and prospect).
 */
export function selectDolibarrCustomerThirdparty(
  records: unknown[],
  query: string
): MocoCustomerSelection {
  return selectCustomerCompany(records, query, {
    nameKeys: ['name', 'nom'],
    aliasKeys: ['name_alias'],
    isCustomer: (record) => ['1', '3'].includes(String(record.client ?? '')),
  })
}

function mocoCalendarDate(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const date = value.slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  const parsed = new Date(`${date}T00:00:00.000Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date
    ? date
    : null
}

function mocoInvoicePeriod(intent: ToolBrokerIntent): MocoInvoicePeriod | null {
  const dateFrom = mocoCalendarDate(intent.date_range?.from)
  const dateTo = mocoCalendarDate(intent.date_range?.to)
  if (!dateFrom || !dateTo || dateFrom > dateTo) return null
  return { date_from: dateFrom, date_to: dateTo }
}

const MOCO_INVOICE_AGGREGATE_MAX_MONTHS = 60

function assertMocoInvoiceGroupBy(
  intent: ToolBrokerIntent,
  period: MocoInvoicePeriod | null
): void {
  const groupBy = intent.group_by
  if (groupBy === undefined || groupBy === null) return
  if (groupBy !== 'month' || intent.mode !== 'aggregate') {
    throw new ToolBrokerError({
      code: 'INVALID_ARGUMENT',
      message:
        'Moco invoice group_by supports only "month", and only with mode=aggregate over an explicit date_range.',
      provider: 'moco',
      entity: 'invoice',
      field: 'group_by',
    })
  }
  if (period && mocoCalendarMonths(period).length > MOCO_INVOICE_AGGREGATE_MAX_MONTHS) {
    throw new ToolBrokerError({
      code: 'INVALID_ARGUMENT',
      message: `A monthly Moco invoice aggregate covers at most ${MOCO_INVOICE_AGGREGATE_MAX_MONTHS} calendar months; split the period into consecutive ranges.`,
      provider: 'moco',
      entity: 'invoice',
      field: 'date_range',
    })
  }
}

/** Every calendar month `YYYY-MM` the inclusive period touches, in ascending order. */
function mocoCalendarMonths(period: MocoInvoicePeriod): string[] {
  const months: string[] = []
  let year = Number(period.date_from.slice(0, 4))
  let month = Number(period.date_from.slice(5, 7))
  const last = period.date_to.slice(0, 7)
  for (;;) {
    const key = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`
    months.push(key)
    if (key >= last || months.length > MOCO_INVOICE_AGGREGATE_MAX_MONTHS) break
    month += 1
    if (month > 12) {
      month = 1
      year += 1
    }
  }
  return months
}

interface ExactDecimal {
  units: bigint
  scale: number
}

function parseExactDecimal(value: unknown): ExactDecimal | null {
  const normalized =
    typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : typeof value === 'string'
        ? value.trim()
        : ''
  const match = /^(-?)(\d+)(?:\.(\d{1,6}))?$/.exec(normalized)
  if (!match) return null
  const fraction = match[3] ?? ''
  const digits = `${match[2]}${fraction}`
  const magnitude = BigInt(digits)
  return { units: match[1] === '-' ? -magnitude : magnitude, scale: fraction.length }
}

function decimalAtScale(value: ExactDecimal, scale: number): bigint {
  return value.units * 10n ** BigInt(scale - value.scale)
}

function addExactDecimal(left: ExactDecimal, right: ExactDecimal): ExactDecimal {
  const scale = Math.max(left.scale, right.scale)
  return {
    units: decimalAtScale(left, scale) + decimalAtScale(right, scale),
    scale,
  }
}

function formatExactDecimal(value: ExactDecimal): string {
  const scale = Math.max(2, value.scale)
  const scaled = decimalAtScale(value, scale)
  const absolute = scaled < 0n ? -scaled : scaled
  const digits = absolute.toString().padStart(scale + 1, '0')
  const sign = scaled < 0n ? '-' : ''
  return `${sign}${digits.slice(0, -scale)}.${digits.slice(-scale)}`
}

const MOCO_OPEN_INVOICE_STATUSES = ['created', 'sent', 'partially_paid', 'overdue'] as const

/** Fixed tool-owned business view, over ALL statuses in the authorized non-status scope. */
function buildMocoOpenInvoiceView(records: ToolBrokerSemanticPreview[], warnings: ToolBrokerWarning[], completeCoverage = true): MocoOpenInvoiceView {
  const open = records.filter(record => (MOCO_OPEN_INVOICE_STATUSES as readonly string[]).includes(record.status ?? ''))
  const result: MocoOpenInvoiceView = { amount_basis: 'net', status: 'not_ready', included_statuses: MOCO_OPEN_INVOICE_STATUSES,
    excluded_statuses: ['draft', 'paid', 'ignored'], records: completeCoverage ? open : [], invoice_count: null,
    reason: completeCoverage ? 'invoice_data_incomplete' : 'coverage_incomplete' }
  if (!completeCoverage) return result
  if (warnings.some(warning => ['MISSING_EXTERNAL_ID', 'INVALID_RECORD', 'DUPLICATE_RECORD', 'UNSUPPORTED_FILTER', 'QUERY_NOT_APPLIED'].includes(warning.code)) ||
      records.some(record => !(MOCO_INVOICE_STATUSES as readonly string[]).includes(record.status ?? ''))) return result
  type Total = { currency: string; invoice_count: number; credit_count: number; amount: ExactDecimal }
  const currencies = new Map<string, Total>(), statuses = new Map<string, Total & { status: string }>()
  for (const record of open) {
    const amount = parseExactDecimal(record.fields.amount_exact)
    const currency = record.currency?.trim().toUpperCase()
    if (!amount || !currency || !/^[A-Z]{3}$/.test(currency) || typeof record.fields.reversal !== 'boolean') return result
    const credit = record.fields.reversal
    const signed = credit && amount.units > 0n ? { ...amount, units: -amount.units } : amount
    const total = currencies.get(currency) ?? { currency, invoice_count: 0, credit_count: 0, amount: { units: 0n, scale: 2 } }
    total.invoice_count++; total.credit_count += Number(credit); total.amount = addExactDecimal(total.amount, signed)
    currencies.set(currency, total)
    const key = `${record.status}:${currency}`
    const group = statuses.get(key) ?? { currency, status: record.status!, invoice_count: 0, credit_count: 0, amount: { units: 0n, scale: 2 } }
    group.invoice_count++; group.credit_count += Number(credit); group.amount = addExactDecimal(group.amount, signed)
    statuses.set(key, group)
  }
  const publicTotal = ({ amount, ...value }: Total) => ({ ...value, total: formatExactDecimal(amount) })
  return { ...result, status: 'complete', reason: undefined, invoice_count: open.length,
    totals_by_currency: [...currencies.values()].map(publicTotal),
    totals_by_status_currency: [...statuses.values()].map(value => ({ status: value.status, ...publicTotal(value) })) }
}

interface MocoMoneyTotals {
  invoice_count: number
  credit_count: number
  invoice_total: ExactDecimal
  credit_total: ExactDecimal
  net_total: ExactDecimal
}

function emptyMocoMoneyTotals(): MocoMoneyTotals {
  return {
    invoice_count: 0,
    credit_count: 0,
    invoice_total: { units: 0n, scale: 2 },
    credit_total: { units: 0n, scale: 2 },
    net_total: { units: 0n, scale: 2 },
  }
}

function publicMocoMoneyTotals(currency: string, totals: MocoMoneyTotals): MocoInvoiceMoneyTotal {
  return {
    currency,
    invoice_count: totals.invoice_count,
    credit_count: totals.credit_count,
    invoice_total: formatExactDecimal(totals.invoice_total),
    credit_total: formatExactDecimal(totals.credit_total),
    net_total: formatExactDecimal(totals.net_total),
  }
}

/**
 * Moco's list endpoint can return a plain array without pagination headers. The Broker calls this
 * only after proving the exact date-filtered page-number traversal exhausted; a partial page set
 * is explicitly not a financial total.
 */
export function aggregateMocoInvoiceRecords(
  records: unknown[],
  intent: ToolBrokerIntent,
  input: { page_count: number; exhausted: boolean; query_parameters_verified: boolean }
): MocoInvoiceAggregate {
  const period = mocoInvoicePeriod(intent)
  if (!period) {
    throw new ToolBrokerError({
      code: 'INVALID_ARGUMENT',
      message: 'A Moco invoice aggregate requires explicit date_range.from and date_range.to.',
      provider: 'moco',
      entity: 'invoice',
      field: 'date_range',
    })
  }
  const coverage = {
    page_count: input.page_count,
    invoice_count: records.length,
    exhausted: input.exhausted,
  }
  const notReady = (reason: NonNullable<MocoInvoiceAggregate['reason']>): MocoInvoiceAggregate => ({
    status: 'not_ready',
    period,
    coverage,
    ...(intent.group_by === 'month' ? { group_by: 'month' as const } : {}),
    reason,
  })
  if (!input.query_parameters_verified) return notReady('query_parameters_unverified')
  if (!input.exhausted) return notReady('coverage_incomplete')

  assertMocoInvoiceGroupBy(intent, period)
  const groupByMonth = intent.group_by === 'month'
  const byCurrency = new Map<string, MocoMoneyTotals>()
  // currency -> month -> totals; only populated for group_by=month.
  const byCurrencyMonth = new Map<string, Map<string, MocoMoneyTotals>>()
  const byStatusCurrency = new Map<string, MocoMoneyTotals>()
  const seenIds = new Set<string>()
  for (const candidate of records) {
    if (!isRecord(candidate)) return notReady('invoice_data_incomplete')
    const id = normalizeId(candidate.id ?? candidate.external_id)
    const date = mocoCalendarDate(candidate.date)
    const currency =
      typeof candidate.currency === 'string' ? candidate.currency.trim().toUpperCase() : ''
    const amount = parseExactDecimal(candidate.net_total)
    const status = text(candidate.status)
    if (
      !id ||
      seenIds.has(id) ||
      !date ||
      date < period.date_from ||
      date > period.date_to ||
      !/^[A-Z]{3}$/.test(currency) ||
      !amount ||
      !status ||
      (candidate.reversal !== undefined && typeof candidate.reversal !== 'boolean')
    ) {
      return notReady('invoice_data_incomplete')
    }
    seenIds.add(id)

    const credit = candidate.reversal === true
    const signedNet: ExactDecimal = credit
      ? { units: amount.units < 0n ? amount.units : -amount.units, scale: amount.scale }
      : amount
    const creditMagnitude: ExactDecimal = credit
      ? { units: amount.units < 0n ? -amount.units : amount.units, scale: amount.scale }
      : { units: 0n, scale: amount.scale }
    const invoiceAmount: ExactDecimal = credit ? { units: 0n, scale: amount.scale } : amount
    for (const [groupsByKey, key] of [
      [byCurrency, currency],
      [byStatusCurrency, `${status}::${currency}`],
    ] as const) {
      const totals = groupsByKey.get(key) ?? emptyMocoMoneyTotals()
      totals.invoice_count += 1
      if (credit) totals.credit_count += 1
      totals.invoice_total = addExactDecimal(totals.invoice_total, invoiceAmount)
      totals.credit_total = addExactDecimal(totals.credit_total, creditMagnitude)
      totals.net_total = addExactDecimal(totals.net_total, signedNet)
      groupsByKey.set(key, totals)
    }
    if (groupByMonth) {
      const monthKey = date.slice(0, 7)
      const months = byCurrencyMonth.get(currency) ?? new Map<string, MocoMoneyTotals>()
      const totals = months.get(monthKey) ?? emptyMocoMoneyTotals()
      totals.invoice_count += 1
      if (credit) totals.credit_count += 1
      totals.invoice_total = addExactDecimal(totals.invoice_total, invoiceAmount)
      totals.credit_total = addExactDecimal(totals.credit_total, creditMagnitude)
      totals.net_total = addExactDecimal(totals.net_total, signedNet)
      months.set(monthKey, totals)
      byCurrencyMonth.set(currency, months)
    }
  }

  return {
    status: 'complete',
    period,
    coverage,
    totals_by_currency: [...byCurrency.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([currency, totals]) => publicMocoMoneyTotals(currency, totals)),
    totals_by_status_currency: [...byStatusCurrency.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, totals]) => {
        const separator = key.lastIndexOf('::')
        const status = key.slice(0, separator)
        const currency = key.slice(separator + 2)
        return { status, ...publicMocoMoneyTotals(currency, totals) }
      }),
    ...(groupByMonth
      ? {
          group_by: 'month' as const,
          monthly_totals_by_currency: [...byCurrencyMonth.entries()]
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([currency, months]) => ({
              currency,
              months: mocoCalendarMonths(period).map((month) => {
                const { currency: _currency, ...totals } = publicMocoMoneyTotals(
                  currency,
                  months.get(month) ?? emptyMocoMoneyTotals()
                )
                return { month, ...totals }
              }),
            })),
        }
      : {}),
  }
}

/*
 * Pipedrive declares `limit` and `start` on GET /notes and nothing free-text; GET /persons and
 * GET /organizations were not discovered at all. There is therefore no query parameter to send —
 * `/v1/itemSearch` is the provider's real search endpoint and is not among the discovered
 * resources. `clientFilter` is what actually narrows these reads, and it says so in the coverage.
 */
const pipedriveListQuery = (intent: ToolBrokerIntent): Record<string, string | number | boolean> =>
  isCollectionRead(intent) ? { limit: intent.count ?? DEFAULT_COUNT, start: 0 } : {}

const pipedriveDealsQuery = (
  intent: ToolBrokerIntent,
  _externalId: string | undefined,
  plan: ReadPlan
): Record<string, string | number | boolean> =>
  isCollectionRead(intent)
    ? {
        limit: Math.min(intent.count ?? DEFAULT_COUNT, 500),
        sort_by: 'update_time',
        sort_direction: plan.direction,
        ...plan.filterParameters,
      }
    : {}

const pipedriveCursorListQuery = (
  intent: ToolBrokerIntent
): Record<string, string | number | boolean> =>
  isCollectionRead(intent) ? { limit: Math.min(intent.count ?? DEFAULT_COUNT, 500) } : {}

/*
 * Notes do document ordering, a period and exact ids (see PIPEDRIVE_NOTE_FILTERS). They are sent
 * only when asked for, so the plain read keeps the request the discovery has always accepted; the
 * declared-parameter guard reports any of them the connection's discovery does not declare.
 */
const pipedriveNotesQuery = (
  intent: ToolBrokerIntent,
  _externalId: string | undefined,
  plan: ReadPlan,
  dedicatedCursor = false
): Record<string, string | number | boolean> =>
  isCollectionRead(intent)
    ? {
        limit: intent.count ?? DEFAULT_COUNT,
        ...(dedicatedCursor ? {} : { start: 0 }),
        ...(plan.orderRequested ? { sort: `add_time ${plan.direction.toUpperCase()}` } : {}),
        ...(plan.period?.from ? { start_date: plan.period.from } : {}),
        ...(plan.period?.to ? { end_date: plan.period.to } : {}),
        ...plan.filterParameters,
      }
    : {}

function matchesAllTokens(haystack: readonly unknown[], query: string): boolean {
  const text = haystack
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .join('   ')
    .toLowerCase()
  if (!text) return false
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  if (text.includes(needle)) return true
  const tokens = needle.split(/\s+/).filter((token) => token.length > 1)
  return tokens.length > 0 && tokens.every((token) => text.includes(token))
}

const interactionClientFilter = (record: ToolBrokerSemanticPreview, query: string): boolean =>
  matchesAllTokens(
    [
      record.title,
      record.fields.content_text ?? record.fields.content_excerpt,
      record.fields.person_name,
      record.fields.organization_name,
      record.fields.deal_title,
      record.fields.author_name,
    ],
    query
  )

const contactClientFilter = (record: ToolBrokerSemanticPreview, query: string): boolean =>
  matchesAllTokens([record.title, record.customer_name, record.subtitle], query)

const SEMANTIC_PREVIEW_FIELDS = [
  'ref',
  'provider',
  'entity',
  'external_id',
  'title',
  'subtitle',
  'date',
  'customer_id',
  'customer_name',
  'status',
  'amount',
  'currency',
  'fields',
]

const INTERACTION_PREVIEW_FIELDS = [
  ...SEMANTIC_PREVIEW_FIELDS,
  'content_excerpt',
  'content_truncated',
  'match_fields',
  'author_name',
  'author_email',
  'deal_id',
  'deal_title',
  'lead_id',
  'person_id',
  'person_name',
  'organization_id',
  'organization_name',
]

const PIPEDRIVE_DISCUSSION_FIELDS = [...INTERACTION_PREVIEW_FIELDS,
  'content_html', 'content_text', 'discussion_kind', 'note_id', 'comment_id', 'author_id', 'mentioned_users', 'created_by_me', 'mentioned_to_me']

const PIPEDRIVE_ACTIVITY_FIELDS = [...SEMANTIC_PREVIEW_FIELDS, 'assigned_user_id',
  'assigned_user_name', 'creator_user_id', 'assigned_to_me', 'created_by_me', 'done', 'due_date', 'due_time', 'type',
  'deal_id', 'person_id', 'organization_id', 'note_html', 'note_text']

export function defaultSemanticConnectorAdapters(): ProviderAdapter<any, any>[] {
  return [
    new ConfiguredSemanticAdapter({
      provider: 'sevdesk',
      id: 'sevdesk.invoice.semantic',
      version: '1.0.0',
      name: 'sevDesk invoice semantic read',
      purpose: 'Read sevDesk invoices through the verified connection, with invoice dates, customer, net amount, currency and explicit pagination.',
      whenToUse: 'Use for sevDesk invoice questions. For an unfiltered newest request such as "Was sind die letzten drei sevdesk Rechnungen?", use mode=latest_n with count=3 and order_by=newest_first and omit query. query is optional and carries only a literal user-requested text restriction for the provider fulltextSearch over invoices, positions and contacts, for example query=WMV; never restate task wording, instructions, count, provider, entity or ordering as query. For an exact customer use filters.contact_id. latest_n scans available result pages and orders by invoiceDate; only complete_for_request proves the newest or oldest records across the requested scope. A partial scan has a signed read_cursor: continue with the same selectors and combine the dated candidates before claiming a global latest or oldest result. search returns matching records with continuation. get_detail uses a sevdesk:invoice:<id> record_ref. Follow continuation.token while coverage.has_more is true. The preview amount is net; gross_amount is explicit.',
      whenNotToUse: 'Do not use for writes, unrelated providers, invoice totals, or exact customer attribution from fulltextSearch alone. Do not put the request itself, for example "letzte drei Rechnungen", into query; an unfiltered latest_n read requires query to be omitted. Zero matches in an exhausted filtered scope establish no matches for that exact restriction, never that the account has no invoices. A partial page or failed read does not establish that no invoice exists.',
      entities: ['invoice'],
      modes: ['latest_n', 'search', 'get_detail'],
      resourceKeys: ['invoice'],
      resourcePaths: ['/Invoice'],
      semanticSortField: 'invoiceDate',
      providerSort: null,
      manifest: {
        modeParameters: {
          latest_n: { limit: MAX_COUNT, offset: 0, countAll: true, embed: 'contact', showAll: true, fulltextSearch: 'query' },
          search: { limit: MAX_COUNT, offset: 0, countAll: true, embed: 'contact', showAll: true, fulltextSearch: 'query' },
          get_detail: {},
        },
        queryParameter: 'fulltextSearch',
        projectionVersion: 'semantic-preview.sevdesk-invoice.v1',
        canonicalFields: [...SEMANTIC_PREVIEW_FIELDS, 'amount_basis', 'gross_amount'],
      },
      providerFiltersPeriod: true,
      typedFilters: SEVDESK_INVOICE_FILTERS,
      buildQuery: sevdeskInvoiceQuery,
      normalizeRecord: sevdeskInvoiceRecord,
    }),
    new ConfiguredSemanticAdapter({
      provider: 'moco',
      id: 'moco.invoice.semantic',
      version: '2.0.0',
      name: 'MOCO invoice semantic read',
      purpose:
        'Read MOCO invoices; for all open invoices use search with filters.status=open and exhaustive coverage, returning exact net totals (netto). For period totals use aggregate with explicit date bounds, optionally grouped per calendar month.',
      whenToUse:
        MOCO_OPEN_INVOICE_READ_INSTRUCTION +
        ' mode=aggregate is ONLY for an explicitly requested period total: date_range.from AND date_range.to are REQUIRED on the FIRST call; aggregate covers ALL statuses of that period and does NOT apply filters.status. Excluding drafts is not evidence that no drafts exist. Only state that a status has zero invoices when the source explicitly covers that status completely (including complete status_totals); otherwise omit the zero-status claim. Use latest_n for a bounded preview. To filter invoices by customer (e.g. "die letzten 3 Rechnungen von Muehlhof"), pass query with just the customer name, with latest_n or search: the broker resolves it to the Moco customer and filters by its company_id (newest first unless order_by says otherwise), and the result names the matched customer (moco_customer_filter). Without a customer match it falls back to Moco\'s full-text term search and says so. On latest_n and search, date_range or time_range limits the invoice date, order_by=oldest_first returns the oldest invoices first (e.g. "die erste Rechnung"), and filters takes exact values: company_id, project_id, status, identifier. Anything that could not be applied is named in warnings. For an oldest / first / earliest question ("älteste", "erste", "früheste") send order_by=oldest_first with a small count (about 5), also together with a customer name in query; never read a long newest-first list and take its last row. An oldest-first result IS the oldest records: nothing older lies beyond it. A full result window says what it guarantees in warnings (RESULT_WINDOW_LIMITED), and records sharing the leading date are named (RESULT_ORDER_TIE). For a period total, use aggregate with an explicit date_range.from and date_range.to and exhaustive coverage; the result includes credits as deductions and never converts currencies. For any monthly / per-month / time-series / chart question (e.g. revenue per month of a year), make ONE aggregate call over the whole period with group_by=month: it returns monthly_totals_by_currency with one row per calendar month (zero months included) plus the period totals, read from every page. Never split it into per-month calls, never list invoices for it, and never ask the user to choose.',
      whenNotToUse:
        'Do not use for writes, email evidence, or unrelated providers. The legacy moco.invoice.latest_n@1.0.0 card is withheld from new model calls; use this canonical capability. Historical pinned calls remain dispatchable.',
      entities: ['invoice'],
      modes: ['latest_n', 'search', 'get_detail', 'aggregate'],
      resourceKeys: ['invoices'],
      resourcePaths: ['/invoices'],
      semanticSortField: 'date',
      providerSort: { field: 'date', direction: 'desc', expression: 'date desc' },
      manifest: {
        modeParameters: {
          latest_n: { page: 1, per_page: 'count', sort_by: 'date desc' },
          search: { page: 1, per_page: 'count', sort_by: 'date desc', term: 'query' },
          aggregate: {
            page: 1,
            per_page: MAX_COUNT,
            sort_by: 'date desc',
            date_from: 'date_range.from',
            date_to: 'date_range.to',
          },
          get_detail: {},
        },
        queryParameter: 'term',
        projectionVersion: 'semantic-preview.invoice.v1',
        canonicalFields: SEMANTIC_PREVIEW_FIELDS,
      },
      providerOrderExpression: (direction) => `date ${direction}`,
      providerOrderParameters: ['sort_by'],
      providerFiltersPeriod: true,
      typedFilters: MOCO_INVOICE_FILTERS,
      buildQuery: mocoInvoiceQuery,
      normalizeRecord: (record, intent, context, warnings) =>
        invoiceRecord('moco', record, intent, context, warnings),
    }),
    new ConfiguredSemanticAdapter({
      provider: 'dolibarr',
      id: 'dolibarr.invoice.semantic',
      version: '1.0.0',
      name: 'Dolibarr invoice semantic read',
      purpose: 'Read normalized Dolibarr invoice previews and details.',
      whenToUse:
        'Use for read-only questions about Dolibarr invoices. To filter invoices by customer, pass query with just the customer name, with latest_n or search: the broker resolves it to the Dolibarr thirdparty and filters by its id, and the result names the matched customer (dolibarr_customer_filter) or says that none matched. A search query that matches no customer searches invoice numbers (ref). date_range or time_range limits the invoice date, order_by=oldest_first returns the oldest invoices first, and filters takes exact values: thirdparty_ids (customer ids), status (draft, unpaid, paid, cancelled). Anything that could not be applied is named in warnings. For an oldest / first / earliest question ("älteste", "erste", "früheste") send order_by=oldest_first with a small count (about 5), also together with a customer name in query; never read a long newest-first list and take its last row. An oldest-first result IS the oldest records: nothing older lies beyond it. A full result window says what it guarantees in warnings (RESULT_WINDOW_LIMITED), and records sharing the leading date are named (RESULT_ORDER_TIE).',
      whenNotToUse: 'Do not use for writes, mutations, or unrelated providers.',
      entities: ['invoice'],
      modes: ['latest_n', 'search', 'get_detail'],
      resourceKeys: ['invoices'],
      resourcePaths: ['/invoices'],
      semanticSortField: 'datef',
      providerSort: {
        field: 't.datef',
        direction: 'desc',
        expression: 'sortfield=t.datef&sortorder=DESC',
      },
      manifest: {
        modeParameters: {
          latest_n: { limit: 'count', sortfield: 't.datef', sortorder: 'DESC' },
          search: {
            limit: 'count',
            sortfield: 't.datef',
            sortorder: 'DESC',
            sqlfilters: 'query_like_predicate',
          },
          get_detail: {},
        },
        queryParameter: 'sqlfilters',
        projectionVersion: 'semantic-preview.invoice.v1',
        canonicalFields: SEMANTIC_PREVIEW_FIELDS,
      },
      providerOrderExpression: (direction) =>
        `sortfield=t.datef&sortorder=${direction.toUpperCase()}`,
      providerOrderParameters: ['sortfield', 'sortorder'],
      providerFiltersPeriod: true,
      typedFilters: DOLIBARR_INVOICE_FILTERS,
      buildQuery: invoiceQuery,
      normalizeRecord: (record, intent, context, warnings) =>
        invoiceRecord('dolibarr', record, intent, context, warnings),
    }),
    new ConfiguredSemanticAdapter({
      provider: 'dolibarr',
      id: 'dolibarr.customer.semantic',
      version: '1.0.0',
      name: 'Dolibarr customer semantic read',
      purpose: 'Resolve and read normalized Dolibarr customer records.',
      whenToUse:
        'Use for read-only customer lookup in Dolibarr. date_range or time_range limits the creation date, order_by=oldest_first returns the oldest first, and filters takes type (customer, prospect, supplier, other) and category_id. Anything that could not be applied is named in warnings. For an oldest / first / earliest question ("älteste", "erste", "früheste") send order_by=oldest_first with a small count (about 5), also together with a customer name in query; never read a long newest-first list and take its last row. An oldest-first result IS the oldest records: nothing older lies beyond it. A full result window says what it guarantees in warnings (RESULT_WINDOW_LIMITED), and records sharing the leading date are named (RESULT_ORDER_TIE).',
      whenNotToUse: 'Do not use for writes or implicit identity merges.',
      entities: ['customer'],
      modes: ['search', 'get_detail'],
      resourceKeys: ['thirdparties', 'thirdparties_customers'],
      resourcePaths: ['/thirdparties'],
      semanticSortField: 'datec',
      providerSort: {
        field: 't.datec',
        direction: 'desc',
        expression: 'sortfield=t.datec&sortorder=DESC',
      },
      manifest: {
        modeParameters: {
          search: {
            limit: 'count',
            sortfield: 't.datec',
            sortorder: 'DESC',
            sqlfilters: 'query_like_predicate',
          },
          get_detail: {},
        },
        queryParameter: 'sqlfilters',
        projectionVersion: 'semantic-preview.contact.v1',
        canonicalFields: SEMANTIC_PREVIEW_FIELDS,
      },
      providerOrderExpression: (direction) =>
        `sortfield=t.datec&sortorder=${direction.toUpperCase()}`,
      providerOrderParameters: ['sortfield', 'sortorder'],
      providerFiltersPeriod: true,
      typedFilters: DOLIBARR_CUSTOMER_FILTERS,
      buildQuery: dolibarrCustomerQuery,
      normalizeRecord: (record, intent, context, warnings) =>
        contactRecord('dolibarr', 'customer', record, intent, context, warnings),
    }),
    new ConfiguredSemanticAdapter({
      provider: 'pipedrive',
      id: 'pipedrive.interaction.semantic',
      version: '1.0.0',
      name: 'Pipedrive interaction semantic read',
      purpose: 'Search and inspect normalized Pipedrive notes and interactions.',
      whenToUse:
        'Use for Pipedrive notes, comments, and interaction questions. Pipedrive declares no free-text search on notes, so the search runs on this side over the most recent page only: an empty result means "not on the latest page", never "not in Pipedrive". date_range or time_range limits the note date, order_by=oldest_first returns the oldest notes first, and filters takes exact ids: org_id, contact_id, deal_id, lead_id, user_id. Anything that could not be applied is named in warnings. For an oldest / first / earliest question ("älteste", "erste", "früheste") send order_by=oldest_first with a small count (about 5), also together with a customer name in query; never read a long newest-first list and take its last row. An oldest-first result IS the oldest records: nothing older lies beyond it. A full result window says what it guarantees in warnings (RESULT_WINDOW_LIMITED), and records sharing the leading date are named (RESULT_ORDER_TIE).',
      whenNotToUse:
        'Do not use for writes, email evidence, unsupported activity claims, or any statement that a note does not exist.',
      entities: ['interaction'],
      modes: ['search', 'get_detail'],
      resourceKeys: ['notes', 'activities'],
      resourcePaths: ['/notes', '/activities'],
      semanticSortField: 'add_time',
      providerSort: { field: 'add_time', direction: 'desc', expression: 'start=0&limit=N' },
      manifest: {
        modeParameters: {
          search: { limit: 'count', start: 0 },
          get_detail: {},
        },
        queryParameter: null,
        projectionVersion: 'semantic-preview.interaction.v1',
        canonicalFields: INTERACTION_PREVIEW_FIELDS,
        textLimits: { content_excerpt: INTERACTION_EXCERPT_MAX_CHARS },
      },
      providerOrderExpression: (direction) => `sort=add_time ${direction.toUpperCase()}`,
      providerOrderParameters: ['sort'],
      providerFiltersPeriod: true,
      typedFilters: PIPEDRIVE_NOTE_FILTERS,
      buildQuery: pipedriveNotesQuery,
      clientFilter: interactionClientFilter,
      normalizeRecord: (record, intent, context, warnings) =>
        interactionRecord('pipedrive', record, intent, context, warnings),
    }),
    new ConfiguredSemanticAdapter({
      provider: 'pipedrive',
      id: 'pipedrive.contact.semantic',
      version: '1.0.0',
      name: 'Pipedrive contact semantic read',
      purpose: 'Resolve normalized Pipedrive persons and organizations without merging identities.',
      whenToUse:
        'Use for Pipedrive contact or customer lookup. Pipedrive declares no free-text search on these resources, so the search runs on this side over the most recent page only: an empty result means "not on the latest page", never "not in Pipedrive". These reads have no period, ordering or exact filter; when one is sent, the warnings say it was not applied. So the oldest or newest record cannot be determined here; a full result window says so in warnings (RESULT_WINDOW_LIMITED).',
      whenNotToUse:
        'Do not use for writes, implicit identity merges, or any statement that a contact does not exist.',
      entities: ['contact', 'customer'],
      modes: ['search', 'get_detail'],
      resourceKeys: ['persons', 'organizations'],
      resourcePaths: ['/persons', '/organizations'],
      semanticSortField: 'update_time',
      providerSort: { field: 'update_time', direction: 'desc', expression: 'start=0&limit=N' },
      manifest: {
        modeParameters: {
          search: { limit: 'count', start: 0 },
          get_detail: {},
        },
        queryParameter: null,
        projectionVersion: 'semantic-preview.contact.v1',
        canonicalFields: SEMANTIC_PREVIEW_FIELDS,
      },
      buildQuery: pipedriveListQuery,
      clientFilter: contactClientFilter,
      normalizeRecord: (record, intent, context, warnings) =>
        contactRecord(
          'pipedrive',
          intent.entity as 'contact' | 'customer',
          record,
          intent,
          context,
          warnings
        ),
    }),
    new ConfiguredSemanticAdapter({
      provider: 'pipedrive',
      id: 'crm.contact.search',
      version: '1.0.0',
      technicalAdapterId: 'pipedrive.crm.contact.search',
      normalizedSchemaVersion: 'crm.contact.v1',
      name: 'CRM contact search',
      purpose: 'Search natural-person contacts in Pipedrive.',
      whenToUse:
        'Use for searching natural-person CRM contacts in the explicitly selected Pipedrive connection. Results are provider-visible and page-bounded; continue when the response supplies a cursor.',
      whenNotToUse: 'Do not use for organizations, provider users, writes, or implicit identity merging.',
      entities: ['contact'],
      modes: ['search'],
      resourceKeys: ['persons', 'contact.list'],
      resourcePaths: ['/api/v2/persons'],
      semanticSortField: 'update_time',
      // This published list read sends only limit/cursor and makes no provider-order guarantee.
      providerSort: null,
      manifest: {
        modeParameters: { search: { limit: 'count' } },
        queryParameter: null,
        projectionVersion: 'semantic-preview.contact.v1',
        canonicalFields: SEMANTIC_PREVIEW_FIELDS,
      },
      buildQuery: pipedriveCursorListQuery,
      clientFilter: contactClientFilter,
      normalizeRecord: (record, intent, context, warnings) =>
        contactRecord('pipedrive', 'contact', record, intent, context, warnings),
    }),
    new ConfiguredSemanticAdapter({
      provider: 'pipedrive',
      id: 'crm.contact.read',
      version: '1.0.0',
      technicalAdapterId: 'pipedrive.crm.contact.read',
      normalizedSchemaVersion: 'crm.contact.v1',
      name: 'CRM contact read',
      purpose: 'Read one natural-person contact from Pipedrive.',
      whenToUse: 'Use for an exact natural-person contact reference in the selected Pipedrive connection.',
      whenNotToUse: 'Do not use for organizations, provider users, writes, or identity merging.',
      entities: ['contact'],
      modes: ['get_detail'],
      resourceKeys: ['persons', 'contact.get'],
      resourcePaths: ['/api/v2/persons/{id}'],
      semanticSortField: 'update_time',
      providerSort: { field: 'update_time', direction: 'desc', expression: 'id' },
      manifest: {
        modeParameters: { get_detail: {} },
        queryParameter: null,
        projectionVersion: 'semantic-preview.contact.v1',
        canonicalFields: SEMANTIC_PREVIEW_FIELDS,
      },
      buildQuery: pipedriveListQuery,
      normalizeRecord: (record, intent, context, warnings) =>
        contactRecord('pipedrive', 'contact', record, intent, context, warnings),
    }),
    new ConfiguredSemanticAdapter({
      provider: 'hubspot',
      id: 'crm.contact.search',
      version: '1.0.0',
      technicalAdapterId: 'hubspot.crm.contact.search',
      normalizedSchemaVersion: 'crm.contact.v1',
      name: 'CRM contact search',
      purpose: 'Search natural-person contacts in HubSpot.',
      whenToUse: 'Use for searching natural-person CRM contacts in the explicitly selected HubSpot connection. Results are provider-visible and page-bounded; continue when the response supplies a cursor.',
      whenNotToUse: 'Do not use for organizations, provider users, writes, or identity merging.',
      entities: ['contact'],
      modes: ['search'],
      resourceKeys: ['contacts', 'contact.list'],
      resourcePaths: ['/crm/v3/objects/contacts'],
      semanticSortField: 'update_time',
      providerSort: null,
      manifest: {
        modeParameters: { search: { limit: 'count' } },
        queryParameter: null,
        projectionVersion: 'semantic-preview.contact.v1',
        canonicalFields: SEMANTIC_PREVIEW_FIELDS,
      },
      buildQuery: (intent) => ({ limit: Math.min(intent.count ?? DEFAULT_COUNT, 100) }),
      clientFilter: contactClientFilter,
      normalizeRecord: hubspotContactRecord,
    }),
    new ConfiguredSemanticAdapter({
      provider: 'hubspot',
      id: 'crm.contact.read',
      version: '1.0.0',
      technicalAdapterId: 'hubspot.crm.contact.read',
      normalizedSchemaVersion: 'crm.contact.v1',
      name: 'CRM contact read',
      purpose: 'Read one natural-person contact from HubSpot.',
      whenToUse: 'Use for an exact natural-person contact reference in the selected HubSpot connection.',
      whenNotToUse: 'Do not use for organizations, provider users, writes, or identity merging.',
      entities: ['contact'],
      modes: ['get_detail'],
      resourceKeys: ['contacts', 'contact.get'],
      resourcePaths: ['/crm/v3/objects/contacts/{id}'],
      semanticSortField: 'update_time',
      providerSort: null,
      manifest: {
        modeParameters: { get_detail: {} },
        queryParameter: null,
        projectionVersion: 'semantic-preview.contact.v1',
        canonicalFields: SEMANTIC_PREVIEW_FIELDS,
      },
      buildQuery: () => ({}),
      clientFilter: contactClientFilter,
      normalizeRecord: hubspotContactRecord,
    }),
    new ConfiguredSemanticAdapter({
      provider: 'pipedrive',
      id: 'crm.interaction.search',
      version: '1.0.0',
      technicalAdapterId: 'pipedrive.crm.interaction.search',
      normalizedSchemaVersion: 'crm.interaction.v1',
      name: 'Deal notes, comments and mentions',
      purpose: 'Read notes on Pipedrive deals, their comments, and mentions of the connected user.',
      whenToUse:
        'Use search to read deal notes and their comments with author, date, deal, complete text and mentioned users. For mentions of the connected user, pass filters.mentioned_user_id="me"; the read resolves that user from Pipedrive at request time. Omit query unless the user requests an additional literal text restriction; a name or URL match does not establish a tagged mention. A numeric mentioned_user_id selects that tagged user. An optional deal_id narrows the deal; user_id filters note authors and does not select mentions. For a personal CRM work overview that selects directed discussion work, request exhaustive coverage for these connected-user mentions and continue every supported read_cursor until coverage.has_more=false before finalizing that scope. A named read failure or unavailable continuation can leave that scope partial; a working continuation means keep reading. These mentions complement activity assignments and authored activities from crm.activity.search. A mention supplies directed discussion evidence; label its work status unknown unless the returned text or status establishes a pending action or completion. Discussions are traversed by parent note, with each comment carrying its own date. For all matching places request exhaustive coverage and continue with read_cursor until coverage.has_more=false. coverage.source_total names the matching discussion count as exact or a lower bound; it excludes any later free-text filter. Text search examines the complete returned text. Every unfinished note or comment page remains reachable through the continuation. When the user asks where mentions occurred or requests all matching locations, list each matching note and comment separately in a compact table with its deal, author, date, and matching text; a search pattern may accompany these matching locations but must not replace them. Base text coverage on actual content_text and content_truncated values from every returned matching note and comment across all pages, not just the last page.',
      whenNotToUse: 'Do not use for activity assignments, deal ownership, writes, or a complete negative claim before paging finishes.',
      entities: ['interaction'],
      modes: ['search'],
      resourceKeys: ['interaction.discussion.list', 'notes'],
      resourcePaths: ['/api/v1/notes'],
      semanticSortField: 'add_time',
      providerSort: { field: 'add_time', direction: 'desc', expression: 'limit' },
      manifest: {
        modeParameters: { search: { limit: 100 } },
        queryParameter: null,
        projectionVersion: 'semantic-preview.interaction.v1',
        canonicalFields: PIPEDRIVE_DISCUSSION_FIELDS,
        textLimits: { content_excerpt: INTERACTION_EXCERPT_MAX_CHARS },
      },
      typedFilters: {
        ...PIPEDRIVE_NOTE_FILTERS,
        mentioned_user_id: {
          parameter: 'mentioned_user_id', expects: 'me or a positive Pipedrive user id',
          coerce: (raw) => raw === 'me' ? 'me' : exactId(raw),
        },
      },
      buildQuery: (intent, externalId, plan) => pipedriveNotesQuery(intent, externalId, plan, true),
      clientFilter: interactionClientFilter,
      normalizeRecord: (record, intent, context, warnings) =>
        interactionRecord('pipedrive', record, intent, context, warnings),
    }),
    new ConfiguredSemanticAdapter({
      provider: 'pipedrive', id: 'crm.activity.search', version: '1.0.0',
      technicalAdapterId: 'pipedrive.crm.activity.search', normalizedSchemaVersion: 'crm.activity.v1',
      name: 'Assigned CRM activities',
      purpose: 'Read Pipedrive activities by assignee and completion status, with reachable cursor pages.',
      whenToUse: 'Use search for activities and get_detail for an exact activity reference. For a personal CRM work overview, also read connected-user discussion mentions with crm.interaction.search and filters.mentioned_user_id="me"; label their work status unknown unless the actual text or status establishes a pending action or completion. For a personal overview covering both assigned and authored work, one exhaustive open-activity read with filters.done=false and no assignee filter covers both roles: compare fields.assigned_user_id and fields.creator_user_id separately with coverage.source_total.connected_user_id. Once that account-wide read is complete, reuse its evidence instead of repeating an assigned-to-me subset read. Request independent deal, activity and discussion scopes together when the tool surface supports parallel calls. An assigned-to-me result alone cannot establish the authorship scope. For an assignment-only request, pass filters.assigned_to="me" and filters.done=false, without query. Before finalizing a requested personal overview, complete each applicable assigned, authored, and directed-discussion read and report its observed scope and coverage; name any requested role read that is blocked or incomplete. An open-deal or deal-ownership result is not activity or discussion evidence. The read resolves the connected Pipedrive user at request time and returns coverage.source_total.connected_user_id even for an account-wide activity list. Compare fields.assigned_user_id (provider owner_id) with that identity for assignments, and fields.creator_user_id separately for authorship; never infer either from the majority of rows or the SARA requester id. An unfiltered list remains account-wide: coverage.source_total.assigned_user_id=null means no assignee filter, not that all records belong to me. A numeric assigned_to or owner_id selects that assignee; status="open" or "done" is an alternative completion filter. query is optional literal text to match in activity subjects and notes; assignment and status words are not text search terms. Pipedrive does not apply this text search server-side: matching covers only the pages actually examined and the result reports that scope. Request exhaustive coverage and follow read_cursor until coverage.has_more=false for every activity. coverage.source_total counts the provider-filtered activities before any optional local text filter, as exact or a lower bound. No global due-date ordering is promised.',
      whenNotToUse: 'Do not use for notes, comments, mentions, deal ownership, writes, or a complete negative claim before paging finishes.',
      entities: ['activity'], modes: ['search', 'get_detail'],
      resourceKeys: ['activity.list', 'activities'], resourcePaths: ['/api/v2/activities'],
      semanticSortField: 'due_date',
      providerSort: null, // No documented provider ordering: manifest and coverage both report unknown.
      manifest: { modeParameters: { search: { limit: 'count' }, get_detail: {} },
        queryParameter: null, projectionVersion: 'semantic-preview.activity.v1',
        canonicalFields: PIPEDRIVE_ACTIVITY_FIELDS },
      typedFilters: PIPEDRIVE_ACTIVITY_FILTERS,
      buildQuery: (intent, _externalId, plan) => isCollectionRead(intent)
        ? { ...pipedriveCursorListQuery(intent), ...plan.filterParameters } : {},
      clientFilter: (record, query) => matchesAllTokens([record.title, record.fields.note_text], query),
      normalizeRecord: (record, _intent, context, warnings) => activityRecord(record, context, warnings),
    }),
    new ConfiguredSemanticAdapter({
      provider: 'pipedrive',
      id: 'crm.deal.search',
      version: '1.0.0',
      technicalAdapterId: 'pipedrive.crm.deal.search',
      normalizedSchemaVersion: 'crm.deal.v1',
      name: 'CRM deal search',
      purpose: 'Search non-archived Pipedrive deals with truthful cursor coverage.',
      whenToUse:
        'Use for Pipedrive deal search. date and newest/oldest ordering mean update_time (last update), while fields.add_time is creation time. fields.owner_id is the deal owner; fields.creator_user_id is the creator, a separate role. An open-deal list is not assigned-activity or mention evidence. With managed definition 1.2.2, pass filters.owner_id="me" or a positive Pipedrive user id to filter by the deal owner; the provider filter is owner_id. An unfiltered list remains account-wide. coverage.source_total.connected_user_id identifies the connected user; compare fields.creator_user_id separately for authorship. For every open deal pass filters.status="open", request exhaustive coverage, and follow read_cursor until coverage.has_more=false. coverage.source_total counts the provider-filtered deals as exact or a lower bound before later local filters. Open status is a documented provider filter; amount and currency predicates are evaluated locally over all continued pages and cannot be complete until the provider cursor is explicitly null.',
      whenNotToUse: 'Do not use for archived deals, writes, or implicit currency conversion.',
      entities: ['deal'],
      modes: ['search'],
      resourceKeys: ['deals', 'deal.list'],
      resourcePaths: ['/api/v2/deals'],
      semanticSortField: 'update_time',
      providerSort: { field: 'update_time', direction: 'desc', expression: 'sort_by=update_time' },
      manifest: {
        modeParameters: { search: { limit: 'count' } },
        queryParameter: null,
        projectionVersion: 'semantic-preview.deal.v1',
        canonicalFields: [...SEMANTIC_PREVIEW_FIELDS, 'owner_is_me', 'created_by_me'],
      },
      providerOrderParameters: ['sort_by', 'sort_direction'],
      providerOrderExpression: (direction) => `sort_by=update_time&sort_direction=${direction}`,
      typedFilters: PIPEDRIVE_DEAL_FILTERS,
      localFilters: PIPEDRIVE_DEAL_LOCAL_FILTERS,
      localFilterMatch: (record, filters) =>
        (filters.amount_gt === undefined ||
          (record.amount !== null && record.amount > Number(filters.amount_gt))) &&
        (filters.currency === undefined ||
          record.currency?.toUpperCase() === String(filters.currency)),
      buildQuery: pipedriveDealsQuery,
      normalizeRecord: (record, intent, context, warnings) =>
        dealRecord('pipedrive', record, intent, context, warnings),
    }),
    new ConfiguredSemanticAdapter({
      provider: 'pipedrive',
      id: 'crm.deal.read',
      version: '1.0.0',
      technicalAdapterId: 'pipedrive.crm.deal.read',
      normalizedSchemaVersion: 'crm.deal.v1',
      name: 'CRM deal read',
      purpose: 'Read one exact Pipedrive deal.',
      whenToUse: 'Use for an exact deal reference in the selected Pipedrive connection. date is update_time (last update); fields.add_time is creation time, fields.owner_id is the deal owner, and fields.creator_user_id is the separate creator.',
      whenNotToUse: 'Do not use for writes or archived-deal claims.',
      entities: ['deal'],
      modes: ['get_detail'],
      resourceKeys: ['deals', 'deal.get'],
      resourcePaths: ['/api/v2/deals/{id}'],
      semanticSortField: 'update_time',
      providerSort: { field: 'update_time', direction: 'desc', expression: 'id' },
      manifest: {
        modeParameters: { get_detail: {} },
        queryParameter: null,
        projectionVersion: 'semantic-preview.deal.v1',
        canonicalFields: [...SEMANTIC_PREVIEW_FIELDS, 'owner_is_me', 'created_by_me'],
      },
      buildQuery: pipedriveDealsQuery,
      normalizeRecord: (record, intent, context, warnings) =>
        dealRecord('pipedrive', record, intent, context, warnings),
    }),
    new ConfiguredSemanticAdapter({
      provider: 'custom',
      id: 'crm.contact.search',
      version: '1.0.0',
      technicalAdapterId: 'custom.rest.contact.search',
      normalizedSchemaVersion: 'crm.contact.v1',
      name: 'CRM contact search',
      purpose: 'Search natural-person contacts through an authorized published custom REST mapping.',
      whenToUse: 'Use for tenant-owned custom CRM customer lists mapped to natural-person contacts.',
      whenNotToUse: 'Do not infer organizations, provider users, or identity merges from a customer label.',
      entities: ['contact'],
      modes: ['search'],
      resourceKeys: ['customers'],
      resourcePaths: ['/api/customers'],
      semanticSortField: 'update_time',
      providerSort: { field: 'update_time', direction: 'desc', expression: 'cursor' },
      manifest: {
        modeParameters: { search: { limit: 'count', cursor: 'cursor' } },
        queryParameter: null,
        projectionVersion: 'semantic-preview.contact.v1',
        canonicalFields: SEMANTIC_PREVIEW_FIELDS,
      },
      buildQuery: (intent) =>
        isCollectionRead(intent) ? { limit: intent.count ?? DEFAULT_COUNT } : {},
      normalizeRecord: (record, intent, context, warnings) =>
        contactRecord('custom', 'contact', record, intent, context, warnings),
    }),
    new ConfiguredSemanticAdapter({
      provider: 'custom',
      id: 'crm.contact.read',
      version: '1.0.0',
      technicalAdapterId: 'custom.rest.contact.read',
      normalizedSchemaVersion: 'crm.contact.v1',
      name: 'CRM contact read',
      purpose: 'Read one natural-person contact through an authorized published custom REST mapping.',
      whenToUse: 'Use for one exact tenant-owned custom CRM customer reference.',
      whenNotToUse: 'Do not infer organizations, provider users, or identity merges from a customer label.',
      entities: ['contact'],
      modes: ['get_detail'],
      resourceKeys: ['customers'],
      resourcePaths: ['/api/customers/{id}'],
      semanticSortField: 'update_time',
      providerSort: { field: 'update_time', direction: 'desc', expression: 'id' },
      manifest: {
        modeParameters: { get_detail: {} },
        queryParameter: null,
        projectionVersion: 'semantic-preview.contact.v1',
        canonicalFields: SEMANTIC_PREVIEW_FIELDS,
      },
      buildQuery: () => ({}),
      normalizeRecord: (record, intent, context, warnings) =>
        contactRecord('custom', 'contact', record, intent, context, warnings),
    }),
  ]
}
