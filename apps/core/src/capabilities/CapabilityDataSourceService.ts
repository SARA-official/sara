import { listCapabilityEmailPage } from '../db/repositories/emailMessage'
import { countCapabilityEmailRows } from '../db/repositories/emailMessage'
import { sql, type Kysely, type RawBuilder, type Selectable } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import type { CapabilityDataPlan, CapabilityRetrievalEvidence, CapabilitySpec } from './types'
import { sanitizeJsonString, sha256 } from './utils'

const EMAIL_DATA_SOURCE_KEYS = new Set(['email', 'emails', 'email_message', 'email_messages'])
const DEFAULT_EMAIL_SCAN_PAGE_SIZE = 1000
const DEFAULT_EMAIL_SCAN_MAX_ROWS = 10000
const MAX_EMAIL_SCAN_MAX_ROWS = 50000
const BODY_PREVIEW_LIMIT = 900
const NEWSLETTER_SIGNAL_TERMS = [
  'list-unsubscribe',
  'list-id',
  'unsubscribe',
  'abmelden',
  'abbestellen',
  'newsletter',
  'digest',
  'mailing list',
  'manage preferences',
]
const LOW_VALUE_EMAIL_SIGNAL_TERMS = new Set([
  'a',
  'all',
  'and',
  'addresses',
  'build',
  'email',
  'emails',
  'find',
  'finds',
  'from',
  'in',
  'me',
  'my',
  'once',
  'only',
  'read',
  'sender',
  'senders',
  'that',
  'the',
  'them',
  'tells',
  'tool',
  'which',
  'with',
])

type EmailMessageRow = Pick<
  Selectable<Database['email_message']>,
  | 'id'
  | 'thread_id'
  | 'source_provider'
  | 'source_account_id'
  | 'source_object_id'
  | 'provider_message_id'
  | 'provider_thread_id'
  | 'internet_message_id'
  | 'message_id_header'
  | 'from_addr'
  | 'from_email_norm'
  | 'from_name'
  | 'subject'
  | 'subject_raw'
  | 'subject_normalized'
  | 'snippet'
  | 'body_text'
  | 'body_clean_text'
  | 'sent_at'
  | 'received_at'
  | 'direction'
  | 'raw_headers'
>

export interface CapabilityRealEmailSourceProvenance {
  source: 'tenant_email_message'
  table: 'email_message'
  source_row_count: number
  matched_row_count: number
  analyzed_row_count: number
  page_size: number
  max_rows: number
  has_more: boolean
  coverage_status: 'complete' | 'partial' | 'empty'
  retrieved_at: string
  sample_strategy: 'data_plan_predicate_scan'
  query_strategy: string
  query_hash: string
  tenant_scoped: true
  /** Every scan is restricted to one user's own mailbox rows (`email_message.user_id`). */
  owner_user_scoped: true
  /** Whose mailbox was read. */
  owner_user_id: string
  /** The demand's requesting user, when a Labs holder ran the build on their own mailbox. */
  demand_user_id?: string | null
  synthetic_fixture: false
  fields: string[]
  signal_terms: string[]
  warnings: string[]
}

/** Typed refusal: email hydration never runs without the user whose mailbox rows it may read. */
export class CapabilityDataSourceError extends Error {
  constructor(
    public readonly code: 'EMAIL_SOURCE_OWNER_REQUIRED',
    message: string
  ) {
    super(message)
    this.name = 'CapabilityDataSourceError'
  }
}

export interface CapabilityHydratedInput {
  inputPayload: Record<string, unknown>
  provenance: CapabilityRealEmailSourceProvenance | null
  hydrated: boolean
}

function recordFrom(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)).filter(Boolean) : []
}

function requiredSources(value: { required_data_sources?: unknown }): string[] {
  return stringArray(value.required_data_sources).map((item) => item.toLowerCase())
}

export function capabilityRequiresEmailSource(value: {
  required_data_sources?: unknown
  execution_policy?: unknown
}): boolean {
  const sources = requiredSources(value)
  if (sources.some((source) => EMAIL_DATA_SOURCE_KEYS.has(source))) return true
  const policy = recordFrom(value.execution_policy)
  return policy.capability_template === 'email_newsletter_discovery_v1'
}

function hasNonEmptyItems(input: Record<string, unknown>): boolean {
  return Array.isArray(input.items) && input.items.length > 0
}

function boolFrom(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    if (value.toLowerCase() === 'true') return true
    if (value.toLowerCase() === 'false') return false
  }
  return null
}

function numberInRange(value: unknown, fallback: number, min: number, max: number): number {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(Math.floor(number), max))
}

function emailScanMaxRows(input: Record<string, unknown>, fallback: number): number {
  const realData = recordFrom(input.real_data)
  const source = recordFrom(input.source)
  const raw =
    input.limit ??
    input.max_items ??
    realData.limit ??
    realData.max_items ??
    source.limit ??
    fallback
  return numberInRange(raw, fallback, 1, MAX_EMAIL_SCAN_MAX_ROWS)
}

function shouldHydrateInput(input: Record<string, unknown>, force: boolean): boolean {
  const realData = recordFrom(input.real_data)
  const explicit =
    boolFrom(input.use_real_email_data) ??
    boolFrom(realData.enabled) ??
    boolFrom(realData.use_real_email_data)
  if (explicit === false) return false
  if (force || explicit === true) return true
  return !hasNonEmptyItems(input)
}

function headerPairs(rawHeaders: unknown): Array<[string, string]> {
  if (!rawHeaders) return []
  if (Array.isArray(rawHeaders)) {
    return rawHeaders.flatMap((item): Array<[string, string]> => {
      if (Array.isArray(item) && item.length >= 2) {
        return [[String(item[0]), String(item[1] ?? '')]]
      }
      const record = recordFrom(item)
      const name = record.name ?? record.key ?? record.header
      const value = record.value ?? record.values
      return name ? [[String(name), String(value ?? '')]] : []
    })
  }
  const record = recordFrom(rawHeaders)
  return Object.entries(record).map(([key, value]) => [key, String(value ?? '')])
}

function compactHeaders(rawHeaders: unknown): Record<string, string> {
  const keep = new Map<string, string>()
  const allowed = new Set([
    'list-unsubscribe',
    'list-id',
    'precedence',
    'auto-submitted',
    'x-auto-response-suppress',
  ])
  for (const [key, value] of headerPairs(rawHeaders)) {
    const normalized = key.toLowerCase()
    if (!allowed.has(normalized)) continue
    keep.set(
      normalized === 'list-unsubscribe'
        ? 'List-Unsubscribe'
        : normalized === 'list-id'
          ? 'List-ID'
          : key,
      value.slice(0, 1000)
    )
  }
  return Object.fromEntries(keep)
}

function headerValue(rawHeaders: unknown, names: string[]): string | null {
  const wanted = new Set(names.map((name) => name.toLowerCase()))
  for (const [key, value] of headerPairs(rawHeaders)) {
    if (wanted.has(key.toLowerCase()) && value.trim()) return value.slice(0, 1000)
  }
  return null
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : String(value)
}

function unique(values: string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)))
}

function normalizedTerm(value: string): string {
  return value.toLowerCase().replace(/[%_]/g, '').trim()
}

function dataPlanIsNewsletterDiscovery(dataPlan: CapabilityDataPlan): boolean {
  const output = recordFrom(dataPlan.output)
  const terms = unique([
    ...dataPlan.locale_terms,
    ...dataPlan.signals.flatMap((signal) => signal.terms),
  ])
    .map(normalizedTerm)
    .join(' ')
  return (
    output.array_key === 'newsletter_candidates' ||
    output.unique_key === 'sender_key' ||
    terms.includes('newsletter') ||
    terms.includes('unsubscribe') ||
    terms.includes('list-unsubscribe')
  )
}

function signalTermsFromPlan(dataPlan: CapabilityDataPlan): string[] {
  const terms = unique([
    ...dataPlan.locale_terms,
    ...dataPlan.signals.flatMap((signal) => signal.terms),
  ])
    .map(normalizedTerm)
    .filter((term) => term.length >= 3 && !LOW_VALUE_EMAIL_SIGNAL_TERMS.has(term))

  if (dataPlanIsNewsletterDiscovery(dataPlan)) {
    return NEWSLETTER_SIGNAL_TERMS
  }

  return terms.slice(0, 12)
}

function fallbackEmailDataPlan(input: {
  rawRequest: string
  requiredDataSources: string[]
  executionPolicy: Record<string, unknown>
}): CapabilityDataPlan {
  const newsletter = input.executionPolicy.capability_template === 'email_newsletter_discovery_v1'
  const requestTerms = unique(
    input.rawRequest
      .toLowerCase()
      .split(/[^a-z0-9äöüß-]+/i)
      .filter((term) => term.length >= 3)
  )
  const terms = newsletter
    ? unique([
        'list-unsubscribe',
        'list-id',
        'unsubscribe',
        'abmelden',
        'abbestellen',
        'newsletter',
        'digest',
        'mailing list',
        'manage preferences',
        ...requestTerms.filter(
          (term) => term.includes('newsletter') || term.includes('unsubscribe')
        ),
      ])
    : requestTerms
  const pageSize = numberInRange(
    input.executionPolicy.data_plan_page_size,
    DEFAULT_EMAIL_SCAN_PAGE_SIZE,
    100,
    2000
  )
  const maxRows = numberInRange(
    input.executionPolicy.data_plan_max_rows,
    DEFAULT_EMAIL_SCAN_MAX_ROWS,
    pageSize,
    MAX_EMAIL_SCAN_MAX_ROWS
  )

  return {
    version: '2026-05-13.v1',
    purpose: `Tenant-scoped read-only email discovery for: ${input.rawRequest}`,
    source: 'email_message',
    source_tables: ['email_message'],
    mode: 'predicate_scan',
    fields: [
      'id',
      'thread_id',
      'source_provider',
      'source_account_id',
      'source_object_id',
      'provider_message_id',
      'provider_thread_id',
      'internet_message_id',
      'message_id_header',
      'from_email_norm',
      'from_name',
      'subject',
      'subject_raw',
      'subject_normalized',
      'snippet',
      'body_text',
      'body_clean_text',
      'raw_headers',
      'received_at',
      'direction',
    ],
    signals: [
      { kind: 'header', fields: ['raw_headers'], terms, weight: 1 },
      {
        kind: 'text',
        fields: [
          'subject',
          'subject_raw',
          'subject_normalized',
          'snippet',
          'body_text',
          'body_clean_text',
        ],
        terms,
        weight: 0.8,
      },
      {
        kind: 'sender_pattern',
        fields: ['from_email_norm', 'from_name'],
        terms,
        weight: 0.5,
      },
    ],
    locale_terms: terms,
    dedupe: newsletter
      ? { key: 'sender_key', fields: ['from_email_norm', 'list-id'] }
      : { key: 'message_id', fields: ['id'] },
    output: newsletter
      ? { array_key: 'newsletter_candidates', unique_key: 'sender_key' }
      : { array_key: 'candidates', unique_key: 'id' },
    coverage: {
      strategy: 'count_then_paginate',
      page_size: pageSize,
      max_rows: maxRows,
      promotion_requires_complete_scan: true,
    },
    safety: {
      read_only: true,
      tenant_scope_required: true,
      deleted_at_filter_required: true,
      no_mutation: true,
    },
    generated_by: {
      source: 'deterministic',
      model: null,
      error: 'fallback_data_plan_from_execution_policy',
    },
  }
}

function dataPlanFromPayload(input: {
  inputPayload: Record<string, unknown>
  spec: Pick<CapabilitySpec, 'required_data_sources' | 'execution_policy'>
}): CapabilityDataPlan {
  const payloadPlan = recordFrom(input.inputPayload.data_plan)
  const policyPlan = recordFrom(input.spec.execution_policy.data_plan)
  const source = Object.keys(payloadPlan).length > 0 ? payloadPlan : policyPlan
  if (source.version === '2026-05-13.v1' && source.source === 'email_message') {
    return source as unknown as CapabilityDataPlan
  }
  return fallbackEmailDataPlan({
    rawRequest: text(input.inputPayload.raw_request),
    requiredDataSources: input.spec.required_data_sources,
    executionPolicy: input.spec.execution_policy,
  })
}

function iso(value: Date | null): string | null {
  return value instanceof Date ? value.toISOString() : null
}

function displaySender(row: Pick<EmailMessageRow, 'from_email_norm' | 'from_name' | 'from_addr'>) {
  const email = text(row.from_email_norm).trim()
  const name = text(row.from_name).trim()
  if (email && name) return `${name} <${email}>`
  if (email) return email
  const fromAddr = row.from_addr
  if (Array.isArray(fromAddr) && fromAddr.length > 0) return text(fromAddr[0])
  if (fromAddr && typeof fromAddr === 'object') {
    const record = fromAddr as Record<string, unknown>
    return text(record.email || record.address || record.name)
  }
  return ''
}

function bodyPreview(row: Pick<EmailMessageRow, 'body_clean_text' | 'snippet' | 'body_text'>) {
  const source = text(row.body_clean_text || row.snippet || row.body_text)
  if (source.length <= BODY_PREVIEW_LIMIT) return sanitizeJsonString(source)
  const lower = source.toLowerCase()
  const signals = ['list-unsubscribe', 'unsubscribe', 'manage preferences', 'newsletter', 'digest']
  const signalIndex = signals
    .map((signal) => lower.indexOf(signal))
    .filter((index) => index >= 0)
    .sort((a, b) => a - b)[0]
  if (signalIndex == null) return sanitizeJsonString(source.slice(0, BODY_PREVIEW_LIMIT))
  const start = Math.max(0, signalIndex - 300)
  return sanitizeJsonString(source.slice(start, start + BODY_PREVIEW_LIMIT))
}

export function emailMessageToCapabilityItem(row: EmailMessageRow): Record<string, unknown> {
  const headers = compactHeaders(row.raw_headers)
  const listUnsubscribe = headerValue(row.raw_headers, ['List-Unsubscribe', 'list-unsubscribe'])
  const listId = headerValue(row.raw_headers, ['List-ID', 'list-id'])
  const sender = displaySender(row)
  return {
    id: row.id,
    message_id: row.id,
    thread_id: row.thread_id,
    source_provider: row.source_provider,
    source_account_id: row.source_account_id,
    source_object_id: row.source_object_id,
    provider_message_id: row.provider_message_id,
    provider_thread_id: row.provider_thread_id,
    internet_message_id: row.internet_message_id,
    message_id_header: row.message_id_header,
    sender,
    from: sender,
    from_email: row.from_email_norm,
    from_name: row.from_name,
    subject: row.subject_raw || row.subject || row.subject_normalized || '',
    subject_normalized: row.subject_normalized,
    snippet: row.snippet,
    body_preview: bodyPreview(row),
    headers,
    list_unsubscribe: listUnsubscribe,
    list_id: listId,
    sent_at: iso(row.sent_at),
    received_at: iso(row.received_at),
    direction: row.direction,
    source_ref: {
      type: 'email_message',
      id: row.id,
    },
  }
}

export class CapabilityDataSourceService {
  private db: Kysely<Database>

  constructor(input?: { db?: Kysely<Database> }) {
    this.db = input?.db ?? getDatabase()
  }

  async hydrateInputForSpec(input: {
    tenantId: string
    userId: string | null
    spec: Pick<CapabilitySpec, 'required_data_sources' | 'execution_policy'>
    inputPayload: Record<string, unknown>
    force?: boolean
    fallbackLimit?: number
  }): Promise<CapabilityHydratedInput> {
    if (!capabilityRequiresEmailSource(input.spec)) {
      return { inputPayload: input.inputPayload, provenance: null, hydrated: false }
    }
    return this.executeEmailDataPlan({
      tenantId: input.tenantId,
      ownerUserId: input.userId,
      dataPlan: dataPlanFromPayload({ inputPayload: input.inputPayload, spec: input.spec }),
      inputPayload: input.inputPayload,
      force: input.force ?? false,
      fallbackLimit: input.fallbackLimit ?? DEFAULT_EMAIL_SCAN_MAX_ROWS,
    })
  }

  async executeDataPlanForSpec(input: {
    tenantId: string
    userId: string | null
    demandUserId?: string | null
    spec: Pick<CapabilitySpec, 'required_data_sources' | 'execution_policy'>
    dataPlan: CapabilityDataPlan
    inputPayload: Record<string, unknown>
    force?: boolean
  }): Promise<CapabilityHydratedInput> {
    if (!capabilityRequiresEmailSource(input.spec) || input.dataPlan.source !== 'email_message') {
      return { inputPayload: input.inputPayload, provenance: null, hydrated: false }
    }
    return this.executeEmailDataPlan({
      tenantId: input.tenantId,
      ownerUserId: input.userId,
      demandUserId: input.demandUserId,
      dataPlan: input.dataPlan,
      inputPayload: input.inputPayload,
      force: input.force ?? false,
      fallbackLimit: input.dataPlan.coverage.max_rows,
    })
  }

  /** Execution-time hydration for a promoted version, scoped to the calling user's own rows. */
  async hydrateInputForVersion(input: {
    tenantId: string
    userId: string | null
    version: Pick<Database['capability_versions'], 'required_data_sources' | 'execution_policy'>
    inputPayload: Record<string, unknown>
    force?: boolean
    fallbackLimit?: number
  }): Promise<CapabilityHydratedInput> {
    if (!capabilityRequiresEmailSource(input.version)) {
      return { inputPayload: input.inputPayload, provenance: null, hydrated: false }
    }
    return this.executeEmailDataPlan({
      tenantId: input.tenantId,
      ownerUserId: input.userId,
      dataPlan: dataPlanFromPayload({ inputPayload: input.inputPayload, spec: input.version }),
      inputPayload: input.inputPayload,
      force: input.force ?? false,
      fallbackLimit: input.fallbackLimit ?? DEFAULT_EMAIL_SCAN_MAX_ROWS,
    })
  }

  private emailPredicate(dataPlan: CapabilityDataPlan): {
    predicate: RawBuilder<boolean>
    signalTerms: string[]
    queryStrategy: string
  } {
    const terms = signalTermsFromPlan(dataPlan)
    const fragments: Array<RawBuilder<boolean>> = []
    const newsletter = dataPlanIsNewsletterDiscovery(dataPlan)
    for (const term of terms) {
      const pattern = `%${term}%`
      if (newsletter && (term === 'list-unsubscribe' || term === 'list-id')) {
        fragments.push(sql<boolean>`lower(coalesce(raw_headers::text, '')) like ${pattern}`)
        continue
      }
      fragments.push(sql<boolean>`lower(coalesce(subject, '')) like ${pattern}`)
      fragments.push(sql<boolean>`lower(coalesce(subject_raw, '')) like ${pattern}`)
      fragments.push(sql<boolean>`lower(coalesce(subject_normalized, '')) like ${pattern}`)
      fragments.push(sql<boolean>`lower(coalesce(snippet, '')) like ${pattern}`)
      fragments.push(sql<boolean>`lower(coalesce(body_clean_text, '')) like ${pattern}`)
      fragments.push(sql<boolean>`lower(coalesce(from_email_norm, '')) like ${pattern}`)
      fragments.push(sql<boolean>`lower(coalesce(from_name, '')) like ${pattern}`)
      if (newsletter || term.includes('unsubscribe') || term.includes('abmeld')) {
        fragments.push(sql<boolean>`lower(coalesce(raw_headers::text, '')) like ${pattern}`)
      }
    }

    return {
      predicate:
        fragments.length > 0
          ? sql<boolean>`(${sql.join(fragments, sql` OR `)})`
          : sql<boolean>`true`,
      signalTerms: terms,
      queryStrategy:
        fragments.length > 0
          ? 'data_plan_predicate_scan:email_message:signals'
          : 'data_plan_full_scan:email_message:no_signals',
    }
  }

  private async countEmails(input: {
    tenantId: string
    ownerUserId: string
    predicate?: RawBuilder<boolean>
  }): Promise<number> {
    return countCapabilityEmailRows({ tenantId: input.tenantId, trx: this.db }, input)
  }

  private async scanEmailRows(input: {
    tenantId: string
    ownerUserId: string
    dataPlan: CapabilityDataPlan
    predicate: RawBuilder<boolean>
    maxRows: number
    pageSize: number
  }): Promise<EmailMessageRow[]> {
    const rows: EmailMessageRow[] = []
    let after: string | null = null
    do {
      const page = await listCapabilityEmailPage({ tenantId: input.tenantId, trx: this.db }, {
        ownerUserId: input.ownerUserId, predicate: input.predicate, after,
        size: Math.min(500, input.pageSize, input.maxRows - rows.length),
      })
      rows.push(...page.rows)
      after = page.next
    } while (after && rows.length < input.maxRows)
    return rows
  }

  /**
   * The only email reader here. It reads just `ownerUserId`'s own mailbox rows (`email_message.user_id`,
   * the owner predicate the inbox and the email-gate scope use), never the whole tenant, because the
   * hydrated rows go into sandbox input, capability test rows and usage records. No owner, no read.
   */
  private async executeEmailDataPlan(input: {
    tenantId: string
    ownerUserId: string | null
    demandUserId?: string | null
    dataPlan: CapabilityDataPlan
    inputPayload: Record<string, unknown>
    force: boolean
    fallbackLimit: number
  }): Promise<CapabilityHydratedInput> {
    if (!shouldHydrateInput(input.inputPayload, input.force)) {
      return { inputPayload: input.inputPayload, provenance: null, hydrated: false }
    }
    if (!input.ownerUserId) {
      throw new CapabilityDataSourceError(
        'EMAIL_SOURCE_OWNER_REQUIRED',
        'Capability email hydration requires the user whose mailbox it reads'
      )
    }
    const ownerUserId: string = input.ownerUserId

    const pageSize = numberInRange(
      input.dataPlan.coverage.page_size,
      DEFAULT_EMAIL_SCAN_PAGE_SIZE,
      100,
      2000
    )
    const maxRows = emailScanMaxRows(input.inputPayload, input.fallbackLimit)
    const { predicate, signalTerms, queryStrategy } = this.emailPredicate(input.dataPlan)
    const sourceRowCount = await this.countEmails({ tenantId: input.tenantId, ownerUserId })
    const matchedRowCount = await this.countEmails({
      tenantId: input.tenantId,
      ownerUserId,
      predicate,
    })
    const rows = await this.scanEmailRows({
      tenantId: input.tenantId,
      ownerUserId,
      dataPlan: input.dataPlan,
      predicate,
      maxRows,
      pageSize,
    })

    const items = rows.map((row) => emailMessageToCapabilityItem(row as EmailMessageRow))
    const hasMore = matchedRowCount > items.length
    const queryHash = sha256(
      JSON.stringify({
        source: input.dataPlan.source,
        fields: input.dataPlan.fields,
        signal_terms: signalTerms,
        page_size: pageSize,
        max_rows: maxRows,
      })
    )
    const provenance: CapabilityRealEmailSourceProvenance = {
      source: 'tenant_email_message',
      table: 'email_message',
      source_row_count: sourceRowCount,
      matched_row_count: matchedRowCount,
      analyzed_row_count: items.length,
      page_size: pageSize,
      max_rows: maxRows,
      has_more: hasMore,
      coverage_status: items.length === 0 ? 'empty' : hasMore ? 'partial' : 'complete',
      retrieved_at: new Date().toISOString(),
      sample_strategy: 'data_plan_predicate_scan',
      query_strategy: queryStrategy,
      query_hash: queryHash,
      tenant_scoped: true,
      owner_user_scoped: true,
      owner_user_id: ownerUserId,
      ...(input.demandUserId !== undefined ? { demand_user_id: input.demandUserId } : {}),
      synthetic_fixture: false,
      fields:
        input.dataPlan.fields.length > 0
          ? input.dataPlan.fields
          : [
              'id',
              'thread_id',
              'from_email_norm',
              'from_name',
              'subject',
              'snippet',
              'body_clean_text_excerpt',
              'raw_headers_compact',
              'received_at',
            ],
      signal_terms: signalTerms,
      warnings: [
        ...(sourceRowCount === 0 ? ['real_email_rows_unavailable'] : []),
        ...(matchedRowCount === 0 && sourceRowCount > 0 ? ['data_plan_matched_no_rows'] : []),
        ...(hasMore ? ['data_plan_coverage_partial'] : []),
      ],
    }

    return {
      inputPayload: {
        ...input.inputPayload,
        items,
        emails: items,
        data_plan: input.dataPlan,
        real_data_source: provenance,
      },
      provenance,
      hydrated: true,
    }
  }
}

export function attachRealDataSourceToSandboxResult(
  result: import('./types').SandboxExecutionResult,
  provenance: CapabilityRealEmailSourceProvenance | CapabilityRetrievalEvidence | null,
  dataPlan?: CapabilityDataPlan | null
): import('./types').SandboxExecutionResult {
  if (!provenance || !result.output_json) return result
  const output = result.output_json
  const metadata = recordFrom(output.metadata)
  return {
    ...result,
    output_json: {
      ...output,
      metadata: {
        ...metadata,
        real_data_source: provenance,
        ...(dataPlan ? { data_plan: dataPlan } : {}),
      },
    },
  }
}

export const capabilityDataSourceService = new CapabilityDataSourceService()
