import { PRIVATE_EVENT_SEARCH_NOTE } from '../../db/repositories/privateCalendarEvents'
import type { UiLocale } from '@sara/contracts'
import {
  buildReadAdapterResult,
  type ReadAdapter,
  type ReadAdapterAuthority,
  type ReadAdapterResult,
  type ReadAdapterStageTimings,
  ReadAdapterRequestError,
  type WorkspaceReadInputBase,
} from './ReadAdapter'
import type { WorkspaceReadInput } from './ReadAdapterRegistry'
import type { CalendarSyncGapScope } from '../calendarSyncGaps'
import type { ToolBrokerIntent } from '../../toolbroker/types'

export const CALENDAR_READ_DOMAIN = 'calendar'

const ENABLED_CALENDAR_SCOPE_PHRASE = {
  en: 'from your enabled calendars',
  de: 'aus deinen eingeschalteten Kalendern',
} satisfies Record<UiLocale, string>

export const ENABLED_CALENDAR_EVENT_SCOPE =
  `Qualify the visible calendar answer with the phrase for the reply language: ${JSON.stringify(ENABLED_CALENDAR_SCOPE_PHRASE)}. Only events from enabled calendars were returned.`

export type CalendarReadMode = 'next' | 'range' | 'detail' | 'calendars'

export interface WorkspaceReadTimeRange {
  start: string
  end: string
}

/**
 * The calendar filters the canonical lookup actually honours, named one by one.
 *
 * They used to arrive as an untyped record and were read through an eight-key allow-list inside the
 * gateway, so a model inventing a ninth key got a successful call that ignored it. Naming them here
 * is what turns that into a schema error.
 */
export interface CalendarReadFilters {
  calendar_names?: string[]
  status?: 'confirmed' | 'tentative' | 'cancelled' | 'all'
  visibility?: 'default' | 'public' | 'private' | 'confidential' | 'all'
  intent?: 'overview' | 'preparation' | 'availability' | 'find'
  timezone?: string
  participant_email?: string
  participant_name?: string
  include_cancelled?: boolean
  include_all_day?: boolean
  /** Event lookup includes personally hidden rows only on enabled calendars. */
  include_hidden?: boolean
  /** Calendar directory only. */
  include_paused_accounts?: boolean
}

export interface CalendarWorkspaceReadInput extends WorkspaceReadInputBase {
  domain: typeof CALENDAR_READ_DOMAIN
  readMode: CalendarReadMode
  /** Required for readMode=range. Never derived from question text. */
  timeRange?: WorkspaceReadTimeRange
  /** Required for readMode=detail. */
  recordRef?: string
  query?: string
  cursor?: string
  filters?: CalendarReadFilters
  /** Server only, read_mode next: events with any of these addresses among the participants, without those AI may not use. */
  participantEmails?: string[]
  /** Server only: what filters.intent="preparation" may bring along. A kind without `true` is not read. */
  contextAccess?: ToolBrokerIntent['calendar_context_access']
}

export interface CalendarCanonicalReadResult {
  records: Array<Record<string, unknown>>
  source_refs: string[]
  total_count: number
  returned_count: number
  /**
   * What the shaping of these records took away, stated by the code that took it away. Coverage
   * limitations are the adapter's own (below); this is the gateway's, and the two are concatenated
   * rather than merged, so neither can silently drop the other's.
   */
  limitations?: string[]
  /** One derived stored availability aggregate, independent of the event-preview count. */
  availability?: { coverage_complete: boolean; fresh: boolean }
  /** Absent for a shape that reports no stages, which is not the same as a shape that was fast. */
  stage_timings?: ReadAdapterStageTimings
  continuation?: { supported: boolean; token: string | null }
  page_has_more?: boolean
  page_omitted?: boolean
  unmatched_calendar_names?: boolean
  has_disabled_matches?: boolean
}

export interface CalendarCanonicalReadGateway {
  search(input: CalendarWorkspaceReadInput): Promise<CalendarCanonicalReadResult>
  /** Forward from now, ascending, bounded by an internal horizon the caller never supplies. */
  next(input: CalendarWorkspaceReadInput): Promise<CalendarCanonicalReadResult>
  detail(input: CalendarWorkspaceReadInput): Promise<CalendarCanonicalReadResult>
  calendars(input: CalendarWorkspaceReadInput): Promise<CalendarCanonicalReadResult>
}

function authority(): ReadAdapterAuthority {
  return {
    entity: 'calendar_event',
    source_of_truth: 'canonical-calendar-tool-read-paths',
    tenant_scoped: true,
    read_path: 'canonical_domain_service',
  }
}

/**
 * The most events one calendar read can return, whatever `count` says.
 *
 * Not this domain's choice: `calendar_event_lookup_many` bounds its `limit` at 50
 * (`schemas.ts`, `calendarEventLookupManySchema`) and that tool is a model-facing capability of its
 * own, so raising it is a different, reviewed change. The workspace schema advertises `count` up to
 * 100 because the provider-safe projection publishes ONE bound for all nine domains, and the gateway
 * clamped the difference away in silence (doc 53B point 12). Named here so the clamp is disclosed by
 * the read that performs it, and stated in `count`'s own description so the model learns it before
 * it asks.
 */
export const CALENDAR_READ_EVENT_CEILING = 50

/**
 * How far ahead `read_mode=next` looks.
 *
 * The canonical lookup requires a range, and "what is next" supplies none — so the horizon is an
 * implementation bound, not a model input, and it is disclosed rather than assumed away: a `next`
 * read that does not fill its count says the horizon is where it stopped. A year is far past the
 * distance any "what is coming up" question means.
 */
export const CALENDAR_NEXT_HORIZON_DAYS = 365

function limitation(input: {
  totalCount: number
  returnedCount: number
  requestedCount: number
}): string[] {
  // Said whenever the clamp actually bit, whether or not anything was left over: a request for 80
  // events served with 50 has had its request silently rewritten, and that is worth a sentence even
  // when the calendar held only 50.
  const clamped =
    input.requestedCount > CALENDAR_READ_EVENT_CEILING
      ? [
          `This read returns at most ${CALENDAR_READ_EVENT_CEILING} events per call, so count=${input.requestedCount} was served as ${CALENDAR_READ_EVENT_CEILING}. Ask for a narrower time_range rather than a higher count.`,
        ]
      : []
  if (input.returnedCount < Math.min(input.totalCount, input.requestedCount)) {
    return [
      ...clamped,
      'The canonical calendar read omitted records while shaping the bounded response.',
    ]
  }
  if (input.totalCount > input.returnedCount) {
    return [
      ...clamped,
      `${input.totalCount} calendar records match; ${input.returnedCount} are in this window. This read has no continuation token and serves at most ${CALENDAR_READ_EVENT_CEILING} events per call: the only way to the rest is a narrower time_range. Do not state a total or a negative over this window.`,
    ]
  }
  return clamped
}

/**
 * Calendar-specific validation and normalization. Retrieval itself remains owned by the canonical
 * calendar tool read paths behind CalendarCanonicalReadGateway.
 *
 * The adapter does not compute the tri-state; it reports what it ran and what it covered and the
 * shared rule decides.
 */
export class CalendarReadAdapter implements ReadAdapter<
  CalendarWorkspaceReadInput,
  Record<string, unknown>
> {
  readonly entity = CALENDAR_READ_DOMAIN

  constructor(
    private readonly gateway: CalendarCanonicalReadGateway,
    /** Adds the context of filters.intent="preparation" to a page that was already read. */
    readonly prepare?: (
      page: ReadAdapterResult<Record<string, unknown>>, input: CalendarWorkspaceReadInput,
      read: (input: WorkspaceReadInput) => Promise<ReadAdapterResult<Record<string, unknown>>>,
      /** The time each context reader may take. */
      timeoutMs?: number,
    ) => Promise<ReadAdapterResult<Record<string, unknown>>>,
    /** What the stored copy is missing, nothing while every calendar is synced. */
    private readonly syncGaps: (scope: { tenantId: string; userId: string }, looked: CalendarSyncGapScope) => Promise<string[]> = async () => []
  ) {}

  /** The time this read looked at. A next read that filled its count did not look past its last event. */
  private looked(input: CalendarWorkspaceReadInput, result: CalendarCanonicalReadResult): CalendarSyncGapScope {
    if (input.readMode === 'range') return { range: input.timeRange }
    if (input.readMode === 'detail') return { eventId: input.recordRef!.slice(input.recordRef!.indexOf(':') + 1) }
    if (input.readMode !== 'next') return {}
    const last = result.total_count > result.returned_count ? result.records.at(-1)?.starts_at : undefined
    const start = new Date()
    return { range: { start: start.toISOString(), end: typeof last === 'string' ? last
      : new Date(start.getTime() + CALENDAR_NEXT_HORIZON_DAYS * 86_400_000).toISOString() } }
  }

  async read(
    input: CalendarWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    let queryShape: string
    let result: CalendarCanonicalReadResult

    // Conditional requiredness cannot be expressed inside a discriminated-union member, so it is
    // enforced here and names the exact field. Still a hard failure, never a silent default.
    if (input.cursor && (input.readMode !== 'range' || input.filters?.intent === 'availability')) {
      throw new ReadAdapterRequestError('invalid_request', 'Calendar continuation is supported only for event range reads.')
    }
    switch (input.readMode) {
      case 'next':
        queryShape = 'calendar.next_n'
        result = await this.gateway.next(input)
        break
      case 'range':
        if (!input.timeRange) {
          throw new ReadAdapterRequestError(
            'invalid_request',
            'workspace_read calendar read_mode=range requires time_range.start and time_range.end. For upcoming events without a window, use read_mode=next.'
          )
        }
        queryShape = 'calendar.range_search'
        result = await this.gateway.search(input)
        break
      case 'detail':
        if (!input.recordRef) {
          throw new ReadAdapterRequestError(
            'invalid_request',
            'workspace_read calendar read_mode=detail requires record_ref.'
          )
        }
        queryShape = 'calendar.event_detail'
        result = await this.gateway.detail(input)
        break
      case 'calendars':
        queryShape = 'calendar.calendars'
        result = await this.gateway.calendars(input)
        break
      default:
        throw new ReadAdapterRequestError(
          'invalid_request',
          "workspace_read calendar read_mode must be 'next', 'range', 'detail', or 'calendars'."
        )
    }

    const gaps = await this.syncGaps({ tenantId: input.tenantId, userId: input.userId }, {
      ...this.looked(input, result),
      ...(input.contextAccess?.mail === true ? {} : { omitAccountNames: true }),
    })
    if (result.availability) return buildReadAdapterResult({
      records: result.records, sourceRefs: result.source_refs, examinedCount: 1,
      hasMore: false, predicateExhausted: result.availability.coverage_complete,
      negativeClaimsAllowed: false, derivedViewCurrent: result.availability.fresh && !gaps.length,
      limitations: [...gaps, ...(result.limitations ?? [])], authority: authority(), queryShape,
      answerContract: input.answerContract, continuation: { supported: false, token: null },
      stageTimings: result.stage_timings,
    })
    const hasMore = result.page_has_more ?? result.total_count > result.returned_count
    const exhausted = !hasMore && !result.page_omitted && !result.unmatched_calendar_names
    const calendarLimitations: string[] = input.query || input.filters?.participant_name || input.filters?.participant_email ? [PRIVATE_EVENT_SEARCH_NOTE] : []
    if (input.readMode === 'next' && (input.filters?.participant_name || input.filters?.participant_email)) {
      calendarLimitations.push(
        'This participant read covers upcoming events only. Past events were not examined. Use read_mode=range with both time bounds and the same participant to inspect them.'
      )
    }
    if (input.readMode === 'range' && (input.filters?.participant_name || input.filters?.participant_email) &&
        (input.filters?.include_cancelled || input.filters?.status === 'cancelled')) {
      calendarLimitations.push(
        'Removed events appear only with retained provider cancellation evidence. Their cancelled_at is the recorded cancellation time, not the scheduled start. Their original event details are unavailable.' +
          (input.query ? ' Text search matches only the visible titles of these cancellations.' : '')
      )
    }
    return buildReadAdapterResult({
      records: result.records,
      sourceRefs: result.source_refs,
      examinedCount: result.total_count,
      hasMore,
      // The canonical lookup returns its whole matching set for the window it was given, so
      // reaching the end of it is reaching the end of the predicate.
      predicateExhausted: exhausted,
      negativeClaimsAllowed: exhausted && !gaps.length,
      ...(gaps.length ? { derivedViewCurrent: false } : {}),
      limitations: [
        ...gaps,
        ...calendarLimitations,
        ...(result.has_disabled_matches ? [ENABLED_CALENDAR_EVENT_SCOPE] : []),
        ...(result.continuation?.supported ? (result.page_omitted ? ['Some matching calendar records were omitted by the canonical event shaping.'] : []) : limitation({
          totalCount: result.total_count,
          returnedCount: result.returned_count,
          requestedCount: input.count,
        })),
        ...(result.limitations ?? []),
      ],
      authority: authority(),
      queryShape,
      answerContract: input.answerContract,
      continuation: result.continuation ?? { supported: false, token: null },
      stageTimings: result.stage_timings,
    })
  }
}
