import { loadCalendarOwnerSettings } from '../CalendarOwnerSettings'
import { workspaceObjectAiVisibility } from '../../db/repositories/objectRef'
import { privateCalendarEvent } from '../../db/repositories/privateCalendarEvents'
import { readInDatabaseTransaction } from '../../config/database-query-access'
import {
  newCalendarReadStageTimings,
  readCanonicalCalendarEventDetail,
  readCanonicalCalendarAvailability,
  readCanonicalCalendarEvents,
  readCanonicalCalendars,
  type CalendarReadStageTimings,
} from '../../ai-employees/canonical/tools/executor/calendarTools'
import {
  readableCalendarEvents,
  truncateText,
  type CalendarEventLookupManyPayload,
  type CanonicalAgentExecutorInput,
} from '../../ai-employees/canonical/tools/executor/shared'
import {
  calendarRef,
  resolveCalendarEventId,
  resolveCalendarIds,
} from '../../ai-employees/canonical/tools/executor/references'
import { canonicalAgentToolSchemas } from '../../ai-employees/canonical/tools/schemas'
import {
  CALENDAR_NEXT_HORIZON_DAYS,
  CALENDAR_READ_EVENT_CEILING,
  type CalendarCanonicalReadGateway,
  type CalendarCanonicalReadResult,
  type CalendarWorkspaceReadInput,
} from './CalendarReadAdapter'
import { ownIdentityService } from '../OwnIdentityService'
import { ReadAdapterRequestError, readCursorBinding, decodeReadCursor, encodeReadCursor } from './ReadAdapter'

interface CanonicalCalendarSummaryRecord extends Record<string, unknown> {
  ref: string
}

/**
 * How much of an event's description text a list record carries, in characters, after cleaning.
 *
 * A list is meant to be complete at each entry, so that nobody has to open one to answer. Measured on
 * 2026-12-25 over 60 days of the owner's calendar: 134 descriptions, the longest with 1,144 characters once
 * the invitation layout is gone. What is longer is cut, says so at its entry, and the detail read has it.
 */
const CALENDAR_LIST_DESCRIPTION_CHARS = 2_000

/** The detail read carries what the canonical detail response has. */
const CALENDAR_DETAIL_DESCRIPTION_CHARS = 12_000

/** Invitations are pasted mails: layout spaces, empty lines and entities. The words and their lines stay. */
const readableText = (value: string) => value.replace(/&quot;/gi, '"').replace(/&#0?39;|&apos;/gi, "'")
  .split(/\r\n?|\n/).map(line => line.replace(/[^\S\n]+/g, ' ').trim()).filter(Boolean).join('\n')

/**
 * Identity, time and place: what a calendar question is actually answered from.
 *
 * An explicit allow-list, in the same spirit as `canonicalFilterPayload` below — a field this list
 * does not name cannot reach the model, so the projection cannot silently re-grow when the
 * canonical response gains a key.
 */
const CALENDAR_PREVIEW_CORE_FIELDS = [
  'ref',
  'is_test',
  'test_marker_reason',
  'title',
  'has_meaningful_title',
  'time_label',
  'start_weekday',
  'end_weekday',
  'weekday_timezone',
  'relative_to_now',
  'days_from_now',
  'starts_at',
  'ends_at',
  'is_all_day',
  'timezone',
  'status',
  'visibility',
  'location',
  'meeting_url',
  'calendar_ref',
  'calendar_label',
  'calendar_description',
  'calendar_weight',
  'calendar_priority_context',
  'reminder_policy',
  'attendee_count',
  'organizer',
  'self_response_status',
] as const

/**
 * The prepared-semantics gates the loop routes on: enums, booleans and short flag lists.
 *
 * They are kept in full because they are cheap and because they are the fields that decide whether
 * an answer may be given from the overview at all. What is dropped from prepared semantics is its
 * *evidence* — see `CALENDAR_PREVIEW_LABEL_FIELDS`.
 */
const CALENDAR_PREVIEW_GATE_FIELDS = [
  'display_policy',
  'semantic_source',
  'semantic_inherited',
  'series_ref',
  'same_event_group',
  'series_refresh_state',
  'attendee_source_state',
  'calendar_intent_type',
  'confirmation_state',
  'availability_semantics',
  'preparation_status',
  'detail_required',
  'detail_reason',
  'safe_to_answer_from_overview',
  'missing_data_flags',
  'ambiguity_flags',
] as const

/**
 * Prepared-semantics entity arrays, reduced to their labels.
 *
 * Measured 2026-08-28 on a real `calendar.next_n` run row: `inferred_persons` alone was 2,389 of a
 * 6,735-byte record — twelve entries of `{label, entity_id, entity_type, match_source, confidence,
 * evidence}`. The label is what the answer can use; the id, the match source and the evidence are
 * how the label was derived, which is provenance for a preview record to state, not to carry.
 */
const CALENDAR_PREVIEW_LABEL_FIELDS = [
  'inferred_persons',
  'inferred_companies',
  'inferred_topics',
] as const

/**
 * The three enrichment booleans that are not already answerable from a kept field.
 *
 * `attendee_count`, `has_attendees`, `has_location` and `has_conference_link` restate the top-level
 * `attendee_count`, `location` and `meeting_url`, and `preparation_signals` is a free-text reason
 * list that repeats `preparation_status`. What remains is what the record does not otherwise say.
 */
const CALENDAR_PREVIEW_ENRICHMENT_FIELDS = ['has_agenda', 'is_recurring', 'is_external'] as const

/**
 * What an attendee is, at preview level: who they are and where they stand.
 *
 * `role` ('required' / 'optional') is the one attendee attribute dropped — `response_status`,
 * `is_organizer` and `is_self` already carry the standing an answer needs, and at eight attendees
 * per record the role string is the difference between a list and a paragraph.
 */
const CALENDAR_PREVIEW_ATTENDEE_FIELDS = [
  'name',
  'email',
  'response_status',
  'is_organizer',
  'is_self',
  'is_own_address',
] as const

function canonicalInput(
  input: Pick<CalendarWorkspaceReadInput, 'tenantId' | 'userId'>,
  toolName:
    | 'calendar_event_lookup_many'
    | 'calendar_event_lookup_one'
    | 'calendar_account_list'
): CanonicalAgentExecutorInput {
  return {
    tenantId: input.tenantId,
    userId: input.userId,
    agentId: 'workspace-read-adapter',
    toolName,
    payload: {},
  }
}

function validate<T>(schema: { parse(value: unknown): T }, value: unknown): T {
  try {
    return schema.parse(value)
  } catch {
    const range = (value as { range?: { start?: string; end?: string } } | null)?.range
    const invalidOrder = range?.start && range.end && Date.parse(range.end) <= Date.parse(range.start)
    throw new ReadAdapterRequestError(
      'invalid_request',
      invalidOrder
        ? 'Calendar time_range.end must be strictly after time_range.start; equal endpoints are an empty range.'
        : 'The calendar Read Adapter request does not match the canonical calendar tool contract.'
    )
  }
}

const EVENT_REF = /^calendar_event:([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i

/** Whole milliseconds since `startedAt`. Never negative, so a clock step cannot produce a lie. */
function elapsedMs(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Copies the named keys that are actually present. An absent key stays absent, never becomes null. */
function pick(record: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const picked: Record<string, unknown> = {}
  for (const key of keys) {
    if (record[key] !== undefined) picked[key] = record[key]
  }
  return picked
}

/**
 * An entity array reduced to the labels it names, empties and unlabelled entries dropped.
 *
 * Two label keys, because the prepared semantics use two: `EntityCandidate` carries `label` and
 * `TopicCandidate` carries `topic_label` (`CalendarPreparedSemanticsService.ts`). Reading only one
 * of them would turn the other array into a silent empty list.
 */
function labelsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const labels: string[] = []
  for (const entry of value) {
    const label = isRecord(entry) ? (entry.label ?? entry.topic_label) : entry
    if (typeof label === 'string' && label.trim()) labels.push(label.trim())
  }
  return labels
}

function attendeePreview(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return []
  return value.filter(isRecord).map((attendee) => pick(attendee, CALENDAR_PREVIEW_ATTENDEE_FIELDS))
}

/**
 * The preview projection for one canonical calendar event record.
 *
 * Three things leave, and nothing else does: verbose free text is truncated to one short excerpt,
 * values the record already carries under another key are dropped, and entity records are reduced
 * to their labels.
 *
 * The dropped duplicates are `start`/`end`/`start_time`/`end_time`/`start_date`/`end_date`, which
 * re-encode `starts_at`/`ends_at`/`is_all_day`; `description_summary`, which is the same stripped
 * description text as `description_preview` whenever `ai_summary` is empty — and `ai_summary` was
 * empty for all 1,682 calendar events of this tenant when measured on 2026-08-28; and
 * `semantic_interpretations`, which `shared.ts` assigns from `semantic_matches`, the same array
 * twice under two names.
 *
 * `recommended_next_tool_calls` is dropped rather than trimmed: it names
 * `calendar_event_lookup_one`, which is not this surface's escalation path. `detail_required` says
 * the same thing and `read_mode=detail` is how a workspace_read caller acts on it.
 */
export function calendarPreviewRecord(
  record: Record<string, unknown>,
  level: 'preview' | 'detail'
): Record<string, unknown> {
  const maxChars =
    level === 'detail' ? CALENDAR_DETAIL_DESCRIPTION_CHARS : CALENDAR_LIST_DESCRIPTION_CHARS
  // The detail response puts the long text on `description_text` and the list response on
  // `description_preview`; both fall back to `description_summary`, which is what a redacted or
  // summary-only record carries.
  const storedText =
    (typeof record.description_text === 'string' ? record.description_text : null) ??
    (typeof record.description_preview === 'string' ? record.description_preview : null) ??
    (typeof record.description_summary === 'string' ? record.description_summary : null)
  const sourceText = storedText === null ? null : readableText(storedText) || null
  const description = truncateText(sourceText, maxChars)
  // True when this record lost text here, and also when it arrived already cut upstream — the
  // canonical response truncates with the same '...' marker at 12,000 characters. A
  // description that genuinely ends in an ellipsis over-declares, which is the safe direction.
  // Compared against the trimmed source because `truncateText` trims, and a trim is not a cut.
  const trimmedSource = sourceText?.trim() || null
  const descriptionTruncated =
    description !== trimmedSource || (trimmedSource?.endsWith('...') ?? false)

  const enrichment = isRecord(record.enrichment)
    ? pick(record.enrichment, CALENDAR_PREVIEW_ENRICHMENT_FIELDS)
    : null

  const labels: Record<string, unknown> = {}
  for (const field of CALENDAR_PREVIEW_LABEL_FIELDS) {
    if (record[field] !== undefined) labels[field] = labelsOf(record[field])
  }

  // The stored flag was written for a surface that carried no event fields. Here the record itself
  // is delivered, so a detail read is only worth another call when this record left something out.
  const listed = Array.isArray(record.attendees) ? record.attendees.length : 0
  const omitted = [
    descriptionTruncated && 'description text',
    typeof record.attendee_count === 'number' && record.attendee_count > listed &&
      `${record.attendee_count - listed} of ${record.attendee_count} attendees`,
  ].filter(Boolean)
  const gate = level === 'preview' && record.detail_required !== undefined ? {
    detail_required: omitted.length > 0,
    detail_reason: omitted.length ? `Not in this record: ${omitted.join(', ')}.` : null,
    safe_to_answer_from_overview: omitted.length === 0,
  } : {}

  return {
    ...pick(record, CALENDAR_PREVIEW_CORE_FIELDS),
    ...pick(record, CALENDAR_PREVIEW_GATE_FIELDS),
    ...gate,
    ...labels,
    ...(record.attendees !== undefined ? { attendees: attendeePreview(record.attendees) } : {}),
    ...(enrichment && Object.keys(enrichment).length > 0 ? { enrichment } : {}),
    ...(record.ai_action_items !== undefined && level === 'detail'
      ? { ai_action_items: record.ai_action_items }
      : {}),
    ...(record.recurrence_rule !== undefined && level === 'detail'
      ? { recurrence_rule: record.recurrence_rule }
      : {}),
    ...(description !== null ? { description_preview: description } : {}),
    description_truncated: descriptionTruncated,
  }
}

/**
 * What the projection took away, said out loud on every read of a shape that applies it.
 *
 * Unconditional, like the email direct reads' 'metadata only' line: it is a statement about the
 * shape, not about one result, and a limitation that appears only when it bites is a limitation the
 * caller cannot plan around. Whether a given record lost text is on that record.
 */
function projectionLimitations(level: 'preview' | 'detail'): string[] {
  const maxChars =
    level === 'detail' ? CALENDAR_DETAIL_DESCRIPTION_CHARS : CALENDAR_LIST_DESCRIPTION_CHARS
  return [
    `Calendar records are complete except for a description over ${maxChars} characters, which is cut and says so at its entry.` +
      (level === 'preview' ? ' read_mode=detail has the rest, and before a change of an event its account, organizer and possible changes.' : ''),
    'Inferred persons, companies and topics are returned as labels only; the entity ids, match sources, confidences and evidence behind them were not returned.',
  ]
}

function stableEventRecords(
  input: CanonicalAgentExecutorInput,
  values: unknown[]
): Array<Record<string, unknown>> {
  return values.flatMap((value) => {
    if (!isRecord(value)) return []
    const record = value
    if (record.status === 'cancelled' && typeof record.cancelled_at === 'string') {
      return [pick(record, ['status', 'starts_at', 'cancelled_at', 'title'])]
    }
    const ephemeralRef = typeof record.ref === 'string' ? record.ref : ''
    const id = resolveCalendarEventId(input, ephemeralRef)
    if (!id) return []
    return [calendarPreviewRecord({ ...record, ref: `calendar_event:${id}` }, 'preview')]
  })
}

/**
 * The typed calendar filters, mapped onto the canonical payload one named key at a time.
 *
 * Every key here is one the canonical lookup actually honours. There is no pass-through: a filter
 * this function does not name cannot reach the query, and the schema rejects it before it gets
 * here, so an unhonoured filter can no longer be accepted and quietly ignored.
 */
function canonicalFilterPayload(
  input: CalendarWorkspaceReadInput
): Partial<CalendarEventLookupManyPayload> {
  const filters = input.filters ?? {}
  return {
    ...(input.query ? { query_text: input.query } : {}),
    // Preparation lists every event. The context is added to the page, it never removes one from it.
    ...(filters.intent ? { intent: filters.intent === 'preparation' ? 'overview' : filters.intent } : {}),
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.visibility ? { visibility: filters.visibility } : {}),
    ...(filters.timezone ? { timezone: filters.timezone } : {}),
    ...(filters.participant_email ? { participant_email: filters.participant_email } : {}),
    ...(filters.participant_name ? { participant_name: filters.participant_name } : {}),
    ...(filters.include_cancelled !== undefined
      ? { include_cancelled: filters.include_cancelled }
      : {}),
    ...(filters.include_hidden !== undefined ? { include_hidden: filters.include_hidden } : {}),
    ...(filters.include_all_day !== undefined ? { include_all_day: filters.include_all_day } : {}),
  }
}

type CanonicalCalendarEventList = {
  events?: unknown
  total_count?: unknown
  search?: unknown
  limitations?: string[]
}

function eventResult(
  executorInput: CanonicalAgentExecutorInput,
  raw: CanonicalCalendarEventList
): CalendarCanonicalReadResult {
  const records = stableEventRecords(executorInput, Array.isArray(raw.events) ? raw.events : [])
  const totalCount = Number(raw.total_count ?? records.length)
  return {
    records,
    source_refs: records.flatMap((record) => typeof record.ref === 'string' ? [record.ref] : []),
    total_count: Number.isFinite(totalCount) ? totalCount : records.length,
    returned_count: records.length,
    limitations: [
      ...projectionLimitations('preview'),
      ...(raw.limitations ?? []),
      ...(raw.search ? [`Calendar search applied ${JSON.stringify(raw.search)}. Title tokens use German stemming, exact tokens of any length, and bidirectional compound matching from three characters; other text retains literal SQL wildcard matching. Zero matches describe only these search terms in the requested range, not absence outside that search.`] : []),
    ],
  }
}

export class CanonicalCalendarReadGateway implements CalendarCanonicalReadGateway {
  constructor(
    private readonly db: any,
    /** Injected so the forward horizon is a measurable input rather than a hidden clock read. */
    private readonly now: () => Date = () => new Date(),
    /** The user's own addresses. A calendar knows only its own one and lists the others like strangers. */
    private readonly ownAddresses?: (scope: { tenantId: string; userId: string }) => Promise<ReadonlySet<string>>
  ) {}

  /** Without the list every answer is still there, but one of the user's own can stand among the others. That is said. */
  private async marked(input: Pick<CalendarWorkspaceReadInput, 'tenantId' | 'userId'>, result: CalendarCanonicalReadResult): Promise<CalendarCanonicalReadResult> {
    const refs = result.records.flatMap(record => typeof record.ref === 'string' && record.display_policy !== 'redacted' &&
      !record.provider_cancelled_at && record.ref.match(EVENT_REF) ? [record.ref] : [])
    const marksOwn = this.ownAddresses && result.records.some(record => Array.isArray(record.attendees) && record.attendees.length)
    if (!refs.length && !marksOwn) return result
    // Read once and before the transaction below, because the addresses come over a connection of their own.
    const addresses = this.ownAddresses ? this.ownAddresses(input) : ownIdentityService.getOwnAddresses(input)
    const own = await addresses.catch(() => undefined)
    if (refs.length) {
      const { calendarOperationHints } = await import('../calendarSeriesInvestigation')
      const hints = await this.reading(db => calendarOperationHints(db, input, refs, addresses))
      result = { ...result, records: result.records.map(record => {
        const decision = hints.get(String(record.ref))
        return decision ? { ...record, calendar_decision: decision } : record
      }) }
    }
    if (!marksOwn) return result
    if (!own) return { ...result, limitations: [...result.limitations ?? [], 'The user’s own addresses could not be read. One of them can stand under Others.'] }
    return { ...result, records: result.records.map(record => !Array.isArray(record.attendees) ? record : { ...record,
      attendees: record.attendees.map(who => isRecord(who) && own.has(String(who.email ?? '').trim().toLowerCase()) ? { ...who, is_own_address: true } : who) }) }
  }

  /** Declared read only, so a calendar read never waits for the turn's one write connection. */
  private reading<T>(work: (db: any) => Promise<T>): Promise<T> {
    return readInDatabaseTransaction(this.db, work, 'read committed')
  }

  async search(input: CalendarWorkspaceReadInput): Promise<CalendarCanonicalReadResult> {
    const executorInput = canonicalInput(input, 'calendar_event_lookup_many')
    const payload: CalendarEventLookupManyPayload = {
      range: input.timeRange!,
      limit: Math.min(CALENDAR_READ_EVENT_CEILING, Math.max(1, input.count)),
      ...canonicalFilterPayload(input),
    }
    const validated = validate(canonicalAgentToolSchemas.calendar_event_lookup_many, payload)
    const names = input.filters?.calendar_names
    const selected: string[] = []
    const notices: string[] = []
    let missing = 0
    if (names?.length) {
      // Resolve the owner's labels, then let the canonical event query enforce all event rights.
      // Keep every matching calendar when several accounts use the same name.
      const key = (name: string) => name.trim().normalize('NFC').toLowerCase()
      const wanted = new Set(names.map(key))
      const found = new Set<string>()
      const settings = await loadCalendarOwnerSettings(this.db, input.tenantId, input.userId)
      for (const [id, calendar] of settings) {
        const label = key(calendar.display_name)
        if (!calendar.enabled || !wanted.has(label)) continue
        selected.push(id)
        found.add(label)
      }
      missing = wanted.size - found.size
      notices.push('Matched ' + selected.length + ' enabled calendars by exact display name.' +
        (missing ? ' Unmatched names: ' + missing + '. Check the calendar list with read_mode=calendars.' : ''))
      if (!selected.length) return { records: [], source_refs: [], total_count: 0, returned_count: 0,
        unmatched_calendar_names: true, limitations: notices }
      validated.calendar_refs = selected.sort().map(id => calendarRef(executorInput, id))
    }
    const stages = newCalendarReadStageTimings()
    if (validated.intent === 'availability') {
      const availability = await readCanonicalCalendarAvailability(
        { db: this.db, input: executorInput }, validated, this.now(), stages
      )
      if (missing) {
        availability.coverage_complete = false
        availability.fresh = false
        availability.status = 'unavailable'
        availability.free_ranges = []
        availability.slots = []
      }
      return { records: [{ ref: 'calendar_availability:window', ...availability }], source_refs: [],
        total_count: 1, returned_count: 1, availability,
        limitations: [...notices, 'Free/busy is derived from stored events matching the selected calendars, range and filters; event descriptions are not part of this aggregate. This is the stored copy, not a live provider check. Accounts carry their last successful sync and age; stale, disconnected or unknown accounts prevent a claim of current live availability.',
          ...(!availability.coverage_complete ? ['Complete stored availability could not be established; do not propose free slots from this result.'] : [])],
        stage_timings: stages }
    }
    const claims = { scope: { tenantId: input.tenantId, actorId: input.userId }, adapter: 'calendar' as const,
      shape: 'calendar.range_search', binding: readCursorBinding([input.timeRange, input.query ?? null, input.filters ?? null, input.answerContract, input.count, ...(selected.length ? [selected] : [])]) }
    const position = input.cursor ? decodeReadCursor({ ...claims, token: input.cursor, field: 'calendar_cursor' }) : null
    const raw = await readCanonicalCalendarEvents(
      { db: this.db, input: executorInput }, validated, stages, position
    )
    const result = await this.marked(input, this.shapeEventResult(executorInput, raw, stages))
    const page = raw as typeof raw & { page_rows?: number; page_position?: { at: string; id: string } | null }
    const pageRows = page.page_rows ?? 0
    const hasMore = result.total_count > pageRows
    return { ...result, page_has_more: hasMore, page_omitted: result.returned_count < pageRows,
      ...(missing > 0 && { unmatched_calendar_names: true }),
      ...(notices.length && { limitations: [...notices, ...result.limitations ?? []] }),
      has_disabled_matches: raw.has_disabled_matches === true,
      continuation: { supported: true, token: hasMore && page.page_position ? encodeReadCursor({ ...claims, position: page.page_position }) : null } }
  }

  /**
   * The owner-decided `calendar.next_n` shape: forward from now, ascending, LIMIT count.
   *
   * It runs over the same canonical lookup as `range` — this is one more case, not a second read
   * implementation. The window is derived from the clock and the horizon, never from question text.
   */
  async next(input: CalendarWorkspaceReadInput): Promise<CalendarCanonicalReadResult> {
    const start = this.now()
    const end = new Date(start.getTime() + CALENDAR_NEXT_HORIZON_DAYS * 86_400_000)
    const executorInput = canonicalInput(input, 'calendar_event_lookup_many')
    const payload: CalendarEventLookupManyPayload = {
      range: { start: start.toISOString(), end: end.toISOString() },
      limit: Math.min(CALENDAR_READ_EVENT_CEILING, Math.max(1, input.count)),
      ...canonicalFilterPayload(input),
    }
    const validated = validate(canonicalAgentToolSchemas.calendar_event_lookup_many, payload)
    const stages = newCalendarReadStageTimings()
    const raw = await readCanonicalCalendarEvents({ db: this.db, input: executorInput },
      { ...validated, ...(input.participantEmails ? { participant_emails: input.participantEmails } : {}) }, stages)
    return this.marked(input, this.shapeEventResult(executorInput, raw, stages))
  }

  /** Check event access, object visibility and private titles together, even for a standalone read. */
  readableEventRows(input: { tenantId: string; userId: string; refs: readonly string[] }) {
    const ids = new Set(input.refs.flatMap(ref => ref.match(EVENT_REF)?.[1]?.toLowerCase() ?? []))
    const executorInput = canonicalInput(input, 'calendar_event_lookup_one')
    return readableCalendarEvents(this.db, executorInput, [...ids])
      .where(workspaceObjectAiVisibility('calendar_event', 'ce', input.userId))
      .select('ce.id').select(privateCalendarEvent('ce').as('redacted'))
  }

  async detail(input: CalendarWorkspaceReadInput): Promise<CalendarCanonicalReadResult> {
    const eventId = input.recordRef?.match(EVENT_REF)?.[1]
    if (!eventId) {
      throw new ReadAdapterRequestError(
        'invalid_request',
        'Calendar detail record_ref must be calendar_event:<uuid>.'
      )
    }
    const executorInput = canonicalInput(input, 'calendar_event_lookup_one')
    validate(canonicalAgentToolSchemas.calendar_event_lookup_one, {
      selector_type: 'event_id',
      event_id: eventId,
    })
    const stages = newCalendarReadStageTimings()
    const raw = await this.reading(db => readCanonicalCalendarEventDetail({ db, input: executorInput }, eventId, stages))
    if (!raw) throw new ReadAdapterRequestError('not_found', 'Calendar event not found.')
    const projectionStartedAt = Date.now()
    const record = calendarPreviewRecord(
      { ...(raw as Record<string, unknown>), ref: `calendar_event:${eventId}` },
      'detail'
    )
    return this.marked(input, {
      records: [record],
      source_refs: [String(record.ref)],
      total_count: 1,
      returned_count: 1,
      limitations: [...projectionLimitations('detail'), ...(raw.limitations ?? [])],
      stage_timings: { ...stages, projection_ms: elapsedMs(projectionStartedAt) },
    })
  }

  async calendars(input: CalendarWorkspaceReadInput): Promise<CalendarCanonicalReadResult> {
    const executorInput = canonicalInput(input, 'calendar_account_list')
    const filters = input.filters ?? {}
    const payload = validate(canonicalAgentToolSchemas.calendar_account_list, {
      include_hidden: filters.include_hidden,
      include_paused_accounts: filters.include_paused_accounts,
    })
    const queryStartedAt = Date.now()
    const raw = await readCanonicalCalendars({ db: this.db, input: executorInput }, payload)
    const queryMs = elapsedMs(queryStartedAt)
    const records: CanonicalCalendarSummaryRecord[] = raw.calendars.flatMap(
      (value: CanonicalCalendarSummaryRecord): CanonicalCalendarSummaryRecord[] => {
        const id = resolveCalendarIds(executorInput, [value.ref])[0]
        return id ? [{ ...value, ref: `calendar:${id}` }] : []
      }
    )
    return {
      records,
      source_refs: records.map((record: CanonicalCalendarSummaryRecord) => String(record.ref)),
      total_count: raw.count,
      returned_count: records.length,
      // One stage, because this shape is one query. A calendar summary is eight scalar fields and
      // carries no free text, so it is not projected and reports no projection stage.
      stage_timings: { query_ms: queryMs },
    }
  }

  /**
   * The projection is the one cost this path added, so it is stamped rather than assumed cheap.
   * It runs after `readCanonicalCalendarEvents` has stamped its own four stages, which is why it
   * cannot be measured inside them.
   */
  private shapeEventResult(
    executorInput: CanonicalAgentExecutorInput,
    raw: CanonicalCalendarEventList,
    stages: CalendarReadStageTimings
  ): CalendarCanonicalReadResult {
    const projectionStartedAt = Date.now()
    const result = eventResult(executorInput, raw)
    return {
      ...result,
      stage_timings: { ...stages, projection_ms: elapsedMs(projectionStartedAt) },
    }
  }
}
