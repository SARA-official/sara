import { readInDatabaseTransaction } from '../../../../config/database-query-access'
import { protectedCalendarBusyTimes, readUpTo } from '../../../../services/lagebild/CalendarSeriesInventory'
import { calendarMarkerRefs } from '../../../../services/calendarOccurrenceRows'
import { applyTestObjectMarkers } from '../../../../services/TestObjectMarkerService'
import { calendarWritableSql } from '../../../../services/calendarWriteAccess'
import { sql } from 'kysely'
import { defaultIntegrationAccountService } from '../../../../services/DefaultIntegrationAccountService'
import { calendarSyncFacts, calendarSyncState, type CalendarSyncRow } from '../../../../services/processCatalogCalendarSync'
import { dayStartInstant, localDate } from '../../../../services/contacts/attention/rules/workingDays'
import { routineLocalTimeToDate } from '../../../../services/workflow/routineSchedule'
import { calendarAccessibleSql, calendarActiveSql, effectiveCalendarSettings } from '../../../../services/CalendarOwnerSettings'
import { readStoredSameEventGroups, type StoredCalendarGroupWindow } from '../../../../services/lagebild/CalendarIdentityService'
import { localDay } from '../../../../services/lagebild/semantics'
import {
  calendarPreparedSemanticsService,
  notFoundError,
  CalendarEventLookupManyPayload,
  loadCalendarEventRows,
  loadCalendarAttendeesByEventIds,
  requireCalendarUserId,
  buildCalendarLookupManyResult,
  computeFreeRanges,
  calendarRowStartDate,
  calendarRowEndDate,
  loadCalendarEventById,
  calendarEventResponse,
  type CanonicalAgentExecutorContext,
  type CalendarEventRow,
  isSensitiveCalendarEvent,
} from './shared'
import { calendarRef, resolveCalendarEventId, resolveCalendarIds } from './references'

export interface CalendarLookupOnePayload {
  selector_type: 'event_ref' | 'event_id'
  event_ref?: string
  event_id?: string
}

export interface CalendarLookupManyCalendarsPayload {
  include_hidden?: boolean
  include_paused_accounts?: boolean
}

type CalendarCopyRecord = Pick<ReturnType<typeof calendarEventResponse>,
  'ref' | 'starts_at' | 'ends_at' | 'is_all_day'>

async function importedTestMarkers(db: CanonicalAgentExecutorContext['db'],
  scope: { tenantId: string; userId: string }, rows: CalendarEventRow[]) {
  const local = rows.filter(row => row.source_provider === 'sara' && !isSensitiveCalendarEvent(row))
  const refs = await calendarMarkerRefs(db, scope, local.map(row => row.id))
  const marked = await applyTestObjectMarkers(db, scope.tenantId, local, row => refs.get(row.id) ?? [])
  return new Map(marked.filter(row => row.is_test).map(row => [row.id, {
    is_test: true, ...(row.test_marker_reason ? { test_marker_reason: row.test_marker_reason } : {}),
  }]))
}

function calendarCopyLimitation(window: StoredCalendarGroupWindow | null, events: CalendarCopyRecord[]) {
  if (!window) return undefined
  const outsideWindow = (day: string) => day < window.fromDay || day > window.throughDay
  const hasOutsideEvent = events.some(({ starts_at, ends_at, is_all_day }) => {
    if (is_all_day) {
      return (starts_at && outsideWindow(starts_at)) || (ends_at && outsideWindow(ends_at))
    }
    const start = Date.parse(starts_at ?? '')
    const end = Date.parse(ends_at ?? '')
    // Timed events end exclusively. All-day end dates are inclusive at ingestion.
    return (Number.isFinite(start) && outsideWindow(localDay(new Date(start), window.timeZone))) ||
      (end > start && outsideWindow(localDay(new Date(end - 1), window.timeZone)))
  })
  if (hasOutsideEvent) {
    return `Copies of one meeting across calendars are marked with same_event_group only for ${window.fromDay} to ${window.throughDay}; outside that window copies are not checked.`
  }
}

/**
 * Wall-clock of the stages inside a canonical calendar event read, in milliseconds.
 *
 * These four are the read's whole structure, and they are the four different defects a slow
 * calendar read can have: a slow window query, a slow attendee fan-out, the stored semantics
 * batch read, and CPU shaping over the loaded rows. Without the
 * split, a 24-second read is one `provider_latency_ms` on the run row and the seconds inside it are
 * unattributed -- which is the state calendar was in while email already had the split.
 *
 * A type alias rather than an interface, deliberately: the broker carries stage timings as the open
 * `ReadAdapterStageTimings` record, and only an alias gets the implicit index signature that
 * assignment needs. Declared as an interface this is a compile error at the gateway, not here.
 */
export type CalendarReadStageTimings = {
  /** The bounded window query over `calendar_event`, its joins and its window count included. */
  row_query_ms: number
  /** The attendee fan-out over the event ids the window query returned. */
  attendee_query_ms: number
  /**
   * The stored preparation and copy-group reads. Preparation and link writes run on arrival/refresh,
   * never as part of this foreground read.
   */
  semantics_ms: number
  /** Classification, dedupe, conflict detection and response shaping over the loaded rows. */
  shape_ms: number
}

/** A fresh, all-zero set of stamps. Zero means "this stage did not run", never "unknown". */
export function newCalendarReadStageTimings(): CalendarReadStageTimings {
  return { row_query_ms: 0, attendee_query_ms: 0, semantics_ms: 0, shape_ms: 0 }
}

/** Whole milliseconds since `startedAt`. Never negative, so a clock step cannot produce a lie. */
function elapsedMs(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt)
}

/**
 * `stages` is a caller-supplied sink rather than a return value on purpose: the workspace_read
 * gateway needs the split for the broker run row, and the legacy tool surface must not gain a
 * field. Omitting it leaves this function byte-identical to what it was.
 */
export function readCanonicalCalendarEvents(
  ctx: Pick<CanonicalAgentExecutorContext, 'input' | 'db'>,
  payload: CalendarEventLookupManyPayload,
  stages?: CalendarReadStageTimings,
  page?: { at: string; id: string } | null
) {
  return readImportsUpTo(ctx, payload, until => readInDatabaseTransaction(ctx.db,
    db => storedCalendarEvents({ ...ctx, db }, payload, stages, page, until), 'read committed'))
}

/** Extending an import writes. That happens between two reads, never inside one. */
function readImportsUpTo<T>(ctx: Pick<CanonicalAgentExecutorContext, 'input'>, payload: CalendarEventLookupManyPayload,
  read: (until?: Date) => Promise<T>) {
  const end = new Date(payload.range.end)
  return readUpTo(end, read, async () => {
    const { calendarService } = await import('../../../../services/CalendarService')
    await calendarService.ensureImportedRange(ctx.input.tenantId, requireCalendarUserId(ctx.input), end)
  })
}

/** Everything in here reads on the one connection of `ctx.db`. */
async function storedCalendarEvents(
  ctx: Pick<CanonicalAgentExecutorContext, 'input' | 'db'>,
  payload: CalendarEventLookupManyPayload,
  stages: CalendarReadStageTimings | undefined,
  page: { at: string; id: string } | null | undefined,
  until: Date | undefined
) {
  const rowsStartedAt = Date.now()
  const { rows, hasDisabledMatches, hiddenCount } = await loadCalendarEventRows(ctx.db, ctx.input, payload, { until, ...(page !== undefined && { page }) })
  if (stages) stages.row_query_ms = elapsedMs(rowsStartedAt)

  const activeRows = rows.filter((row) => !row.provider_cancelled_at)
  const attendeesStartedAt = Date.now()
  const attendeesByEvent = await loadCalendarAttendeesByEventIds(
    ctx.db,
    activeRows.map((row) => row.id)
  )
  if (stages) stages.attendee_query_ms = elapsedMs(attendeesStartedAt)

  const semanticsStartedAt = Date.now()
  const scope = { tenantId: ctx.input.tenantId, userId: requireCalendarUserId(ctx.input) }
  const preparedByEvent = await calendarPreparedSemanticsService.readPreparedRowsForTool({
    ...scope,
    db: ctx.db,
    rows: activeRows,
  })
  const { groups, window } = await readStoredSameEventGroups(
    ctx.db, scope, activeRows.map((row) => `calendar_event:${row.id}`)
  )
  if (stages) stages.semantics_ms = elapsedMs(semanticsStartedAt)

  const shapeStartedAt = Date.now()
  const result = buildCalendarLookupManyResult(
    ctx.input,
    payload,
    rows,
    attendeesByEvent,
    preparedByEvent,
    new Date(),
    page !== undefined,
    // Only the workspace_read gateway asks for stages. Its list replaces the detail read.
    stages !== undefined
  )
  const markers = await importedTestMarkers(ctx.db, scope, activeRows)
  const events = result.events as CalendarCopyRecord[]
  result.events = events.map((event) => {
    if (!event.ref) return event
    const eventId = resolveCalendarEventId(ctx.input, event.ref)
    const group = eventId ? groups.get(`calendar_event:${eventId}`) : undefined
    return { ...event, ...(eventId && markers.get(eventId)),
      ...(group === undefined ? {} : { same_event_group: group }) }
  })
  const copyLimitation = calendarCopyLimitation(window, events)
  const limitations = copyLimitation ? [copyLimitation] : []
  if (hiddenCount) limitations.push(
    `${hiddenCount} matching events hidden by owner preference. Repeat with include_hidden=true to include them. They still count for availability.`
  )
  if (limitations.length) result.limitations = limitations
  if (stages) stages.shape_ms = elapsedMs(shapeStartedAt)
  const last = rows.at(-1) as (typeof rows[number] & { cursor_start?: string }) | undefined
  return page === undefined ? result : { ...result,
    page_position: last?.cursor_start ? { at: last.cursor_start, id: last.id } : null,
    page_rows: rows.length, has_disabled_matches: hasDisabledMatches,
  }
}

/** Complete free windows inside the owner's configured civil working days and hours. */
function workingCalendarSlots(
  profile: { timezone?: string; working_hours?: { days?: number[] } },
  range: CalendarEventLookupManyPayload['range'],
  freeRanges: Array<{ start: string; end: string; timezone: string | null }>
) {
  const configured = profile.working_hours as { days?: unknown; from?: unknown; to?: unknown } | undefined
  const timezone = profile.timezone ?? null
  const working_hours = { source: 'user_preferences.additional_preferences.profile.working_hours',
    status: 'unconfigured' as 'unconfigured' | 'invalid' | 'configured', timezone,
    days: [] as number[], from: null as string | null, to: null as string | null }
  const slots: Array<{ index: number; start: string; end: string; timezone: string }> = []
  if (configured !== undefined && configured !== null && (typeof configured !== 'object' || Array.isArray(configured))) {
    working_hours.status = 'invalid'
    return { working_hours, slots }
  }
  if (!configured || !Array.isArray(configured.days) || configured.from === undefined || configured.to === undefined)
    return { working_hours, slots }
  if (!timezone || !configured.days.every(day => Number.isInteger(day) && day >= 0 && day <= 6) ||
      typeof configured.from !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(configured.from) ||
      typeof configured.to !== 'string' || !/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/.test(configured.to) ||
      configured.from >= configured.to) {
    working_hours.status = 'invalid'
    return { working_hours, slots }
  }
  try {
    const days = [...new Set(configured.days as number[])]
    const from = configured.from, to = configured.to
    const rangeStart = Date.parse(range.start), rangeEnd = Date.parse(range.end)
    const lastDay = localDate(range.end, timezone)
    for (let day = localDate(range.start, timezone); day <= lastDay;
      day = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) {
      if (!days.includes(new Date(`${day}T00:00:00Z`).getUTCDay())) continue
      const workStart = routineLocalTimeToDate(day, from, timezone).getTime()
      const workEnd = routineLocalTimeToDate(day, to, timezone).getTime()
      for (const free of freeRanges) {
        const start = Math.max(rangeStart, workStart, Date.parse(free.start))
        const end = Math.min(rangeEnd, workEnd, Date.parse(free.end))
        if (end > start) slots.push({ index: slots.length, start: new Date(start).toISOString(),
          end: new Date(end).toISOString(), timezone })
      }
    }
    Object.assign(working_hours, { status: 'configured', days, from, to })
  } catch {
    working_hours.status = 'invalid'
    slots.length = 0
  }
  return { working_hours, slots }
}

/** Complete stored free/busy aggregation behind the existing Broker availability read. */
export async function readCanonicalCalendarAvailability(
  ctx: Pick<CanonicalAgentExecutorContext, 'input' | 'db'>,
  payload: CalendarEventLookupManyPayload,
  now: Date,
  stages: CalendarReadStageTimings
) {
  const queryStartedAt = Date.now()
  const { rows } = await readImportsUpTo(ctx, payload, until =>
    loadCalendarEventRows(ctx.db, ctx.input, payload, { completeAvailability: true, until }))
  const occupied = await protectedCalendarBusyTimes(ctx.db, { tenantId: ctx.input.tenantId, userId: requireCalendarUserId(ctx.input) },
    Date.parse(payload.range.start), Date.parse(payload.range.end), resolveCalendarIds(ctx.input, payload.calendar_refs))
  // Time-only evidence cannot answer a question about a protected event's
  // content or status. Do not infer free slots from an incomplete search.
  const unfiltered = !payload.query_text && !payload.participant_name && !payload.participant_email &&
    (!payload.visibility || payload.visibility === 'all') && (!payload.status || payload.status === 'all')
  const covered = unfiltered ? occupied.reduce((n, span) => n + span.count, 0) : 0
  const accounts = await sql<CalendarSyncRow & { id: string }>`
    SELECT a.id::text AS id, a.provider::text AS provider, a.account_email, a.account_label,
           a.status, a.heartbeat_sync_enabled,
           ok.finished_at AS ok_finished_at, ok.started_at AS ok_started_at, ok.counters AS ok_counters,
           bad.finished_at AS bad_finished_at, bad.started_at AS bad_started_at, bad.error AS bad_error
    FROM integration_account a
    LEFT JOIN LATERAL (
      SELECT r.started_at, r.finished_at, r.counters FROM sync_run r
      WHERE r.integration_account_id=a.id AND r.tenant_id=a.tenant_id
        AND r.product='calendar' AND r.status='success'
        -- The follow-up of a single series says nothing about the whole calendar.
        AND NOT r.request_profile ? 'calendar_series_reconcile'
      ORDER BY r.started_at DESC LIMIT 1
    ) ok ON true
    LEFT JOIN LATERAL (
      SELECT r.started_at, r.finished_at, r.error FROM sync_run r
      WHERE r.integration_account_id=a.id AND r.tenant_id=a.tenant_id AND r.product='calendar'
        AND r.status IN ('error','partial')
        AND (ok.started_at IS NULL OR r.started_at>ok.started_at)
      ORDER BY r.started_at DESC LIMIT 1
    ) bad ON true
    WHERE a.tenant_id=${ctx.input.tenantId}::uuid AND a.user_id=${requireCalendarUserId(ctx.input)}::uuid
      AND a.provider IN ('google','microsoft') AND a.deleted_at IS NULL
      AND coalesce((a.enabled_products->>'calendar')::boolean,true)
    ORDER BY a.provider,a.created_at
  `.execute(ctx.db)
  const { AutomationService } = await import('../../../../services/AutomationService')
  const routineProfile = await new AutomationService().routineProfile(ctx.input.tenantId, requireCalendarUserId(ctx.input))
  stages.row_query_ms = elapsedMs(queryStartedAt)
  const shapeStartedAt = Date.now()
  const accountFacts = accounts.rows.map(row => {
    const facts = calendarSyncFacts(row)
    const syncState = calendarSyncState(row, facts.last_success_at, now.getTime())
    return { ...facts, account_status: row.status,
      sync_state: syncState, stale: syncState !== 'on' || facts.last_error_at !== null,
      age_ms: facts.last_success_at ? Math.max(0, now.getTime()-Date.parse(facts.last_success_at)) : null }
  })
  const unknownAccounts = [...new Map(rows.filter(row => row.source_provider !== 'sara' &&
    !accounts.rows.some(account => account.id === row.source_account_id)).map(row => [row.source_account_id,
      { provider: row.source_provider, account: row.account_email ?? row.account_label, stale: true }])).values()]
  // The canonical date-only values are civil dates, not UTC-midnight instants.
  let invalidTimeCount = 0
  // pg DATE values are local-midnight Date objects; preserve their civil date, not
  // the previous UTC date. Stored end_date is inclusive, as in CalendarService.
  const civilDate = (value: Date | string | null) => value instanceof Date
    ? localDate(value, Intl.DateTimeFormat().resolvedOptions().timeZone) : value
  const busyRows = rows.map(row => {
    try {
      const startDay = civilDate(row.start_date), endDay = civilDate(row.end_date ?? row.start_date)
      const exclusiveEnd = endDay ? new Date(Date.parse(`${endDay}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) : null
      const normalized = row.is_all_day ? { ...row, is_all_day: false,
        start_time: startDay ? new Date(dayStartInstant(startDay, payload.timezone ?? 'UTC')) : null,
        end_time: exclusiveEnd ? new Date(dayStartInstant(exclusiveEnd, payload.timezone ?? 'UTC')) : null } : row
      const start = calendarRowStartDate(normalized), end = calendarRowEndDate(normalized)
      if (!start || !end || !Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end <= start)
        invalidTimeCount += row.occurrence_count ?? 1
      return normalized
    } catch { invalidTimeCount += row.occurrence_count ?? 1; return row }
  })
  const examined = covered + rows.reduce((count, row) => count + (row.occurrence_count ?? 1), 0)
  const totalCount = covered + Number(rows[0]?.total_count ?? rows.length)
  const configured = covered > 0 || accounts.rows.length > 0 || rows.some(row => row.source_provider === 'sara')
  const complete = configured && totalCount === examined && invalidTimeCount === 0 && (unfiltered || !occupied.length)
  const fresh = complete && unknownAccounts.length === 0 && accountFacts.every(account => !account.stale)
  const freeRanges = complete ? computeFreeRanges(payload, busyRows, occupied) : []
  const workingSlots = workingCalendarSlots(routineProfile, payload.range, freeRanges)
  const result = { status: !complete ? 'unavailable' as const : fresh ? 'available' as const : 'partial' as const,
    basis: 'stored_events' as const, range: payload.range, timezone: payload.timezone ?? 'UTC',
    read_at: now.toISOString(), coverage_complete: complete, fresh,
    events_examined_count: examined, matching_event_count: totalCount,
    invalid_time_count: invalidTimeCount, unknown_accounts: unknownAccounts,
    accounts: accountFacts, free_ranges: freeRanges, ...workingSlots,
    scope: { query: payload.query_text ?? null, participant_email: payload.participant_email ?? null,
      participant_name: payload.participant_name ?? null, include_all_day: payload.include_all_day !== false,
      status: payload.status ?? 'all', visibility: payload.visibility ?? 'all' },
  }
  stages.shape_ms = elapsedMs(shapeStartedAt)
  return result
}

export async function readCanonicalCalendarEventDetail(
  ctx: Pick<CanonicalAgentExecutorContext, 'input' | 'db'>,
  eventId: string,
  stages?: CalendarReadStageTimings
) {
  const rowStartedAt = Date.now()
  const row = await loadCalendarEventById(ctx.db, ctx.input, eventId)
  if (stages) stages.row_query_ms = elapsedMs(rowStartedAt)
  if (!row) return null

  const attendeesStartedAt = Date.now()
  const attendeesByEvent = await loadCalendarAttendeesByEventIds(ctx.db, [row.id])
  if (stages) stages.attendee_query_ms = elapsedMs(attendeesStartedAt)

  const semanticsStartedAt = Date.now()
  const scope = { tenantId: ctx.input.tenantId, userId: requireCalendarUserId(ctx.input) }
  const preparedByEvent = await calendarPreparedSemanticsService.readPreparedRowsForTool({
    ...scope,
    db: ctx.db,
    rows: [row],
  })
  const ref = `calendar_event:${row.id}`
  const { groups, window } = await readStoredSameEventGroups(ctx.db, scope, [ref])
  if (stages) stages.semantics_ms = elapsedMs(semanticsStartedAt)

  const shapeStartedAt = Date.now()
  const response = calendarEventResponse(
    ctx.input,
    row,
    attendeesByEvent.get(row.id) ?? [],
    true,
    preparedByEvent.get(row.id)
  )
  const group = groups.get(ref)
  const markers = await importedTestMarkers(ctx.db, scope, [row])
  const copyLimitation = calendarCopyLimitation(window, [response])
  if (stages) stages.shape_ms = elapsedMs(shapeStartedAt)
  return {
    ...response,
    ...markers.get(row.id),
    ...(group === undefined ? {} : { same_event_group: group }),
    ...(copyLimitation ? { limitations: [copyLimitation] } : {}),
  }
}

interface DefaultCalendarCandidate {
  id: string
  source_account_id: string | null
  source_provider: string
  attributes: unknown
}

/** The provider primary calendar used by writes without an explicit calendar selection. */
export async function resolveDefaultCalendarId(
  ctx: Pick<CanonicalAgentExecutorContext, 'input' | 'db'>,
  candidates?: DefaultCalendarCandidate[]
): Promise<string | null> {
  const userId = requireCalendarUserId(ctx.input)
  const resolved = await defaultIntegrationAccountService.resolveDefaultAccount(
    ctx.input.tenantId, userId, 'calendar'
  )
  if (resolved.state !== 'available') return null
  const rows = candidates ?? await ctx.db
    .selectFrom('external_container')
    .select(['id', 'source_account_id', 'source_provider', 'attributes'])
    .where('tenant_id', '=', ctx.input.tenantId)
    .where('user_id', '=', userId)
    .where('product', '=', 'calendar')
    .where('deleted_at', 'is', null)
    .where('source_account_id', '=', resolved.account.id)
    .execute()
  return rows.find(row => {
    if (row.source_account_id !== resolved.account.id || row.source_provider !== resolved.account.provider) return false
    const attributes = (row.attributes ?? {}) as Record<string, unknown>
    return row.source_provider === 'microsoft'
      ? attributes.isDefaultCalendar === true
      : row.source_provider === 'google' && attributes.primary === true
  })?.id ?? null
}

export async function readCanonicalCalendars(
  ctx: Pick<CanonicalAgentExecutorContext, 'input' | 'db'>,
  payload: CalendarLookupManyCalendarsPayload
) {
  const userId = requireCalendarUserId(ctx.input)
  let query: any = ctx.db
    .selectFrom('external_container as ec')
    .leftJoin('integration_account as ia', 'ia.id', 'ec.source_account_id')
    .select([
      'ec.id',
      'ec.source_provider',
      'ec.source_account_id',
      'ec.source_container_id',
      'ec.name',
      'ec.attributes',
      'ec.owner_settings',
      'ec.sync_state',
      'ia.account_label',
      'ia.account_email',
      'ia.is_primary',
      'ia.status as account_status',
      calendarWritableSql().as('writable'),
    ])
    .where('ec.tenant_id', '=', ctx.input.tenantId)
    .where('ec.user_id', '=', userId)
    .where('ec.product', '=', 'calendar')
    .where('ec.deleted_at', 'is', null)
    .where(calendarAccessibleSql('ec'))

  if (payload.include_paused_accounts !== true) {
    query = query.where((eb: any) =>
      eb.or([eb('ia.status', '=', 'active'), eb('ec.source_provider', '=', 'sara')])
    )
  }

  if (payload.include_hidden !== true) query = query.where(calendarActiveSql('ec'))
  const rows = await query.orderBy('ia.is_primary', 'desc').orderBy('ec.name', 'asc').execute()
  const defaultCalendarId = await resolveDefaultCalendarId(ctx, rows)
  const calendars = rows
    .map((row: any) => {
      const settings = effectiveCalendarSettings({ name: row.name || 'Calendar', owner_settings: row.owner_settings })
      const visibleByDefault = settings.enabled
      const writable = row.writable === true
      return {
        ref: calendarRef(ctx.input, row.id),
        source_provider: row.source_provider,
        name: settings.display_name,
        description: settings.description,
        account_label: row.account_label ?? null,
        account_status: row.account_status ?? null,
        is_primary_account: Boolean(row.is_primary),
        is_default: row.id === defaultCalendarId,
        writable,
        ...(row.source_provider === 'caldav' && { can_create: visibleByDefault && row.account_status === 'active' &&
          row.attributes?.canCreate === true && row.attributes?.owner === true }),
        visible_by_default: visibleByDefault,
        enabled: visibleByDefault,
        weight: settings.weight,
        sync_state: row.sync_state ?? null,
      }
    })
    .filter((calendar: any) => payload.include_hidden === true || calendar.visible_by_default)
    // Stable sorting preserves the existing primary-account/name order for ties.
    .sort((a: any, b: any) => b.weight - a.weight || Number(b.is_default) - Number(a.is_default))

  return { count: calendars.length, calendars }
}

export async function executeCanonicalAgentCalendarTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input, db, parsed } = ctx

  switch (input.toolName) {
    case 'calendar_event_lookup_many': {
      const payload = parsed.data as CalendarEventLookupManyPayload
      return JSON.stringify(await readCanonicalCalendarEvents(ctx, payload), null, 2)
    }

    case 'calendar_event_lookup_one': {
      const payload = parsed.data as CalendarLookupOnePayload
      const eventId =
        payload.selector_type === 'event_id'
          ? (payload.event_id ?? null)
          : resolveCalendarEventId(input, payload.event_ref ?? '')
      if (!eventId) {
        return notFoundError('Calendar event reference not found in the active run.')
      }
      const result = await readCanonicalCalendarEventDetail(ctx, eventId)
      if (!result) {
        return notFoundError('Calendar event not found')
      }
      return JSON.stringify(result, null, 2)
    }

    case 'calendar_account_list': {
      const payload = parsed.data as CalendarLookupManyCalendarsPayload
      return JSON.stringify(await readCanonicalCalendars(ctx, payload), null, 2)
    }

    default:
      return null
  }
}
