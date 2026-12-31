import { toolArgumentExpectedForm } from '../../../../ai-runtime/tools/ToolCallNormalizer'
import { DEFAULT_TIME_ZONE } from '@sara/contracts'
import { dayStartInstant } from '../../../../services/contacts/attention/rules/workingDays'
import type { z } from 'zod'
import { chatTranscriptExample, dataQueryExecutionSchema, workspaceReadSingleSchema } from '../schemas'
import { chatQueryField } from '../../../../services/read-adapters/chatReadForms'
import { parseChatTranscriptRecordRef } from '../../../../services/retrieval/ChatReadGatewayService'
import { isChatPath } from './chatPaths'
import type { DocumentDataQuery, DocumentWorkspaceReadInput } from '../../../../services/read-adapters/DocumentReadAdapter'
import { ReadAdapterRequestError, type ReadAdapterResult } from '../../../../services/read-adapters/ReadAdapter'

type Query = Omit<z.infer<typeof dataQueryExecutionSchema>, 'page' | 'select'> & { page: { size: number; cursor?: string }; select?: string[] }
function parseDataQuery(payload: unknown): Query & { continuing: boolean } {
  const query = dataQueryExecutionSchema.parse(payload)
  return { ...query, select: query.select === 'count' ? undefined : query.select, page: typeof query.page === 'string' ? { size: 25 } : query.page, continuing: query.page === 'next' }
}
type DocumentQuery = Omit<Query, 'operation' | 'domain'> & { select: NonNullable<Query['select']>; order_by: NonNullable<Query['order_by']> }
type DateComparison = NonNullable<DocumentDataQuery['createdAt']>[number]['comparison']
type EffectiveInstant = { filter_index: number; comparison: DateComparison; value: string }

export interface PreparedDocumentDataQuery {
  continuing: boolean
  requested: DocumentQuery
  applied: DocumentQuery & { time_zone: string; effective_instants: EffectiveInstant[] }
  limitations: string[]
  input: DocumentWorkspaceReadInput
}

function invalid(code: string, detail: string): never {
  throw new ReadAdapterRequestError('invalid_request', `${code}: ${detail}`)
}

function scalar(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) invalid('DATA_QUERY_INVALID_VALUE', `${field} requires one non-empty string.`)
  return value
}

function calendarDate(value: string): Date {
  const date = new Date(`${value}T00:00:00.000Z`)
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    invalid('DATA_QUERY_INVALID_DATE', 'The supplied calendar date does not exist.')
  }
  return date
}

type QueryScope = { tenantId: string; userId: string | null; timeZone?: string | null }

/** A repeated or skipped wall time needs an explicit offset. Check both sides of a clock change. */
function localInstant(value: string, timeZone: string): Date {
  const local = Date.parse(value + 'Z')
  const format = new Intl.DateTimeFormat('en-GB', { timeZone, timeZoneName: 'longOffset' })
  const offset = (at: number) => format.formatToParts(at).find(part => part.type === 'timeZoneName')!.value.slice(3) || 'Z'
  const offsets = new Set([offset(local - 86_400_000), offset(local + 86_400_000)])
  const matches = [...offsets].map(zone => new Date(value + zone))
    .filter(instant => Number.isFinite(+instant) && Date.parse(value + offset(+instant)) === +instant)
  if (matches.length !== 1) invalid('DATA_QUERY_TIME_ZONE_REQUIRED',
    `This local time is missing or ambiguous in ${timeZone}, so give the exact time with its offset, for example 2026-03-01T10:00:00+01:00.`)
  return matches[0]!
}

function dateBounds(comparison: string, value: string, timeZone: string, notices: string[]): Array<{ comparison: DateComparison; value: string }> {
  if (!['eq', 'ne', 'gte', 'gt', 'lte', 'lt'].includes(comparison)) {
    invalid('DATA_QUERY_UNSUPPORTED_COMPARISON', `created_at does not support ${comparison}.`)
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const day = calendarDate(value)
    const start = Date.parse(dayStartInstant(value, timeZone))
    day.setUTCDate(day.getUTCDate() + 1)
    const next = Date.parse(dayStartInstant(day.toISOString().slice(0, 10), timeZone))
    const iso = (instant: number) => new Date(instant).toISOString()
    if (comparison === 'ne') invalid('DATA_QUERY_UNSUPPORTED_COMPARISON', 'Date-only created_at ne needs an outside-day condition, which this documents step does not support. Use explicit instants.')
    if (comparison === 'eq') return [{ comparison: 'gte', value: iso(start) }, { comparison: 'lt', value: iso(next) }]
    if (comparison === 'lte') return [{ comparison: 'lt', value: iso(next) }]
    if (comparison === 'gt') return [{ comparison: 'gte', value: iso(next) }]
    return [{ comparison: comparison as DateComparison, value: iso(start) }]
  }
  if (/\.\d{4,}/.test(value)) invalid('DATA_QUERY_UNSUPPORTED_TIME_PRECISION', 'Timestamp fractions finer than milliseconds are not supported; no precision was dropped.')
  // This validates syntax only; semantic vocabulary and relative-date interpretation remain model-owned.
  const match = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(\.\d{1,3})?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/.exec(value)
  if (!match) invalid('DATA_QUERY_TIME_ZONE_REQUIRED', 'Use a calendar date or an ISO instant with an offset, e.g. 2026-03-01T10:00:00+01:00.')
  calendarDate(match[1]!)
  const instant = match[6] ? new Date(value) : localInstant(value, timeZone)
  const notice = `Times without offsets use ${timeZone}.`
  if (!match[6] && !notices.includes(notice)) notices.push(notice)
  if (!Number.isFinite(instant.getTime())) invalid('DATA_QUERY_INVALID_DATE', 'The supplied instant is invalid.')
  return [{ comparison: comparison as DateComparison, value: instant.toISOString() }]
}

/** Pure mechanical translation; authority is supplied by the canonical executor, never the query. */
export function prepareDocumentDataQuery(payload: unknown, scope: QueryScope): PreparedDocumentDataQuery {
  if (!scope.userId) invalid('DATA_QUERY_ACTOR_REQUIRED', 'The authenticated workspace user is required; no document was read.')
  const parsed = parseDataQuery(payload)
  if (parsed.entity !== 'document') invalid('DATA_QUERY_UNSUPPORTED_ENTITY', 'Expected document.')
  const query = { ...parsed, select: parsed.select ?? ['handle', 'title', 'filename', 'mime', 'created_at'] as NonNullable<Query['select']>,
    order_by: parsed.order_by ?? { field: 'created_at', direction: 'desc' as const } }
  if (query.order_by.field !== 'created_at') invalid('DATA_QUERY_UNSUPPORTED_FIELD', 'Documents order only by created_at.')
  const { operation: _operation, domain: _domain, continuing, ...requested } = query
  const dataQuery: DocumentDataQuery = { direction: query.order_by.direction }
  const effectiveInstants: EffectiveInstant[] = []
  const limitations: string[] = []
  const timeZone = scope.timeZone ?? DEFAULT_TIME_ZONE
  for (const [index, filter] of query.filter.entries()) {
    if (filter.field === 'mime') {
      if (filter.comparison !== 'eq' && filter.comparison !== 'in') invalid('DATA_QUERY_UNSUPPORTED_COMPARISON', 'mime supports only eq and in.')
      const values = filter.comparison === 'eq' ? [scalar(filter.value, 'mime')] : filter.value
      if (!Array.isArray(values)) invalid('DATA_QUERY_INVALID_VALUE', 'mime in requires an array of exact MIME values.')
      const normalized = [...new Set(values.map(value => {
        if (!value.trim() || !/^[\w!#$&^_.+-]+\/[\w!#$&^_.+-]+$/.test(value.trim())) {
          invalid('DATA_QUERY_INVALID_VALUE', 'mime values must be exact MIME strings, not a class or wildcard.')
        }
        return value.trim().toLowerCase()
      }))]
      dataQuery.mimeTypes = dataQuery.mimeTypes ? dataQuery.mimeTypes.filter(value => normalized.includes(value)) : normalized
    } else if (filter.field === 'text' || filter.field === 'title') {
      if (filter.comparison !== 'text') invalid('DATA_QUERY_UNSUPPORTED_COMPARISON', `${filter.field} supports only the literal text comparison.`)
      const value = scalar(filter.value, filter.field)
      if (dataQuery[filter.field] !== undefined && dataQuery[filter.field] !== value) {
        invalid('DATA_QUERY_UNSUPPORTED_FILTER_COMBINATION', `Multiple different ${filter.field} restrictions are not supported by this documents step; none was substituted.`)
      }
      dataQuery[filter.field] = value
    } else if (filter.field === 'created_at') {
      const bounds = dateBounds(filter.comparison, scalar(filter.value, filter.field), timeZone, limitations)
      dataQuery.createdAt = [...(dataQuery.createdAt ?? []), ...bounds]
      effectiveInstants.push(...bounds.map(bound => ({ filter_index: index, ...bound })))
    } else {
      invalid('DATA_QUERY_UNSUPPORTED_FIELD', `The documents step does not support ${filter.field}; no replacement filter was run.`)
    }
  }
  return {
    continuing,
    requested,
    limitations,
    applied: { ...requested, time_zone: timeZone, effective_instants: effectiveInstants },
    input: { domain: 'document', tenantId: scope.tenantId, userId: scope.userId,
      answerContract: 'list', readMode: 'enumeration', count: query.page.size,
      cursor: query.page.cursor, filters: { status: 'all' }, dataQuery },
  }
}

function projectedRecord(record: Record<string, unknown>, select: NonNullable<Query['select']>): Record<string, unknown> {
  const id = typeof record.asset_id === 'string' ? record.asset_id
    : typeof record.ref === 'string' && record.ref.startsWith('asset:') ? record.ref.slice(6) : record.id
  const result: Record<string, unknown> = { id }
  for (const field of select) {
    if (field === 'handle') result.handle = typeof id === 'string' ? `asset:${id}` : null
    else if (field === 'filename') result.filename = record.original_filename ?? null
    else result[field] = record[field] ?? null
  }
  return result
}

/** Map the existing authorized page; gaps occupy visible slots but are never positive matches. */
export function documentDataQueryResult(prepared: PreparedDocumentDataQuery, result: ReadAdapterResult<Record<string, unknown>>) {
  const hasMore = result.meta.coverage.has_more
  const cursor = result.meta.continuation.token
  const fragmented = result.records.some(record => record.content_fragment !== undefined)
  const records: Record<string, unknown>[] = [], gaps: Record<string, unknown>[] = []
  if (!fragmented) for (const record of result.records) {
    const projected = projectedRecord(record, prepared.requested.select)
    if (record.data_query_match === 'gap') gaps.push({ ...projected, reason: record.data_query_gap_reason ?? 'not_extracted' })
    else if (record.data_query_match === 'match') records.push(projected)
    else invalid('DATA_QUERY_UNCLASSIFIED_RECORD', 'The canonical document adapter returned an entry without a match/gap classification; no completeness claim was made.')
  }
  const timedOut = ['deadline', 'timed_out'].includes(result.meta.read_outcome?.status ?? '')
  const complete = !timedOut && !fragmented && !prepared.continuing && !prepared.requested.page.cursor && !hasMore && gaps.length === 0 &&
    result.meta.coverage.predicate_exhausted && result.meta.coverage.negative_claims_allowed
  const coverage = timedOut ? 'deadline' : fragmented ? 'unknown' : complete ? 'complete' : 'partial'
  return {
    status: coverage,
    requested: { ...prepared.requested, ...(prepared.continuing ? { page: 'next' } : {}) },
    applied: prepared.applied,
    records,
    gaps,
    ...(fragmented ? { fragments: result.records, fragment_notice: 'This authorized metadata page is split into lossless JSON fragments. Continue the cursor and reassemble their text before interpreting its records or gaps; an empty records array here is not an empty query result.' } : {}),
    coverage: { examined: result.meta.coverage.examined_count, returned: records.length, omitted: gaps.length,
      source_total: null, coverage, has_more: hasMore, absence_proven: complete && records.length === 0 },
    completeness: complete ? 'complete' : fragmented || timedOut ? 'unknown' : 'partial',
    next: { cursor },
    ...(prepared.limitations.length || result.meta.limitations.length ? { limitations: [...prepared.limitations, ...result.meta.limitations] } : {}),
  }
}

export interface PreparedWorkspaceDataQuery {
  continuing: boolean
  requested: Omit<Query, 'operation' | 'domain'>
  applied: Record<string, unknown>
  workspace: z.infer<typeof workspaceReadSingleSchema>
  limitations: string[]
  partial: boolean
}

/** Only existing workspace selectors are produced. No retrieval, identity or authority is added. */
export function prepareWorkspaceDataQuery(payload: unknown, scope: QueryScope): PreparedWorkspaceDataQuery {
  if (!scope.userId) invalid('DATA_QUERY_ACTOR_REQUIRED', 'The authenticated workspace user is required.')
  const query = parseDataQuery(payload)
  if (query.entity === 'document') invalid('DATA_QUERY_UNSUPPORTED_ENTITY', 'Documents use the existing document translator.')
  const { operation: _operation, domain: _domain, continuing, ...requested } = query
  const workspace: Record<string, any> = { domain: query.domain, answer_contract: 'list', count: query.page.size }
  const limitations: string[] = []
  let partial = false
  const timeZone = scope.timeZone ?? DEFAULT_TIME_ZONE
  const applied: Record<string, unknown> = { ...requested, time_zone: timeZone }
  if (query.select) {
    delete applied.select
    limitations.push('Returned the full authorized rows because select only projects document columns.')
  }
  if (query.entity === 'chat') {
    query.filter = query.filter.map(condition => {
      const field = chatQueryField(condition.field)
      if (field === 'date' && condition.field !== field) limitations.push('Used updated_at as date, the last change of the conversation.')
      if (field === 'text' && condition.field !== field)
        limitations.push('Used ' + condition.field + ' as text to search across user and assistant messages.')
      return { ...condition, field }
    })
    applied.filter = query.filter
  }
  const seen = new Set<string>()
  const bounds: Array<{ comparison: DateComparison; value: string }> = []
  const effective: EffectiveInstant[] = []
  const compare = (filter: Query['filter'][number], allowed: string[]) => {
    if (!allowed.includes(filter.comparison)) invalid('DATA_QUERY_UNSUPPORTED_COMPARISON', `${query.entity}.${filter.field} supports ${allowed.join('|')}.`)
  }
  const strings = (filter: Query['filter'][number]) => {
    compare(filter, ['eq', 'in'])
    if (filter.comparison !== 'in') return [scalar(filter.value, filter.field)]
    if (!Array.isArray(filter.value)) invalid('DATA_QUERY_INVALID_VALUE', `${filter.field} in requires strings.`)
    return filter.value.map(value => scalar(value, filter.field))
  }
  const bool = (filter: Query['filter'][number], trueOnly = false) => {
    compare(filter, ['eq'])
    if (typeof filter.value !== 'boolean' || (trueOnly && !filter.value)) invalid('DATA_QUERY_INVALID_VALUE', `${filter.field} requires ${trueOnly ? 'true' : 'a boolean'}.`)
    return filter.value
  }
  const wave2 = ['note', 'initiative', 'company', 'chat', 'product_help', 'activity', 'board', 'lagebild', 'routine'].includes(query.entity)
  const orderFields: Partial<Record<Query['entity'], string>> = { email: 'date', event: 'start', task: 'due', contact: 'created_at' }
  const orderField = orderFields[query.entity]
  const createdOrder = (query.entity === 'task' || query.entity === 'contact') && query.order_by?.field === 'created_at'
    ? query.order_by.direction : undefined
  if (!wave2 && query.order_by && !createdOrder && query.order_by.field !== orderField)
    invalid('DATA_QUERY_UNSUPPORTED_FIELD', `Order ${query.entity} by ${orderField}${query.entity === 'task' ? ' or created_at' : ''}, e.g. order_by:{field:"${orderField}",direction:"asc"}.`)
  if (createdOrder) {
    workspace.created_order = createdOrder
    applied.order = `created_at ${createdOrder}`
    limitations.push(`Ordered by creation time, ${createdOrder === 'desc' ? 'newest' : 'oldest'} first.`)
  }
  if (query.entity === 'email') workspace.read_mode = 'list'
  if (query.entity === 'event') workspace.read_mode = 'next'
  if (query.entity === 'task') workspace.read_mode = 'open_enumeration'
  if (query.entity === 'contact') workspace.read_mode = 'list'
  if (wave2) {
    workspace.read_mode = ({ note: 'recency', initiative: 'overview', company: 'list', chat: 'thread_recency',
      product_help: 'search', activity: 'recents', board: 'list', lagebild: 'overview', routine: 'list' } as Record<string, string>)[query.entity]
    applied.order = 'adapter default'
    if (query.order_by?.field === 'created_at' && (query.entity === 'chat' || query.entity === 'note')) {
      const order = query.entity === 'note' ? 'most recently edited note first'
        : query.filter.some(filter => filter.field === 'thread_ref') ? 'selected conversation in message order'
        : query.filter.some(filter => filter.field === 'text') ? 'most relevant conversation first' : 'most recently changed conversation first'
      applied.order = order
      limitations.push('Creation order is unavailable, results show the ' + order + '.')
    } else if (query.order_by) limitations.push(`Requested ${query.order_by.field} ${query.order_by.direction}; the existing reader uses adapter default order, shown in applied.workspace.`)
  }
  const timeField = query.entity === 'chat' || query.entity === 'activity' ? 'date'
    : orderField
  for (const [index, filter] of query.filter.entries()) {
    if (filter.field === timeField) {
      compare(filter, ['eq', 'gt', 'gte', 'lt', 'lte'])
      const translated = dateBounds(filter.comparison, scalar(filter.value, filter.field), timeZone, limitations)
      bounds.push(...translated)
      effective.push(...translated.map(bound => ({ filter_index: index, ...bound })))
      continue
    }
    // Distinct repeated predicates cannot be replaced by the reader's OR lists.
    if (seen.has(filter.field)) invalid('DATA_QUERY_UNSUPPORTED_FILTER_COMBINATION', `Repeated ${filter.field} conditions cannot be mapped without changing AND semantics.`)
    seen.add(filter.field)
    if (query.entity === 'email') {
      if (['from', 'to', 'participant'].includes(filter.field)) {
        if (workspace.participants) invalid('DATA_QUERY_UNSUPPORTED_FILTER_COMBINATION', 'Only one participant condition can be represented by this reader.')
        compare(filter, ['eq', 'in', 'text'])
        const values = filter.comparison === 'in' ? strings(filter) : [scalar(filter.value, filter.field)]
        if (values.length > 6) invalid('DATA_QUERY_INVALID_VALUE', 'The existing email reader accepts at most six participants.')
        const role = filter.field === 'from' ? 'sender' : filter.field === 'to' ? 'recipient' : 'any'
        workspace.participants = values.map(value => ({ [value.includes('@') ? 'email' : 'name']: value, role }))
      } else if (filter.field === 'source_account_ids') {
        workspace.source_account_ids = strings(filter)
      } else if (filter.field === 'direction') {
        compare(filter, ['eq']); workspace.direction = scalar(filter.value, filter.field)
      } else if (filter.field === 'attachments') workspace.has_attachments = bool(filter)
      else if (filter.field === 'unanswered') {
        bool(filter, true); workspace.reply_state = ['no_reply_detected']
        workspace.noise = { policy: 'default', exclude_auto_generated: true }
      } else if (filter.field === 'text') {
        compare(filter, ['text']); workspace.topic_terms = [scalar(filter.value, filter.field)]
        limitations.push('Email text is a word search over subject, sender and body (whole word or word start); every record contains the searched word.')
      } else invalid('DATA_QUERY_UNSUPPORTED_FIELD', `email.${filter.field} is not supported.`)
    } else if (query.entity === 'event') {
      workspace.filters ??= {}
      if (filter.field === 'participant') {
        compare(filter, ['eq', 'text']); const value = scalar(filter.value, filter.field)
        workspace.filters[value.includes('@') ? 'participant_email' : 'participant_name'] = value
      } else if (filter.field === 'text') {
        compare(filter, ['text']); workspace.query = scalar(filter.value, filter.field)
      } else if (filter.field === 'status') {
        const value = scalar(filter.value, filter.field)
        if (filter.comparison === 'ne' && value === 'cancelled') workspace.filters.include_cancelled = false
        else { compare(filter, ['eq']); workspace.filters.status = value
          if (value === 'cancelled') workspace.filters.include_cancelled = true }
      } else invalid('DATA_QUERY_UNSUPPORTED_FIELD', `event.${filter.field} is not supported.`)
    } else if (query.entity === 'task') {
      if (filter.field === 'assignee') {
        compare(filter, ['eq', 'text']); const value = scalar(filter.value, filter.field)
        workspace.assignee = value === 'me' ? { me: true } : { name: value }
        if (filter.comparison === 'text') limitations.push(value === 'me' ? 'Selected tasks assigned to you.' : 'Searched by assignee name.')
      } else if (['status', 'priority'].includes(filter.field)) {
        workspace.task_filters ??= {}; workspace.task_filters[filter.field] = strings(filter)
      } else if (filter.field === 'text' || filter.field === 'title') {
        compare(filter, ['text']); workspace.task_filters ??= {}
        workspace.task_filters[filter.field === 'title' ? 'title' : 'query'] = scalar(filter.value, filter.field)
        if (filter.field === 'title') limitations.push('Matched task titles only.')
      } else if (['blocked', 'waiting'].includes(filter.field)) {
        workspace.task_filters ??= {}; workspace.task_filters[`${filter.field}_only`] = bool(filter, true)
      } else invalid('DATA_QUERY_UNSUPPORTED_FIELD', 'Filter task by status, priority, assignee, due, blocked, waiting, title or text, e.g. {field:"text",comparison:"text",value:"meeting"}.')
    } else if (query.entity === 'contact') {
      if (filter.field === 'name' || filter.field === 'text') {
        if (workspace.name) invalid('DATA_QUERY_UNSUPPORTED_FILTER_COMBINATION', 'Use one contact name filter, e.g. {field:"name",comparison:"text",value:"Alex"}.')
        if (filter.field === 'text') limitations.push('Searched contact names.')
        compare(filter, ['eq', 'text', 'in'])
        const names = filter.comparison === 'in' ? strings(filter) : [scalar(filter.value, filter.field)]
        if (names.length !== 1) invalid('DATA_QUERY_UNSUPPORTED_FILTER_COMBINATION', 'Contact names cannot be ORed by the existing reader.')
        workspace.name = names[0]
      } else if (filter.field === 'email') {
        compare(filter, ['eq']); workspace.email = scalar(filter.value, filter.field); workspace.read_mode = 'by_email'
      } else invalid('DATA_QUERY_UNSUPPORTED_FIELD', 'Filter contact by name, text, email or created_at, e.g. {field:"name",comparison:"text",value:"Alex"}.')
    } else if (query.entity === 'note') {
      if (filter.field === 'text') {
        compare(filter, ['text']); workspace.query = scalar(filter.value, filter.field); workspace.read_mode = 'search'
      } else if (filter.field === 'title') {
        compare(filter, ['text']); workspace.note_filters ??= {}
        workspace.note_filters.title = scalar(filter.value, filter.field)
        limitations.push('Matched note titles only.')
      } else if (['status', 'pinned', 'mine'].includes(filter.field)) {
        workspace.note_filters ??= {}
        if (filter.field === 'status') { compare(filter, ['eq']); workspace.note_filters.status = scalar(filter.value, filter.field) }
        else workspace.note_filters[filter.field === 'pinned' ? 'pinned_only' : 'mine_only'] = bool(filter, true)
      } else invalid('DATA_QUERY_UNSUPPORTED_FIELD', 'Filter note by title, text, status, pinned or mine, e.g. {field:"text",comparison:"text",value:"meeting"}.')
    } else if (query.entity === 'initiative') {
      if (filter.field === 'status') workspace.status = strings(filter)
      else if (filter.field === 'type') { compare(filter, ['eq']); workspace.type = scalar(filter.value, filter.field) }
      else invalid('DATA_QUERY_UNSUPPORTED_FIELD', `initiative.${filter.field} is not supported.`)
    } else if (query.entity === 'company') {
      if (filter.field === 'text') limitations.push('Searched company names.')
      if (workspace.name) invalid('DATA_QUERY_UNSUPPORTED_FILTER_COMBINATION', 'Use one company name filter, e.g. {field:"name",comparison:"text",value:"Example"}.')
      if (filter.field !== 'name' && filter.field !== 'text') invalid('DATA_QUERY_UNSUPPORTED_FIELD', 'Filter company by name or text, e.g. {field:"name",comparison:"text",value:"Example"}.')
      compare(filter, ['text']); workspace.name = scalar(filter.value, filter.field)
    } else if (query.entity === 'chat') {
      if (filter.field === 'archived') workspace.include_archived = bool(filter)
      else if (filter.field === 'title') {
        workspace.title = scalar(filter.value, filter.field)
        limitations.push('Matched literal text in conversation titles, ignoring case.')
      } else if (filter.field === 'thread_ref') {
        const supplied = scalar(filter.value, filter.field).trim()
        const ref = requested.filter[index]?.field === 'message_ref' && !supplied.includes(':') && !isChatPath(supplied)
          ? 'chat_message:' + supplied : supplied
        if (!isChatPath(ref)) {
          try { parseChatTranscriptRecordRef(ref) }
          catch {
            if (/^\p{L}[\p{L}\p{M}\p{N} ._'-]*$/u.test(supplied))
              invalid('DATA_QUERY_INVALID_VALUE', 'Use the complete chat sign or search the title with {"entity":"chat","filter":[{"field":"title","comparison":"text","value":"meeting"}]}.')
            invalid('DATA_QUERY_INVALID_VALUE', 'Use the complete conversation sign or path from a chat result, for example ' + chatTranscriptExample + '.')
          }
        }
        workspace.read_mode = 'transcript'
        workspace.record_ref = ref
        delete workspace.count
        delete applied.page
        limitations.push('Opened the transcript at the supplied chat reference.')
      } else if (filter.field === 'text') {
        compare(filter, ['text']); workspace.question = scalar(filter.value, filter.field); workspace.read_mode = 'topic_search'
      } else invalid('DATA_QUERY_UNSUPPORTED_FIELD', `chat.${filter.field} is not supported.`)
    } else if (query.entity === 'product_help') {
      if (filter.field === 'text') { compare(filter, ['text']); workspace.query = scalar(filter.value, filter.field) }
      else if (filter.field === 'locale') { compare(filter, ['eq']); workspace.locale = scalar(filter.value, filter.field) }
      else if (filter.field === 'route') { compare(filter, ['eq']); workspace.route_id = scalar(filter.value, filter.field); workspace.read_mode = 'for_route' }
      else invalid('DATA_QUERY_UNSUPPORTED_FIELD', `product_help.${filter.field} is not supported.`)
    } else if (query.entity === 'board' || query.entity === 'activity') {
      if (filter.field === 'name' || filter.field === 'text') {
        if (workspace.name || workspace.board_id) invalid('DATA_QUERY_UNSUPPORTED_FILTER_COMBINATION', `Use one ${query.entity} name filter, e.g. {field:"name",comparison:"text",value:"Example"}.`)
        compare(filter, ['text']); workspace.name = scalar(filter.value, filter.field)
        limitations.push(query.entity === 'board' ? 'Searched visible Board and record type names.' : 'Searched titles of objects you opened.')
        continue
      }
      if (query.entity === 'activity') invalid('DATA_QUERY_UNSUPPORTED_FIELD', 'Filter activity by text or date, e.g. {field:"text",comparison:"text",value:"Example"}.')
      if (filter.field !== 'board' || workspace.name) invalid('DATA_QUERY_UNSUPPORTED_FIELD', 'Filter boards by name or board, e.g. {field:"board",comparison:"eq",value:"[3]"} with a listed board sign.')
      compare(filter, ['eq']); workspace.board_id = scalar(filter.value, filter.field); workspace.read_mode = 'query_page'
    } else if (query.entity === 'lagebild') {
      compare(filter, ['eq'])
      if (filter.field === 'section') workspace.section = scalar(filter.value, filter.field)
      else if (filter.field === 'days') {
        const value = scalar(filter.value, filter.field)
        if (!/^[1-8]$/.test(value)) invalid('DATA_QUERY_INVALID_VALUE', 'lagebild.days requires a string from 1 to 8.')
        workspace.days = Number(value)
      } else invalid('DATA_QUERY_UNSUPPORTED_FIELD', `lagebild.${filter.field} is not supported.`)
    } else invalid('DATA_QUERY_UNSUPPORTED_FIELD', `${query.entity}.${filter.field} is not supported.`)
  }
  // Contacts and tasks retain the strict comparison so a database timestamp never loses precision.
  const strict = query.entity === 'task' || query.entity === 'contact'
  // Calendar ranges are exclusive at the end, so retain that boundary instead.
  let lower: number | undefined, upper: number | undefined
  for (const bound of bounds) {
    const at = Date.parse(bound.value)
    if (bound.comparison === 'eq') { lower = Math.max(lower ?? -Infinity, at); upper = Math.min(upper ?? Infinity, at) }
    else if (bound.comparison === 'gte' || bound.comparison === 'gt') lower = Math.max(lower ?? -Infinity, at + (!strict && bound.comparison === 'gt' ? 1 : 0))
    else if (bound.comparison === 'lt' || bound.comparison === 'lte') upper = Math.min(upper ?? Infinity, at + (query.entity === 'event' ? (bound.comparison === 'lte' ? 1 : 0) : (!strict && bound.comparison === 'lt' ? -1 : 0)))
  }
  if (lower !== undefined && upper !== undefined && lower > upper) invalid('DATA_QUERY_UNSUPPORTED_FILTER_COMBINATION', 'The date predicates have an empty intersection; no broader read was run.')
  const iso = (at: number) => new Date(at).toISOString()
  if (effective.length) applied.effective_instants = effective
  if (!strict && bounds.some(bound => bound.comparison === 'gt' || (bound.comparison === 'lt' && query.entity !== 'event' && query.entity !== 'chat'))) {
    partial = true
    limitations.push('The existing reader accepts inclusive millisecond bounds. applied.workspace shows the actual window; sub-millisecond matches outside those translated boundaries were not examined.')
  }
  if (query.entity === 'email') {
    if (workspace.reply_state) {
      if (workspace.direction && workspace.direction !== 'inbound') invalid('DATA_QUERY_UNSUPPORTED_FILTER_COMBINATION', 'Unanswered received mail conflicts with the requested direction.')
      workspace.direction = 'inbound'
    }
    if (bounds.length) workspace.date_range = { ...(lower !== undefined ? { from: iso(lower) } : {}), ...(upper !== undefined ? { to: iso(upper) } : {}) }
    if (query.order_by || !workspace.topic_terms) workspace.order_by = query.order_by?.direction === 'asc' ? 'oldest_first' : 'newest_first'
    if (query.page.cursor) workspace.email_cursor = query.page.cursor
    applied.order = workspace.topic_terms
      ? workspace.order_by ? `${workspace.order_by}; mails with a term as a whole word before all other hits` : 'subject/sender > phrase > whole word > word start; newest_first within each tier'
      : workspace.order_by
  } else if (query.entity === 'event') {
    if (query.page.cursor) invalid('DATA_QUERY_UNSUPPORTED_FIELD', 'Calendar continuation is managed by the broker; request the next page through the existing continuation.')
    if (query.order_by?.direction === 'desc') invalid('DATA_QUERY_UNSUPPORTED_COMPARISON', 'Calendar reads order by start ascending; descending was not substituted.')
    if (bounds.length) {
      if (lower === undefined) invalid('DATA_QUERY_UNSUPPORTED_FILTER_COMBINATION', 'A calendar range requires a lower bound.')
      if (upper === undefined) {
        upper = lower + 365 * 86_400_000; partial = true
        limitations.push('Only a calendar lower bound was supplied. The applied window ends 365 days after its start; later events were not examined.')
      }
      if (upper <= lower) invalid('DATA_QUERY_UNSUPPORTED_FILTER_COMBINATION', 'Calendar needs a nonempty range, not a point instant.')
      workspace.read_mode = 'range'; workspace.time_range = { start: iso(lower), end: iso(upper) }
    }
    workspace.count = Math.min(query.page.size, 50)
    if (query.page.size > 50) {
      limitations.push('Calendar page size was served as 50 (requested ' + query.page.size + '); further pages remain available.')
    }
    applied.page = { size: workspace.count }; applied.order = 'start asc, id asc'
  } else if (query.entity === 'task') {
    if (bounds.length) {
      workspace.read_mode = 'due_scan'
      workspace.due_range = { direction: 'window', ...(lower !== undefined ? { from: iso(lower) } : {}),
        ...(upper !== undefined ? { to: iso(upper) } : {}),
        ...(bounds.some(b => b.comparison === 'gt' && Date.parse(b.value) === lower) ? { from_exclusive: true } : {}),
        ...(bounds.some(b => b.comparison === 'lt' && Date.parse(b.value) === upper) ? { to_exclusive: true } : {}) }
      applied.due_range = workspace.due_range
      if (lower === undefined || upper === undefined) limitations.push(`Kept the due window open ${lower === undefined ? 'at the start' : 'at the end'}.`)
      if (query.order_by?.field === 'due' && query.order_by.direction === 'desc') workspace.due_range.descending = true
    }
    if (!createdOrder) {
      applied.order = bounds.length ? workspace.due_range.descending ? 'due desc' : 'due asc' : 'priority ranking (urgent, high, medium, low)'
      if (query.order_by && !bounds.length) limitations.push(`Requested due order without a due window, applied ${applied.order}.`)
    }
    if (query.page.cursor) workspace.task_cursor = query.page.cursor
  } else if (query.entity === 'contact') {
    if (workspace.name && workspace.email) invalid('DATA_QUERY_UNSUPPORTED_FILTER_COMBINATION', 'Contact name and email cannot be combined by the existing reader.')
    if (bounds.length) {
      workspace.created_at = bounds
      limitations.push('Filtered contacts by creation time.')
    }
    if (query.page.cursor) workspace.contact_cursor = query.page.cursor
  }
  if (query.entity === 'chat' || query.entity === 'activity') {
    // The chat reader uses updated_at < until. Restore the exclusive end from the inclusive millisecond above.
    if (bounds.length) workspace.date_range = { ...(lower !== undefined ? { from: iso(lower) } : {}),
      ...(upper !== undefined ? { to: iso(query.entity === 'chat' ? upper + 1 : upper) } : {}) }
    if (query.entity === 'activity' && !workspace.name) {
      if (bounds.length) {
        if (lower === undefined || upper === undefined) invalid('DATA_QUERY_ACTIVITY_BOUNDS_REQUIRED', 'activity.date requires both from and to bounds.')
        if (upper - lower > 92 * 86_400_000) invalid('DATA_QUERY_INVALID_VALUE', 'activity.date supports at most 92 days.')
        workspace.read_mode = 'daily_metrics'
      } else if (workspace.count > 20) {
        workspace.count = 20
        limitations.push('Activity recents serves at most 20 opened objects; older objects are not examined. Use a dated daily_metrics query for per-day activity.')
      }
    }
  }
  if (query.entity === 'product_help') {
    if (!workspace.locale) invalid('DATA_QUERY_LOCALE_REQUIRED', 'product_help.locale is required (de|en).')
    if (workspace.query && workspace.route_id) invalid('DATA_QUERY_UNSUPPORTED_FILTER_COMBINATION', 'product_help text and route cannot be combined by the existing reader.')
    if (!workspace.query && !workspace.route_id) invalid('DATA_QUERY_INVALID_VALUE', 'product_help requires text or route.')
  }
  if (wave2) {
    const cursorField = ({ note: 'note_cursor', initiative: 'initiative_cursor', company: 'company_cursor',
      chat: 'continuation_token', activity: 'continuation_token', board: 'board_cursor', routine: 'continuation_token' } as Record<string, string>)[query.entity]
    if (query.page.cursor) {
      if (query.entity === 'note' && workspace.read_mode === 'recency' && !workspace.note_filters?.title) invalid('DATA_QUERY_UNSUPPORTED_FIELD', 'Note recency has no continuation token; use a literal text search for continuable matches.')
      if (!cursorField) invalid('DATA_QUERY_UNSUPPORTED_FIELD', `${query.entity} has no continuation token; raise page.size or narrow the query.`)
      workspace[cursorField] = query.page.cursor
    }
    if (workspace.count !== undefined) applied.page = { ...query.page, size: workspace.count }
  }
  const parsedWorkspace = workspaceReadSingleSchema.safeParse(workspace)
  if (!parsedWorkspace.success) {
    const issues = parsedWorkspace.error.issues.map(issue => issue.code === 'custom' ? issue.message.replace(/\.$/, '')
      : (issue.path.join('.') || 'the requested fields') + ' needs ' + toolArgumentExpectedForm(issue, workspace))
    invalid('DATA_QUERY_INVALID_VALUE', [...new Set(issues)].join(', ') + '.')
  }
  applied.workspace = parsedWorkspace.data
  return { continuing, requested, applied, workspace: parsedWorkspace.data, limitations, partial }
}

/** Preserve every authorized record, native coverage field and continuation receipt. */
export function workspaceDataQueryResult(prepared: PreparedWorkspaceDataQuery, result: Record<string, any>) {
  const meta = result.read_adapter_meta as ReadAdapterResult<Record<string, unknown>>['meta'] | undefined
  if (!meta || !Array.isArray(result.records)) invalid('DATA_QUERY_RESULT_UNAVAILABLE', 'The canonical reader returned no authorized page metadata.')
  const fragmented = result.records.some((record: Record<string, unknown>) => record.content_fragment !== undefined)
  const timedOut = ['deadline', 'timed_out'].includes(meta.read_outcome?.status ?? '')
  const complete = !prepared.partial && !fragmented && !timedOut && !prepared.continuing && !prepared.requested.page.cursor &&
    !meta.coverage.has_more && meta.coverage.predicate_exhausted && meta.coverage.negative_claims_allowed
  const textSearch = meta.predicate_facts?.executed?.text_search as {examined_count: number; matched_count?: number} | undefined
  const omitted = textSearch ? Math.max(0, (textSearch.matched_count ?? result.records.length) - result.records.length) : result.omitted_count ?? 0
  const coverage = timedOut ? 'deadline' : fragmented ? 'unknown' : complete ? 'complete' : 'partial'
  return { ...result, ...(textSearch ? {omitted_count: omitted} : {}), status: coverage, requested: { ...prepared.requested, ...(prepared.continuing ? { page: 'next' } : {}) }, applied: prepared.applied,
    gaps: [], coverage: { examined: meta.coverage.examined_count, returned: result.records.length,
      omitted, source_total: meta.coverage.total_count ?? textSearch?.examined_count ?? null,
      coverage, has_more: meta.coverage.has_more, absence_proven: complete && result.records.length === 0 },
    completeness: complete ? 'complete' : fragmented || timedOut ? 'unknown' : 'partial',
    next: { cursor: meta.continuation.token }, limitations: [...new Set([...prepared.limitations, ...meta.limitations])],
    limitations_ref: 'limitations' }
}
