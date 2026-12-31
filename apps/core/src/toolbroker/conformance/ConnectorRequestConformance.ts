/**
 * Connector request conformance: does every input the model can send to a semantic connector
 * capability either reach the provider request, or come back as an explicit "not applied" note?
 *
 * Found 2026-10-05 (Moco diagnosis, conversation 446954e6): `moco.invoice.semantic` received
 * `{mode: latest_n, query: "Muehlhof"}`, sent no customer filter, returned the three newest invoices
 * of the whole account with `warnings: []`, and SARA presented them as the customer's invoices.
 * The tool schema accepts every `connected_system_read` field for every capability, so the same silent
 * drop is possible for any field × mode × adapter. This module enumerates that space offline and
 * deterministically — no provider call, no database — through the adapters' own request builders.
 *
 * Three checks:
 *  1. `filter_applied`  — for each capability × entity × mode × field, build the provider request
 *     (live path) and the record-store query (synced path) with the field set vs. omitted. Identical
 *     requests are a finding unless the result carries a warning naming the field, the adapter
 *     filtered the page itself (`coverage.filter_mode=client_side`), or the read was rejected.
 *  2. `error_not_empty_success` — an error-shaped provider body must not normalize into an ordinary
 *     (possibly empty) result that only says "fewer records than requested".
 *  3. `preview_names` — when a recorded provider shape carries a customer/person/organization name,
 *     the preview must surface it.
 *  4. `window_bound` — a list read is a window. Found 2026-10-05 (conversation 15471eae): "die
 *     älteste Moco-Rechnung an Muehlhof" was answered from the last row of the 100 newest invoices,
 *     and the full window came back as an unqualified success. Per capability × entity × list mode
 *     × path: a full window must say that records may lie beyond it (`full_window`), a short one
 *     must not (`short_window`, the other pole), and `order_by=oldest_first` with count 1 must
 *     return the oldest record of the source or report that the order was not applied
 *     (`oldest_first`). And the other pole (conversation 8f53b866): the same question read oldest
 *     first was answered with "still older invoices may exist". So a full window must state what
 *     it guarantees (`guarantee_oldest_first`, `guarantee_default`): ordered by the source, only
 *     the far side can lie beyond it; not ordered by the source, neither end is known. And when
 *     the leading records share the date, the result must say so (`tie`) and must not when they do
 *     not (`no_tie`).
 */
import { ToolBrokerError } from '../errors/ToolBrokerError'
import {
  defaultToolBrokerCapabilityAdapters,
  defaultToolBrokerRuntimeAdapters,
} from '../adapters/MocoInvoiceAdapter'
import type { ProviderAdapter } from '../adapters/ProviderAdapter'
import {
  RESULT_ORDER_TIE_CODE,
  RESULT_WINDOW_LIMITED_CODE,
  aggregateMocoInvoiceRecords,
} from '../adapters/SemanticConnectorAdapters'
import type {
  ToolBrokerIntent,
  ToolBrokerNormalizationContext,
  ToolBrokerReadResult,
  ToolBrokerWarning,
} from '../types'
import type { UconnectorRecord } from '../../services/uconnector/types'
import {
  CONNECTOR_PROVIDER_FIXTURES,
  CONNECTOR_PROVIDER_PARAMETER_REFERENCE,
  ERROR_SHAPED_PROVIDER_BODIES,
} from './providerFixtures'

export const CONNECTOR_CONFORMANCE_REPORT_SCHEMA = 'sara.connector-conformance.report.v1'

type AnyAdapter = ProviderAdapter<any, any>

export type ConformanceFieldKind = 'filter' | 'ordering' | 'shaping'

export interface ConformanceField {
  key: string
  kind: ConformanceFieldKind
  /** A value the model could plausibly send. */
  value: unknown
  /** A second value, used when the base intent already needs the field (e.g. aggregate date_range). */
  alternate: unknown
}

/**
 * Every `connected_system_read` input that can steer a semantic connector read. Other schema fields are
 * owned by other capabilities and listed in `FOREIGN_TOOL_BROKER_READ_FIELDS`; the test fails when
 * the schema grows a field that is in neither list, so a new filter cannot arrive unclassified.
 */
export const CONFORMANCE_FIELDS: readonly ConformanceField[] = [
  { key: 'query', kind: 'filter', value: 'Muehlhof', alternate: 'Bauer' },
  {
    key: 'date_range',
    kind: 'filter',
    value: { from: '2026-01-01T00:00:00.000Z', to: '2026-03-31T23:59:59.999Z' },
    alternate: { from: '2025-01-01T00:00:00.000Z', to: '2025-06-30T23:59:59.999Z' },
  },
  {
    key: 'time_range',
    kind: 'filter',
    value: { start: '2026-01-01T00:00:00.000Z', end: '2026-03-31T23:59:59.999Z' },
    alternate: { start: '2025-01-01T00:00:00.000Z', end: '2025-06-30T23:59:59.999Z' },
  },
  {
    key: 'entities',
    kind: 'filter',
    value: [{ kind: 'company', value: 'Muehlhof', role: 'unknown' }],
    alternate: [{ kind: 'person', value: 'Maria Muster', role: 'unknown' }],
  },
  {
    key: 'filters',
    kind: 'filter',
    value: { customer: 'Muehlhof' },
    alternate: { status: 'paid' },
  },
  {
    key: 'sort',
    kind: 'ordering',
    value: { semantic_field: 'date', direction: 'asc' },
    alternate: { semantic_field: 'date', direction: 'desc' },
  },
  { key: 'order_by', kind: 'ordering', value: 'oldest_first', alternate: 'newest_first' },
  { key: 'count', kind: 'shaping', value: 7, alternate: 9 },
  { key: 'group_by', kind: 'shaping', value: 'month', alternate: 'month' },
]

/**
 * `connected_system_read` fields that address routing or other capabilities (web research, Atomic
 * Context, Evidence Research, documents) rather than a semantic connector's provider request.
 */
export const FOREIGN_TOOL_BROKER_READ_FIELDS: readonly string[] = [
  // routing and identity — consumed by the Broker before the adapter
  'operation',
  'capability_id',
  'capability_version',
  'provider',
  'providers',
  'entity',
  'mode',
  'query_shape',
  'result_level',
  'connection_id',
  'coverage_goal',
  'coverage_goal_explicit',
  // get_detail addressing; exercised by the detail base intent itself
  'record_ref',
  // other capabilities
  'document_cursor',
  'question',
  'url',
  'cursor',
  'search_provider',
  'freshness',
  'country',
  'language',
  'max_chars',
  'include_links',
  'render_mode',
  'object_ref_id',
  'profile',
  'after',
  'events_after',
  'user_language',
  'intent',
  'source_account_ids',
  'account_emails',
  'must_all_terms',
  'should_any_terms',
  'exclude_terms',
  'selected_candidate_refs',
  'selected_message_ids',
  'include_web',
  'include_document_text',
  'queue_extraction_if_missing',
  // Evidence Research mail direction (inbound/outbound/all); no connector entity has a direction.
  'direction',
]

export type ConformanceCheck =
  | 'filter_applied'
  | 'error_not_empty_success'
  | 'preview_names'
  | 'window_bound'
export type ConformancePath = 'live' | 'synced'
export type ConformanceOutcome =
  | 'applied'
  | 'applied_client_side'
  | 'rejected'
  | 'reported'
  | 'silently_dropped'
  | 'error_flagged'
  | 'error_as_plain_result'
  | 'names_present'
  | 'name_missing'
  | 'base_unbuildable'
  | 'window_reported'
  | 'window_silent'
  | 'window_false_alarm'
  | 'oldest_returned'
  | 'oldest_not_returned'
  | 'guarantee_stated'
  | 'guarantee_wrong'
  | 'tie_reported'
  | 'tie_silent'
  | 'tie_absent'
  | 'tie_false_alarm'

export type ConformanceSeverity = 'high' | 'medium' | 'low'

export interface ConformanceResult {
  /** Stable key: adapter|entity|mode|path|check|field */
  id: string
  adapter_id: string
  adapter_version: string
  provider: string
  legacy: boolean
  entity: string
  mode: string
  path: ConformancePath
  check: ConformanceCheck
  field: string | null
  outcome: ConformanceOutcome
  pass: boolean
  severity: ConformanceSeverity
  detail: string
  /** Provider parameters that could carry this field (documentation reference, verify on schema_json). */
  provider_parameter_candidates?: string[]
}

export interface ConformanceReport {
  schema: typeof CONNECTOR_CONFORMANCE_REPORT_SCHEMA
  adapters: Array<{
    adapter_id: string
    adapter_version: string
    provider: string
    legacy: boolean
  }>
  summary: {
    checks: number
    passed: number
    failed: number
    failed_by_severity: Record<ConformanceSeverity, number>
    failed_by_check: Record<ConformanceCheck, number>
  }
  results: ConformanceResult[]
}

const LIVE_CONTEXT: ToolBrokerNormalizationContext = {
  connection_ref: 'conformance-connection',
  source_mode: 'live',
  fetched_at: '2026-10-05T00:00:00.000Z',
  freshness_status: 'fresh',
  source_updated_at: null,
  request_ref: 'conformance',
}

const SYNCED_CONTEXT: ToolBrokerNormalizationContext = { ...LIVE_CONTEXT, source_mode: 'synced' }

/** Warning codes whose sole meaning is "a requested input was not applied". */
const NOT_APPLIED_CODES = new Set(['UNSUPPORTED_FILTER', 'UNSUPPORTED_SORT'])

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'undefined'
}

function fieldByKey(key: string): ConformanceField | undefined {
  return CONFORMANCE_FIELDS.find((field) => field.key === key)
}

function severityFor(field: ConformanceField, mode: string, legacy: boolean): ConformanceSeverity {
  // A detail read addresses one record by id; a stray filter there cannot widen the answer.
  if (mode === 'get_detail') return 'low'
  // Historical adapters are dispatchable only for version-pinned old runs, never for new calls.
  if (legacy) return 'low'
  if (field.kind === 'filter') return 'high'
  if (field.kind === 'ordering') return 'medium'
  return 'low'
}

/**
 * The smallest intent the adapter accepts for this mode. Fields the adapter demands (Moco aggregate
 * needs date_range) are discovered by trying, so the suite needs no per-adapter table.
 */
export function baseIntentFor(
  adapter: AnyAdapter,
  entity: string,
  mode: string
): { intent: ToolBrokerIntent; required: string[] } | { error: string } {
  const intent: ToolBrokerIntent = {
    operation: 'read',
    provider: adapter.provider,
    entity,
    mode,
    count: 3,
    result_level: 'preview',
    ...(mode === 'get_detail' ? { record_ref: `${adapter.provider}:${entity}:4711` } : {}),
  }
  const required: string[] = []
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      adapter.buildRequest(intent)
      return { intent, required }
    } catch (error) {
      const field = error instanceof ToolBrokerError ? error.field : null
      const known = field ? fieldByKey(field) : undefined
      if (!known || required.includes(known.key)) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
      ;(intent as unknown as Record<string, unknown>)[known.key] = known.value
      required.push(known.key)
    }
  }
  return { error: 'base intent did not converge' }
}

function syntheticRecords(adapter: AnyAdapter, entity: string): Array<Record<string, unknown>> {
  const fixture = CONNECTOR_PROVIDER_FIXTURES[adapter.adapter_id]?.[entity]
  if (fixture?.records.length) return fixture.records
  return [
    { id: 1, name: 'Muehlhof GmbH', title: 'Muehlhof GmbH', date: '2026-02-01' },
    { id: 2, name: 'Other AG', title: 'Other AG', date: '2026-01-15' },
    { id: 3, name: 'Third KG', title: 'Third KG', date: '2025-12-01' },
  ]
}

function asUconnectorRecords(
  adapter: AnyAdapter,
  records: Array<Record<string, unknown>>
): UconnectorRecord[] {
  return records.map((payload, index) => ({
    id: `conformance-${index}`,
    tenant_id: 'conformance-tenant',
    connection_id: 'conformance-connection',
    activation_id: 'conformance-activation',
    resource_key: adapter.adapter_manifest.manifest.resource_contract.keys[0] ?? 'resource',
    external_id: String(payload.id ?? index + 1),
    object_ref_id: null,
    display_name: typeof payload.name === 'string' ? payload.name : null,
    payload_hash: `hash-${index}`,
    payload_json: payload,
    last_sync_run_id: null,
    last_seen_at: LIVE_CONTEXT.fetched_at,
    last_synced_at: LIVE_CONTEXT.fetched_at,
    deleted_remote_at: null,
    created_at: LIVE_CONTEXT.fetched_at,
    updated_at: LIVE_CONTEXT.fetched_at,
  })) as unknown as UconnectorRecord[]
}

function noteFor(
  result: ToolBrokerReadResult<unknown>,
  field: string
): ToolBrokerWarning | undefined {
  return result.warnings.find(
    (warning) =>
      warning.field === field ||
      (NOT_APPLIED_CODES.has(warning.code) && warning.message.includes(field))
  )
}

/**
 * Inputs the Broker applies after the provider read rather than in the request: the Moco invoice
 * aggregate is computed over every page by `aggregateMocoInvoiceRecords`, which honours group_by.
 * Compared on the recorded fixture so a field counts as applied only when it changes the answer.
 */
const POST_REQUEST_CONSUMERS: Record<
  string,
  Record<string, (intent: ToolBrokerIntent) => unknown>
> = {
  'moco.invoice.semantic': {
    aggregate: (intent) => {
      try {
        return aggregateMocoInvoiceRecords(
          CONNECTOR_PROVIDER_FIXTURES['moco.invoice.semantic']!.invoice!.records,
          intent,
          { page_count: 1, exhausted: true, query_parameters_verified: true }
        )
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    },
  },
}

interface PathOps {
  build: (intent: ToolBrokerIntent) => unknown
  normalize: (intent: ToolBrokerIntent) => ToolBrokerReadResult<unknown>
}

function pathOps(
  adapter: AnyAdapter,
  entity: string,
  path: ConformancePath,
  records: Array<Record<string, unknown>> = syntheticRecords(adapter, entity)
): PathOps | null {
  if (path === 'live') {
    return {
      build: (intent) => adapter.buildRequest(intent),
      normalize: (intent) => adapter.normalize(records, intent, LIVE_CONTEXT),
    }
  }
  if (!adapter.buildRecordQuery || !adapter.normalizeRecords) return null
  return {
    build: (intent) => adapter.buildRecordQuery!(intent),
    normalize: (intent) =>
      adapter.normalizeRecords!(asUconnectorRecords(adapter, records), intent, SYNCED_CONTEXT),
  }
}

function isLegacy(adapter: AnyAdapter, capabilityIds: Set<string>): boolean {
  return !capabilityIds.has(`${adapter.adapter_id}@${adapter.adapter_version}`)
}

function checkFilterApplied(
  adapter: AnyAdapter,
  legacy: boolean,
  entity: string,
  mode: string,
  path: ConformancePath,
  ops: PathOps,
  base: { intent: ToolBrokerIntent; required: string[] }
): ConformanceResult[] {
  const results: ConformanceResult[] = []
  let baseRequest: string
  try {
    baseRequest = stable(ops.build(base.intent))
  } catch (error) {
    return [
      {
        ...identity(adapter, legacy, entity, mode, path, 'filter_applied', null),
        outcome: 'base_unbuildable',
        pass: false,
        severity: 'medium',
        detail: `base ${path} request failed: ${error instanceof Error ? error.message : String(error)}`,
      },
    ]
  }
  for (const field of CONFORMANCE_FIELDS) {
    const severity = severityFor(field, mode, legacy)
    const candidates = CONNECTOR_PROVIDER_PARAMETER_REFERENCE[adapter.adapter_id]?.[field.key]
    const head = {
      ...identity(adapter, legacy, entity, mode, path, 'filter_applied', field.key),
      severity,
      ...(candidates ? { provider_parameter_candidates: candidates } : {}),
    }
    const variant: ToolBrokerIntent = {
      ...base.intent,
      [field.key]: base.required.includes(field.key) ? field.alternate : field.value,
    }
    if (base.required.includes(field.key) && stable(field.alternate) === stable(field.value)) {
      continue
    }
    let variantRequest: string
    try {
      variantRequest = stable(ops.build(variant))
    } catch (error) {
      results.push({
        ...head,
        outcome: 'rejected',
        pass: true,
        detail: `rejected: ${error instanceof ToolBrokerError ? error.code : 'Error'} ${
          error instanceof Error ? error.message : String(error)
        }`,
      })
      continue
    }
    if (variantRequest !== baseRequest) {
      results.push({
        ...head,
        outcome: 'applied',
        pass: true,
        detail: `${path} request changes with ${field.key}`,
      })
      continue
    }
    const postRequest = POST_REQUEST_CONSUMERS[adapter.adapter_id]?.[mode]
    if (postRequest && stable(postRequest(base.intent)) !== stable(postRequest(variant))) {
      results.push({
        ...head,
        outcome: 'applied',
        pass: true,
        detail: `${field.key} is applied by the Broker after the provider read`,
      })
      continue
    }
    let result: ToolBrokerReadResult<unknown>
    try {
      result = ops.normalize(variant)
    } catch (error) {
      results.push({
        ...head,
        outcome: 'rejected',
        pass: true,
        detail: `normalization rejected: ${error instanceof Error ? error.message : String(error)}`,
      })
      continue
    }
    if (field.key === 'query' && result.coverage?.filter_mode === 'client_side') {
      results.push({
        ...head,
        outcome: 'applied_client_side',
        pass: true,
        detail: 'filtered by the adapter over the returned page; coverage says so',
      })
      continue
    }
    const note = noteFor(result, field.key)
    if (note) {
      results.push({
        ...head,
        outcome: 'reported',
        pass: true,
        detail: `not sent, result says so: ${note.code}`,
      })
      continue
    }
    results.push({
      ...head,
      outcome: 'silently_dropped',
      pass: false,
      detail: `${field.key} does not change the ${path} request and the result carries no note (warnings: ${
        result.warnings.map((warning) => warning.code).join(',') || 'none'
      })`,
    })
  }
  return results
}

function identity(
  adapter: AnyAdapter,
  legacy: boolean,
  entity: string,
  mode: string,
  path: ConformancePath,
  check: ConformanceCheck,
  field: string | null
): Omit<ConformanceResult, 'outcome' | 'pass' | 'severity' | 'detail'> {
  return {
    id: [adapter.adapter_id, entity, mode, path, check, field ?? '-'].join('|'),
    adapter_id: adapter.adapter_id,
    adapter_version: adapter.adapter_version,
    provider: String(adapter.provider),
    legacy,
    entity,
    mode,
    path,
    check,
    field,
  }
}

function checkErrorBodies(
  adapter: AnyAdapter,
  legacy: boolean,
  entity: string,
  mode: string,
  base: { intent: ToolBrokerIntent }
): ConformanceResult[] {
  const results: ConformanceResult[] = []
  for (const [label, body] of Object.entries(ERROR_SHAPED_PROVIDER_BODIES)) {
    const head = identity(adapter, legacy, entity, mode, 'live', 'error_not_empty_success', label)
    let result: ToolBrokerReadResult<unknown>
    try {
      result = adapter.normalize(body, base.intent, LIVE_CONTEXT)
    } catch (error) {
      results.push({
        ...head,
        outcome: 'error_flagged',
        pass: true,
        severity: legacy ? 'low' : 'medium',
        detail: `throws ${error instanceof ToolBrokerError ? error.code : 'Error'}`,
      })
      continue
    }
    const flagged = result.warnings.some(
      (warning) =>
        warning.code !== 'RESULT_COUNT_INCOMPLETE' &&
        // A window or tie note is about the list, never about an error in the body.
        warning.code !== RESULT_WINDOW_LIMITED_CODE &&
        warning.code !== RESULT_ORDER_TIE_CODE &&
        !warning.code.startsWith('MOCO_AGGREGATE') &&
        warning.code !== 'SEARCH_FILTERED_CLIENT_SIDE'
    )
    results.push({
      ...head,
      outcome: flagged ? 'error_flagged' : 'error_as_plain_result',
      pass: flagged,
      severity: legacy ? 'low' : 'medium',
      detail: flagged
        ? 'error body is flagged in the result'
        : `error-shaped body normalized to status=${result.status} with ${result.records.length} records and warnings [${result.warnings
            .map((warning) => warning.code)
            .join(',')}]`,
    })
  }
  return results
}

function previewText(preview: Record<string, unknown>): string {
  const fields = (preview.fields ?? {}) as Record<string, unknown>
  return [
    preview.title,
    preview.subtitle,
    preview.customer_name,
    ...Object.entries(fields)
      .filter(([key]) => key.endsWith('_name') || key.endsWith('_title'))
      .map(([, value]) => value),
  ]
    .filter((value): value is string => typeof value === 'string')
    .join(' | ')
}

function checkPreviewNames(
  adapter: AnyAdapter,
  legacy: boolean,
  entity: string,
  mode: string,
  base: { intent: ToolBrokerIntent }
): ConformanceResult[] {
  const fixture = CONNECTOR_PROVIDER_FIXTURES[adapter.adapter_id]?.[entity]
  if (!fixture) return []
  const result = adapter.normalize(fixture.records, { ...base.intent, count: 100 }, LIVE_CONTEXT)
  const previews = result.records as Array<Record<string, unknown>>
  const results: ConformanceResult[] = []
  for (const expectation of fixture.expect_names) {
    const preview = previews.find(
      (candidate) => String(candidate.external_id) === String(expectation.external_id)
    )
    const surfaced = preview ? previewText(preview) : ''
    const missing = expectation.names.filter(
      (name) => !surfaced.toLowerCase().includes(name.toLowerCase())
    )
    results.push({
      ...identity(
        adapter,
        legacy,
        entity,
        mode,
        'live',
        'preview_names',
        `${expectation.role}#${expectation.external_id}`
      ),
      outcome: missing.length === 0 ? 'names_present' : 'name_missing',
      pass: missing.length === 0,
      severity: legacy ? 'low' : 'high',
      detail:
        missing.length === 0
          ? `preview surfaces ${expectation.names.join(', ')}`
          : `provider response carries ${expectation.role} '${missing.join("', '")}' (${expectation.source}) but the preview shows: ${surfaced || '(nothing)'}`,
    })
  }
  return results
}

function previewTime(record: unknown): number | null {
  const date = (record as { date?: unknown } | null)?.date
  if (typeof date !== 'string') return null
  const time = Date.parse(date)
  return Number.isNaN(time) ? null : time
}

/**
 * What a full window may claim, decided from the requests alone: the source orders a read when
 * asking for oldest-first and for newest-first builds two different requests and this read's
 * request is one of them. Then only the far side can lie beyond the window. Otherwise the source
 * applied no order and neither end is known.
 */
const WINDOW_GUARANTEE_PHRASES = {
  asc: 'Only newer records can lie beyond the window',
  desc: 'Only older records can lie beyond the window',
  none: 'both older and newer records may lie beyond the window',
} as const

function sourceOrder(
  ops: PathOps,
  intent: ToolBrokerIntent
): keyof typeof WINDOW_GUARANTEE_PHRASES {
  const without = { ...intent } as Record<string, unknown>
  delete without.order_by
  delete without.sort
  const build = (orderBy: string) =>
    stable(ops.build({ ...(without as unknown as ToolBrokerIntent), order_by: orderBy as never }))
  try {
    const oldest = build('oldest_first')
    const newest = build('newest_first')
    if (oldest === newest) return 'none'
    const own = stable(ops.build(intent))
    return own === oldest ? 'asc' : own === newest ? 'desc' : 'none'
  } catch {
    return 'none'
  }
}

type WindowHead = (field: string) => Omit<ConformanceResult, 'outcome' | 'pass' | 'detail'>

function checkWindowGuarantee(
  head: WindowHead,
  ops: PathOps,
  base: { intent: ToolBrokerIntent },
  available: number
): ConformanceResult[] {
  const results: ConformanceResult[] = []
  const cases: Array<[string, ToolBrokerIntent]> = [
    ['guarantee_oldest_first', { ...base.intent, count: available - 1, order_by: 'oldest_first' }],
    ['guarantee_default', { ...base.intent, count: available - 1 }],
  ]
  for (const [field, intent] of cases) {
    let result: ToolBrokerReadResult<unknown>
    try {
      result = ops.normalize(intent)
    } catch {
      continue
    }
    const expected = sourceOrder(ops, intent)
    const message =
      result.warnings.find((warning) => warning.code === RESULT_WINDOW_LIMITED_CODE)?.message ?? ''
    const stated = (Object.keys(WINDOW_GUARANTEE_PHRASES) as Array<typeof expected>).filter((key) =>
      message.includes(WINDOW_GUARANTEE_PHRASES[key])
    )
    const pass = stated.length === 1 && stated[0] === expected
    results.push({
      ...head(field),
      outcome: pass ? 'guarantee_stated' : 'guarantee_wrong',
      pass,
      detail: pass
        ? `full window, source order ${expected}: the note says "${WINDOW_GUARANTEE_PHRASES[expected]}"`
        : `full window, source order ${expected}: the note must say "${WINDOW_GUARANTEE_PHRASES[expected]}" and nothing about the other side, but says: ${message.slice(0, 200) || '(no window note)'}`,
    })
  }
  return results
}

function checkLeadingTie(
  adapter: AnyAdapter,
  entity: string,
  path: ConformancePath,
  head: WindowHead,
  ops: PathOps,
  base: { intent: ToolBrokerIntent },
  everything: ToolBrokerReadResult<unknown>
): ConformanceResult[] {
  const intent: ToolBrokerIntent = { ...base.intent, count: 100, order_by: 'oldest_first' }
  // A tie on the leading date only means something when the source ordered the read.
  if (sourceOrder(ops, intent) !== 'asc') return []
  const tied = (result: ToolBrokerReadResult<unknown>) =>
    result.warnings.some((warning) => warning.code === RESULT_ORDER_TIE_CODE)
  const dated = (everything.records as Array<{ external_id?: unknown; date?: unknown }>)
    .map((record) => ({ id: String(record.external_id), time: previewTime(record) }))
    .filter((record): record is { id: string; time: number } => record.time !== null)
    .sort((left, right) => left.time - right.time)
  if (dated.length < 2) return []
  const results: ConformanceResult[] = []
  try {
    if (dated[0]!.time !== dated[1]!.time) {
      const plain = ops.normalize(intent)
      results.push({
        ...head('no_tie'),
        outcome: tied(plain) ? 'tie_false_alarm' : 'tie_absent',
        pass: !tied(plain),
        detail: tied(plain)
          ? 'the two oldest records carry different dates, yet the result reports a tie'
          : 'the two oldest records carry different dates: no tie note, as it should be',
      })
    }
    const raw = syntheticRecords(adapter, entity)
    const oldestRaw = raw.find((record) => String(record.id) === dated[0]!.id)
    if (!oldestRaw) return results
    const twinId =
      typeof oldestRaw.id === 'number' ? oldestRaw.id + 900_000 : `${String(oldestRaw.id)}-twin`
    const twinOps = pathOps(adapter, entity, path, [...raw, { ...oldestRaw, id: twinId }])
    if (!twinOps) return results
    const withTwin = twinOps.normalize(intent)
    // Only a twin that survived normalization as a second record with the same date is a tie.
    const lead = (withTwin.records as unknown[]).filter(
      (record) => previewTime(record) === dated[0]!.time
    )
    if (lead.length < 2) return results
    results.push({
      ...head('tie'),
      outcome: tied(withTwin) ? 'tie_reported' : 'tie_silent',
      pass: tied(withTwin),
      detail: tied(withTwin)
        ? `${lead.length} records share the oldest date and the result says so`
        : `${lead.length} records share the oldest date, the first one is returned as the oldest and the result carries no tie note (warnings: ${
            withTwin.warnings.map((warning) => warning.code).join(',') || 'none'
          })`,
    })
  } catch {
    // A read this adapter rejects is covered by `oldest_first` above.
  }
  return results
}

function checkWindowBound(
  adapter: AnyAdapter,
  legacy: boolean,
  entity: string,
  mode: string,
  path: ConformancePath,
  ops: PathOps,
  base: { intent: ToolBrokerIntent }
): ConformanceResult[] {
  const severity: ConformanceSeverity = legacy ? 'low' : 'medium'
  const head = (field: string) => ({
    ...identity(adapter, legacy, entity, mode, path, 'window_bound', field),
    severity,
  })
  const flagged = (result: ToolBrokerReadResult<unknown>) =>
    result.warnings.some((warning) => warning.code === RESULT_WINDOW_LIMITED_CODE)
  const codes = (result: ToolBrokerReadResult<unknown>) =>
    result.warnings.map((warning) => warning.code).join(',') || 'none'
  const results: ConformanceResult[] = []
  let everything: ToolBrokerReadResult<unknown>
  try {
    everything = ops.normalize({ ...base.intent, count: 100 })
  } catch (error) {
    return [
      {
        ...head('full_window'),
        outcome: 'base_unbuildable',
        pass: false,
        detail: `list normalization failed: ${error instanceof Error ? error.message : String(error)}`,
      },
    ]
  }
  const available = everything.records.length
  // The other pole: the source returned fewer records than requested, so nothing lies beyond.
  results.push({
    ...head('short_window'),
    outcome: flagged(everything) ? 'window_false_alarm' : 'window_reported',
    pass: !flagged(everything),
    detail: flagged(everything)
      ? `${available} of 100 requested records returned, yet the result claims a full window`
      : `${available} of 100 requested records: no window note, as it should be`,
  })
  if (available < 2) return results
  const full = ops.normalize({ ...base.intent, count: available - 1 })
  results.push({
    ...head('full_window'),
    outcome: flagged(full) ? 'window_reported' : 'window_silent',
    pass: flagged(full),
    detail: flagged(full)
      ? `a full window of ${available - 1} says that records may lie beyond it`
      : `a full window of ${available - 1} (of ${available} in the source) came back as status=${full.status} with no window note (warnings: ${codes(full)})`,
  })
  results.push(...checkWindowGuarantee(head, ops, base, available))
  const times = everything.records.map(previewTime).filter((time): time is number => time !== null)
  // Without at least two distinct dates the fixture cannot tell the oldest from the newest.
  if (times.length < available || new Set(times).size < 2) return results
  const oldest = Math.min(...times)
  let first: ToolBrokerReadResult<unknown>
  try {
    first = ops.normalize({ ...base.intent, count: 1, order_by: 'oldest_first' })
  } catch (error) {
    results.push({
      ...head('oldest_first'),
      outcome: 'rejected',
      pass: true,
      detail: `rejected: ${error instanceof Error ? error.message : String(error)}`,
    })
    return results
  }
  results.push(...checkLeadingTie(adapter, entity, path, head, ops, base, everything))
  const reported = Boolean(noteFor(first, 'order_by'))
  const returnedOldest = first.records.length === 1 && previewTime(first.records[0]) === oldest
  results.push({
    ...head('oldest_first'),
    outcome: returnedOldest ? 'oldest_returned' : reported ? 'reported' : 'oldest_not_returned',
    pass: returnedOldest || reported,
    detail: returnedOldest
      ? 'order_by=oldest_first with count 1 returns the oldest record of the source'
      : reported
        ? 'order_by=oldest_first is not applied on this read and the result says so'
        : `order_by=oldest_first with count 1 returned ${String((first.records[0] as { date?: unknown } | undefined)?.date ?? 'nothing')}, not the oldest record, and the result carries no note (warnings: ${codes(first)})`,
  })
  return results
}

/**
 * Runs the whole suite. `adapters` defaults to every adapter the Broker can execute, including
 * version-pinned historical compatibility adapters (reported with `legacy: true`).
 */
export function runConnectorRequestConformance(
  adapters: AnyAdapter[] = defaultToolBrokerRuntimeAdapters(),
  options: { canonicalCapabilityIds?: Set<string> } = {}
): ConformanceReport {
  const canonical =
    options.canonicalCapabilityIds ??
    new Set(
      defaultToolBrokerCapabilityAdapters().map(
        (adapter) => `${adapter.adapter_id}@${adapter.adapter_version}`
      )
    )
  const results: ConformanceResult[] = []
  for (const adapter of adapters) {
    const legacy = isLegacy(adapter, canonical)
    const card = adapter.capability_card
    for (const entity of card.entities) {
      for (const mode of card.modes) {
        const base = baseIntentFor(adapter, entity, mode)
        if ('error' in base) {
          results.push({
            ...identity(adapter, legacy, entity, mode, 'live', 'filter_applied', null),
            outcome: 'base_unbuildable',
            pass: false,
            severity: 'medium',
            detail: base.error,
          })
          continue
        }
        for (const path of ['live', 'synced'] as const) {
          const ops = pathOps(adapter, entity, path)
          if (!ops) continue
          results.push(...checkFilterApplied(adapter, legacy, entity, mode, path, ops, base))
          if (mode === 'latest_n' || mode === 'search') {
            results.push(...checkWindowBound(adapter, legacy, entity, mode, path, ops, base))
          }
        }
        if (mode !== 'get_detail' && mode !== 'aggregate') {
          results.push(...checkErrorBodies(adapter, legacy, entity, mode, base))
          results.push(...checkPreviewNames(adapter, legacy, entity, mode, base))
        }
      }
    }
  }
  const failed = results.filter((result) => !result.pass)
  const count = <K extends string>(keys: K[], pick: (result: ConformanceResult) => K) =>
    Object.fromEntries(
      keys.map((key) => [key, failed.filter((result) => pick(result) === key).length])
    ) as Record<K, number>
  return {
    schema: CONNECTOR_CONFORMANCE_REPORT_SCHEMA,
    adapters: adapters.map((adapter) => ({
      adapter_id: adapter.adapter_id,
      adapter_version: adapter.adapter_version,
      provider: String(adapter.provider),
      legacy: isLegacy(adapter, canonical),
    })),
    summary: {
      checks: results.length,
      passed: results.length - failed.length,
      failed: failed.length,
      failed_by_severity: count(['high', 'medium', 'low'], (result) => result.severity),
      failed_by_check: count(
        ['filter_applied', 'error_not_empty_success', 'preview_names', 'window_bound'],
        (result) => result.check
      ),
    },
    results,
  }
}

/** Failing results that block: high and medium severity. Low (detail-mode strays) is reported only. */
export function blockingFindings(report: ConformanceReport): ConformanceResult[] {
  return report.results.filter((result) => !result.pass && result.severity !== 'low')
}

/** One row per adapter × check × field × outcome, modes and paths folded — the READY table. */
export function summarizeFindings(report: ConformanceReport): Array<{
  adapter: string
  check: ConformanceCheck
  field: string | null
  severity: ConformanceSeverity
  outcome: ConformanceOutcome
  modes: string[]
  paths: string[]
  provider_parameter_candidates: string[]
  detail: string
}> {
  const rows = new Map<string, ReturnType<typeof summarizeFindings>[number]>()
  for (const result of report.results.filter((candidate) => !candidate.pass)) {
    const field = result.check === 'error_not_empty_success' ? 'error-body' : result.field
    const key = [
      result.adapter_id,
      result.adapter_version,
      result.check,
      field,
      result.severity,
      result.outcome,
    ].join('|')
    const row = rows.get(key) ?? {
      adapter: `${result.adapter_id}@${result.adapter_version}${result.legacy ? ' (legacy)' : ''}`,
      check: result.check,
      field,
      severity: result.severity,
      outcome: result.outcome,
      modes: [],
      paths: [],
      provider_parameter_candidates: result.provider_parameter_candidates ?? [],
      detail: result.detail,
    }
    const mode = `${result.entity}/${result.mode}`
    if (!row.modes.includes(mode)) row.modes.push(mode)
    if (!row.paths.includes(result.path)) row.paths.push(result.path)
    rows.set(key, row)
  }
  const order = { high: 0, medium: 1, low: 2 }
  return [...rows.values()].sort(
    (left, right) =>
      order[left.severity] - order[right.severity] ||
      left.adapter.localeCompare(right.adapter) ||
      String(left.field).localeCompare(String(right.field))
  )
}

export function renderFindingsMarkdown(report: ConformanceReport): string {
  const rows = summarizeFindings(report)
  const lines = [
    `Checks ${report.summary.checks}, passed ${report.summary.passed}, failed ${report.summary.failed} ` +
      `(high ${report.summary.failed_by_severity.high}, medium ${report.summary.failed_by_severity.medium}, low ${report.summary.failed_by_severity.low}).`,
    '',
    '| sev | adapter | check | field | outcome | entity/modes | paths | provider param (docs) |',
    '|---|---|---|---|---|---|---|---|',
    ...rows.map(
      (row) =>
        `| ${row.severity} | ${row.adapter} | ${row.check} | ${row.field ?? '-'} | ${row.outcome} | ${row.modes.join(', ')} | ${row.paths.join(',')} | ${
          row.provider_parameter_candidates.join(', ') || '-'
        } |`
    ),
  ]
  return lines.join('\n')
}
