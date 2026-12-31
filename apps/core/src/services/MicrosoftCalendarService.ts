import { microsoftCalendarPreferHeader, type MicrosoftCalendarIdType } from './microsoftCalendarIdentity'
/**
 * Microsoft Graph Calendar API Service
 *
 * Handles Outlook calendar operations:
 * - List events (with time range filtering)
 * - Create, update, delete events
 * - Sync events to database
 *
 * Reference: https://learn.microsoft.com/en-us/graph/api/resources/event
 *
 * Created: 2026-02-06
 */

import { RetryHandlerOptions, type Client } from '@microsoft/microsoft-graph-client'
import { createMicrosoftGraphClient } from './MicrosoftEmailService'
import { createHash } from 'node:crypto'
import { presentPersonMaySendMail } from './GuestAccessService'
import { OperationError } from '../utils/errors'

function createGraphClient(accessToken: string): Client {
  return createMicrosoftGraphClient(accessToken)
}

export interface CalendarEvent {
  id: string
  provider_event_id: string
  title: string
  description?: string
  start_time: Date
  end_time: Date
  all_day: boolean
  location?: string
  meeting_url?: string
  conference_data?: any
  status: 'confirmed' | 'tentative' | 'cancelled'
  recurrence_rule?: string
  time_zone?: string
  series_verified?: boolean
  series_calendar_id?: string
  recurrence_exceptions?: Date[]
  attendees?: CalendarAttendee[]
}

export interface CalendarAttendee {
  email: string
  name?: string
  is_required?: boolean
  response_status: 'accepted' | 'declined' | 'tentative' | 'needs_action'
  is_organizer: boolean
  comment?: string
}

export interface SyncResult {
  success: boolean
  events_created: number
  events_updated: number
  events_deleted: number
  errors: string[]
}

export interface MicrosoftCalendarTarget {
  /** Connected account's provider user id. This is never the literal string `primary`. */
  userId: string
  /** Provider calendar id; omitted or `primary` addresses that user's primary calendar. */
  calendarId?: string | null
  /** Derived by the canonical caller from this account’s committed calendar cursor. */
  idType?: MicrosoftCalendarIdType
}

export interface MicrosoftCalendarCreateOptions {
  authorizeSeriesCalendar?: (calendarId: string) => Promise<boolean>
  /** Server-derived CoreEngine step identity. Never accept this from a model-facing payload. */
  idempotencyKey?: string
}

export function microsoftCalendarTransactionIdForIdempotencyKey(idempotencyKey: string): string {
  const hex = createHash('sha256')
    .update(`sara-calendar-create:${idempotencyKey}`)
    .digest('hex')
    .slice(0, 32)
    .split('')
  hex[12] = '4'
  hex[16] = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)
  const value = hex.join('')
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`
}

export function microsoftCalendarEventsPath(target: MicrosoftCalendarTarget | string): string {
  const normalized = typeof target === 'string' ? { userId: target, calendarId: undefined } : target
  const userId = normalized.userId.trim()
  if (!userId || userId.toLowerCase() === 'primary') {
    throw new Error('A connected Microsoft provider user id is required for calendar writes.')
  }
  const userPath = `/users/${encodeURIComponent(userId)}`
  const calendarId = normalized.calendarId?.trim()
  if (!calendarId || calendarId.toLowerCase() === 'primary') {
    return `${userPath}/calendar/events`
  }
  return `${userPath}/calendars/${encodeURIComponent(calendarId)}/events`
}

function providerHttpStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null
  const record = error as Record<string, unknown>
  const response =
    record.response && typeof record.response === 'object'
      ? (record.response as Record<string, unknown>)
      : null
  for (const candidate of [record.statusCode, record.status, response?.status]) {
    const status = Number(candidate)
    if (Number.isInteger(status) && status >= 100 && status <= 599) return status
  }
  return null
}

const weekdays = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday']
const ordinals = new Map([[1,'first'],[2,'second'],[3,'third'],[4,'fourth'],[-1,'last']])
function unrepresentable(): never {
  throw new OperationError('Outlook cannot represent this recurrence without changing its dates.', 'VALIDATION_ERROR', 400)
}
function graphDay(value: string) {
  return weekdays.find(name => name.slice(0,2).toUpperCase() === value) ?? unrepresentable()
}
function positive(value: string) {
  if (!/^\+?\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) unrepresentable()
  return Number(value)
}

/** Graph patterns use local civil dates, including across daylight-saving changes.
 * Reject any unrepresented RRULE field before the first provider mutation. */
export function microsoftSeriesCreateFields(event: Partial<CalendarEvent>) {
  const { start_time:start, end_time:end, all_day:allDay, recurrence_rule:rule } = event
  if (!start || !end || !(start < end) || !rule?.startsWith('RRULE:') || (!allDay && !event.time_zone)) unrepresentable()
  const zone = event.time_zone || 'UTC'
  const format = new Intl.DateTimeFormat('sv-SE', { timeZone:zone, year:'numeric', month:'2-digit',
    day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23' })
  const wall = (date: Date) => {
    if (allDay) return date.toISOString().slice(0,10) + 'T00:00:00.000'
    const parts = Object.fromEntries(format.formatToParts(date).map(part => [part.type,part.value]))
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}.${String(date.getUTCMilliseconds()).padStart(3,'0')}`
  }
  const first = wall(start), last = wall(end), startDate = first.slice(0,10)
  if (last <= first) unrepresentable()
  const fields = new Map<string,string>()
  for (const component of rule.slice(6).toUpperCase().split(';')) {
    const pair = /^([A-Z]+)=([^=;]+)$/.exec(component)
    if (!pair || fields.has(pair[1]!)) unrepresentable()
    fields.set(pair[1]!,pair[2]!)
  }
  const take = (key: string) => { const value = fields.get(key); fields.delete(key); return value }
  const frequency = take('FREQ'), interval = positive(take('INTERVAL') ?? '1')
  const count = take('COUNT'), until = take('UNTIL')
  const date = new Date(startDate + 'T00:00:00Z')
  const pattern: Record<string,unknown> = { interval }
  const byDay = take('BYDAY')
  const weekStart = graphDay(take('WKST') ?? 'MO')
  if (frequency === 'DAILY' && !byDay) pattern.type = 'daily'
  else if (frequency === 'WEEKLY' || (frequency === 'DAILY' && interval === 1 && byDay)) {
    const days = byDay ? byDay.split(',').map(graphDay) : [weekdays[date.getUTCDay()]!]
    if (!days.includes(weekdays[date.getUTCDay()]!)) unrepresentable()
    Object.assign(pattern,{ type:'weekly', daysOfWeek:[...new Set(days)], firstDayOfWeek:weekStart })
  } else if (frequency === 'MONTHLY' || frequency === 'YEARLY') {
    const yearly = frequency === 'YEARLY', period = yearly ? 'Yearly' : 'Monthly'
    const month = yearly ? take('BYMONTH') : undefined
    if (yearly) {
      if (!month && (byDay || fields.has('BYMONTHDAY'))) unrepresentable()
      pattern.month = month ? positive(month) : date.getUTCMonth()+1
      if (pattern.month !== date.getUTCMonth()+1) unrepresentable()
    }
    const day = date.getUTCDate()
    const requestedDay = take('BYMONTHDAY')
    if (byDay || requestedDay === '-1') {
      if (byDay && requestedDay) unrepresentable()
      const position = take('BYSETPOS')
      const matches = byDay?.split(',').map(value => /^([+-]?\d+)?([A-Z]{2})$/.exec(value) ?? unrepresentable())
      if ((position && !/^[+-]?\d+$/.test(position)) || (position && requestedDay) ||
          matches?.some(m => m[1] && (position || matches.length > 1))) unrepresentable()
      const index = Number(requestedDay ?? matches?.[0]?.[1] ?? position)
      const daysOfWeek = matches ? [...new Set(matches.map(m => graphDay(m[2]!)))] : weekdays
      const candidates = []
      const daysInMonth = new Date(Date.UTC(date.getUTCFullYear(),date.getUTCMonth()+1,0)).getUTCDate()
      for (let d=1;d<=daysInMonth;d++) {
        const weekday = new Date(Date.UTC(date.getUTCFullYear(),date.getUTCMonth(),d)).getUTCDay()
        if (daysOfWeek.includes(weekdays[weekday]!)) candidates.push(d)
      }
      if (!ordinals.has(index) || candidates.at(index === -1 ? -1 : index-1) !== day) unrepresentable()
      Object.assign(pattern,{ type:'relative'+period, daysOfWeek, index:ordinals.get(index) })
    } else {
      const dayOfMonth = positive(requestedDay ?? String(day))
      if (dayOfMonth !== day) unrepresentable()
      Object.assign(pattern,{type:'absolute'+period,dayOfMonth})
    }
  } else unrepresentable()
  const range: Record<string,unknown> = { startDate, recurrenceTimeZone:zone, type:'noEnd' }
  if (fields.size || (until && count)) unrepresentable()
  if (count) Object.assign(range,{type:'numbered',numberOfOccurrences:positive(count)})
  if (until) {
    const parts = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z)?$/.exec(until)
    if (!parts || (allDay && parts[4])) unrepresentable()
    const iso = `${parts[1]}-${parts[2]}-${parts[3]}T${parts[4]??'00'}:${parts[5]??'00'}:${parts[6]??'00'}Z`
    const limit = new Date(iso)
    if (!Number.isFinite(+limit) || limit.toISOString().replace('.000Z','Z') !== iso) unrepresentable()
    const stamp = parts[4] ? wall(limit) : iso
    let endDate = stamp.slice(0,10)
    // An inclusive UTC cutoff before this day's local start excludes the day.
    if (parts[4] && stamp.slice(11) < first.slice(11))
      endDate = new Date(Date.parse(endDate)-86400000).toISOString().slice(0,10)
    if (endDate < startDate) unrepresentable()
    Object.assign(range,{type:'endDate',endDate})
  }
  return { start:{dateTime:first,timeZone:zone},end:{dateTime:last,timeZone:zone},recurrence:{pattern,range} }
}

function sameSeries(created: any, current: any, expected: ReturnType<typeof microsoftSeriesCreateFields>, event: Partial<CalendarEvent>) {
  const equalFields = (actual: any, wanted: Record<string,unknown>) => Object.entries(wanted).every(([key,value]) =>
    Array.isArray(value) ? Array.isArray(actual?.[key]) && JSON.stringify([...actual[key]].sort()) === JSON.stringify([...value].sort())
      : actual?.[key] === value)
  const sameTime = (actual: any, wanted: { dateTime:string; timeZone:string }) =>
    actual?.timeZone === wanted.timeZone && Date.parse(actual.dateTime+'Z') === Date.parse(wanted.dateTime+'Z')
  return current?.id === created.id && current.type === 'seriesMaster' && current.isCancelled === false &&
    current.isOrganizer === true && current.isAllDay === !!event.all_day && current.subject === event.title &&
    Array.isArray(current.attendees) && !current.attendees.length &&
    sameTime(current.start,expected.start) && sameTime(current.end,expected.end) &&
    equalFields(current.recurrence?.pattern,expected.recurrence.pattern) &&
    equalFields(current.recurrence?.range,expected.recurrence.range)
}

export class MicrosoftCalendarService {
  /** Read the mailbox copy, including overrides outside the rolling calendar view. */
  async decisionSnapshot(token: string, idType: MicrosoftCalendarIdType, calendarId: string,
    masterId: string, eventId: string, recurring: boolean, after: boolean) {
    const client = createGraphClient(token)
    const path = `/me/calendars/${encodeURIComponent(calendarId)}`
    const request = (url: string) => client.api(url).header('Prefer', microsoftCalendarPreferHeader(idType))
    const calendar = await request(path).select('id,name,owner,canEdit').get()
    if (calendar?.id !== calendarId) throw new Error('Calendar unavailable')
    const fields = 'id,changeKey,iCalUId,type,subject,seriesMasterId,originalStart,start,end,isAllDay,isCancelled,isOrganizer,organizer,attendees,responseStatus,recurrence,isReminderOn,reminderMinutesBeforeStart,originalStartTimeZone,occurrenceId'
    const read = async (id: string, expand = false) => {
      const endpoint = request(`${path}/events/${encodeURIComponent(id)}`)
      try {
        const event = expand
          ? await endpoint.select(fields + ',exceptionOccurrences,cancelledOccurrences').expand('exceptionOccurrences').get()
          : await endpoint.select(fields).get()
        if (event?.id !== id) throw new Error('Microsoft event identity changed')
        const zone = event.originalStartTimeZone || event.recurrence?.range?.recurrenceTimeZone
        if (event.isAllDay && zone && zone !== 'UTC') {
          if (!/^[a-zA-Z0-9 ._+:/()-]+$/.test(zone)) throw new Error('Invalid Microsoft event time zone')
          const wall = await client.api(`${path}/events/${encodeURIComponent(id)}`)
            .header('Prefer', microsoftCalendarPreferHeader(idType).replace('"UTC"', `"${zone}"`))
            .select('id,changeKey,start,end').get()
          if (wall?.id !== id || wall.changeKey !== event.changeKey || !wall.start?.dateTime || !wall.end?.dateTime)
            throw new Error('Microsoft all-day event changed')
          event.start = wall.start
          event.end = wall.end
        }
        return event
      } catch (error) {
        if (!after || providerHttpStatus(error) !== 404) throw error
        // A missing item in a calendar may have been moved. Check the mailbox and calendar too.
        try {
          await request(`/me/events/${encodeURIComponent(id)}`).select('id').get()
          throw new Error('Microsoft event moved')
        } catch (mailboxError) {
          if (providerHttpStatus(mailboxError) !== 404) throw mailboxError
        }
        if ((await request(path).select('id,canEdit').get())?.canEdit !== true)
          throw new Error('Microsoft calendar access changed')
        return undefined
      }
    }
    const master = await read(masterId, recurring)
    const exceptions: any[] = []
    const cancelled: string[] = []
    if (master && recurring && !master.isCancelled) {
      if (!Array.isArray(master.exceptionOccurrences) || !Array.isArray(master.cancelledOccurrences))
        throw new Error('Incomplete Microsoft exception inventory')
      const members = [...master.exceptionOccurrences]
      const pages = new Set<string>()
      let next = master['exceptionOccurrences@odata.nextLink']
      while (next != null) {
        const url = new URL(next)
        if (url.origin !== 'https://graph.microsoft.com' || url.username || url.password || url.hash ||
            !url.pathname.endsWith('/exceptionOccurrences') || pages.has(next))
          throw new Error('Invalid Microsoft exceptions continuation')
        pages.add(next)
        const page = await request(next).get()
        if (!Array.isArray(page?.value)) throw new Error('Incomplete Microsoft exception page')
        members.push(...page.value)
        next = page['@odata.nextLink']
      }
      for (const member of members) {
        if (!member.id) throw new Error('Missing Microsoft exception identity')
        const event = !member.isAllDay && member.changeKey && Array.isArray(member.attendees) && member.originalStart &&
          typeof member.isReminderOn === 'boolean' ? member : await read(member.id)
        if (!event || event.seriesMasterId !== masterId || event.type !== 'exception')
          throw new Error('Microsoft exception changed series')
        exceptions.push(event)
      }
      for (const id of master.cancelledOccurrences) {
        if (typeof id !== 'string' || !/\.\d{4}-\d{2}-\d{2}$/.test(id))
          throw new Error('Missing Microsoft cancellation slot')
        cancelled.push(id.slice(-10))
      }
    }
    const occurrence = masterId === eventId ? master : await read(eventId)
    return { calendar, master, occurrence, exceptions, cancelled }
  }

  async applyDecision(token: string, idType: MicrosoftCalendarIdType, calendarId: string,
    eventId: string, etag: string, operation: 'delete' | 'cancel' | 'decline' | 'patch',
    body: Record<string, unknown>) {
    const path = `/me/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`
    const action = operation === 'cancel' || operation === 'decline'
    const request = createGraphClient(token).api(action ? `${path}/${operation}` : path)
      .header('Prefer', microsoftCalendarPreferHeader(idType))
      .middlewareOptions([new RetryHandlerOptions(0, 0)])
    if (etag) request.header('If-Match', etag)
    if (action) await request.post(body)
    else if (operation === 'delete') await request.delete()
    else await request.patch(body)
  }

  /**
   * List calendar events within a time range
   *
   * @param accessToken - Valid access token
   * @param startTime - Start of time range
   * @param endTime - End of time range
   * @param calendarId - Calendar ID (default: 'primary')
   * @returns Array of calendar events
   */
  async listEvents(
    accessToken: string,
    startTime: Date,
    endTime: Date,
    calendarId: string = 'primary',
    idType: MicrosoftCalendarIdType = 'restId'
  ): Promise<CalendarEvent[]> {
    try {
      console.log(`[MicrosoftCalendarService] Listing events from ${calendarId}...`)

      const client = createGraphClient(accessToken)

      // Build filter for date range
      const startFilter = startTime.toISOString()
      const endFilter = endTime.toISOString()

      const response = await client
        .api(`/users/${calendarId}/calendar/events`)
        .header('Prefer', microsoftCalendarPreferHeader(idType))
        .filter(`start/dateTime ge '${startFilter}' and end/dateTime le '${endFilter}'`)
        .select(
          'id,subject,bodyPreview,location,start,end,isAllDay,onlineMeeting,showAs,recurrence,attendees'
        )
        .orderby('start/dateTime')
        .get()

      const events: CalendarEvent[] = []

      for (const item of response.value || []) {
        events.push(this.mapGraphEventToCalendarEvent(item))
      }

      console.log(`[MicrosoftCalendarService] Found ${events.length} events`)
      return events
    } catch (error) {
      console.error('[MicrosoftCalendarService] Error listing events:', error)
      throw new Error('Failed to list calendar events')
    }
  }

  /**
   * Get a single event by ID
   *
   * @param accessToken - Valid access token
   * @param eventId - Event ID
   * @param calendarId - Calendar ID (default: 'primary')
   * @returns Calendar event
   */
  async getEvent(
    accessToken: string,
    eventId: string,
    calendarId: string = 'primary',
    idType: MicrosoftCalendarIdType = 'restId'
  ): Promise<CalendarEvent> {
    try {
      console.log(`[MicrosoftCalendarService] Getting event ${eventId}...`)

      const client = createGraphClient(accessToken)

      const item = await client.api(`/users/${calendarId}/calendar/events/${eventId}`).header('Prefer', microsoftCalendarPreferHeader(idType)).get()

      return this.mapGraphEventToCalendarEvent(item)
    } catch (error) {
      console.error('[MicrosoftCalendarService] Error getting event:', error)
      throw new Error('Failed to get calendar event')
    }
  }

  /**
   * Create a new calendar event
   *
   * @param accessToken - Valid access token
   * @param event - Event data
   * @param calendarId - Calendar ID (default: 'primary')
   * @returns Created event
   */
  async createEvent(
    accessToken: string,
    event: Partial<CalendarEvent>,
    target: MicrosoftCalendarTarget | string,
    options: MicrosoftCalendarCreateOptions = {}
  ): Promise<CalendarEvent> {
    // Graph POST /events sends invitation mail automatically when attendees are present.
    if (event.attendees?.length) throw new Error('CONFIRMATION_REQUIRED: calendar invitation approval is unavailable')
    const eventsPath = microsoftCalendarEventsPath(target)
    const series = event.recurrence_rule ? microsoftSeriesCreateFields(event) : undefined
    try {
      console.log(`[MicrosoftCalendarService] Creating event: ${event.title}...`)

      const client = createGraphClient(accessToken)

      const transactionId = options.idempotencyKey
        ? microsoftCalendarTransactionIdForIdempotencyKey(options.idempotencyKey)
        : undefined
      const graphEvent = this.mapCalendarEventToGraphEvent(event, transactionId)
      const prefer = microsoftCalendarPreferHeader(typeof target === 'string' ? undefined : target.idType)
      let calendarId: string | undefined
      if (series) {
        const calendar = await client.api(eventsPath.slice(0,-'/events'.length)).header('Prefer',prefer)
          .select('id,canEdit').get()
        const selected = typeof target === 'string' ? null : target.calendarId
        if (!calendar?.id || calendar.canEdit !== true || (selected && selected !== 'primary' && calendar.id !== selected) ||
            !await options.authorizeSeriesCalendar?.(calendar.id))
          throw new OperationError('Outlook calendar is not writable.', 'FORBIDDEN', 403)
        calendarId = calendar.id
        Object.assign(graphEvent,series)
      }
      const created = await client.api(eventsPath).header('Prefer',prefer).post(graphEvent)
      if (!created?.id) throw new Error('Missing Microsoft event identity')
      const result = this.mapGraphEventToCalendarEvent(created)
      if (series) {
        result.series_calendar_id = calendarId
        // A failed readback is not a failed create. Never repeat the POST.
        try {
          const current = await client.api(eventsPath+'/'+encodeURIComponent(created.id))
            .header('Prefer',prefer.replace('"UTC"', '"'+series.start.timeZone+'"'))
            .select('id,type,subject,start,end,isAllDay,isCancelled,isOrganizer,attendees,recurrence').get()
          result.series_verified = sameSeries(created,current,series,event)
        } catch { result.series_verified = false }
      }
      return result
    } catch (error) {
      if (error instanceof OperationError) throw error
      const status = providerHttpStatus(error)
      if (status === null || status >= 500) {
        throw new Error(
          'Microsoft Calendar create outcome is unknown; reconcile the event before retrying with the same step.'
        )
      }
      throw new Error('Failed to create calendar event')
    }
  }

  /**
   * Graph mails every participant when the organizer changes or deletes a meeting, and has no switch
   * for it. Only the user himself, in his own request, causes such mail; SARA and scheduled work do not.
   */
  private async assertMailsNobody(
    client: Client, eventPath: string, target: MicrosoftCalendarTarget | string
  ): Promise<void> {
    if (await presentPersonMaySendMail()) return
    let event: { attendees?: unknown[]; isOrganizer?: boolean }
    try {
      event = await client.api(eventPath)
        .header('Prefer', microsoftCalendarPreferHeader(typeof target === 'string' ? undefined : target.idType))
        .select('attendees,isOrganizer').get()
    } catch {
      throw new Error('CONFIRMATION_REQUIRED: could not check whether this event has participants who would get mail')
    }
    if (event.attendees?.length && event.isOrganizer !== false) {
      throw new Error('CONFIRMATION_REQUIRED: this event has participants, and changing or deleting it would mail them. Ask the user to do it in the calendar.')
    }
  }

  /**
   * Update an existing event
   *
   * @param accessToken - Valid access token
   * @param eventId - Event ID
   * @param event - Updated event data
   * @param calendarId - Calendar ID (default: 'primary')
   * @returns Updated event
   */
  async updateEvent(
    accessToken: string,
    eventId: string,
    event: Partial<CalendarEvent>,
    target: MicrosoftCalendarTarget | string
  ): Promise<CalendarEvent> {
    const eventsPath = microsoftCalendarEventsPath(target)
    const client = createGraphClient(accessToken)
    await this.assertMailsNobody(client, `${eventsPath}/${encodeURIComponent(eventId)}`, target)
    try {
      console.log(`[MicrosoftCalendarService] Updating event ${eventId}...`)

      const graphEvent = this.mapCalendarEventToGraphEvent(event)

      const updated = await client
        .api(`${eventsPath}/${encodeURIComponent(eventId)}`)
        .header('Prefer', microsoftCalendarPreferHeader(typeof target === 'string' ? undefined : target.idType))
        .patch(graphEvent)

      console.log(`[MicrosoftCalendarService] Updated event ${eventId}`)
      return this.mapGraphEventToCalendarEvent(updated)
    } catch (error) {
      console.error('[MicrosoftCalendarService] Error updating event:', error)
      throw new Error('Failed to update calendar event')
    }
  }

  /**
   * Delete an event
   *
   * @param accessToken - Valid access token
   * @param eventId - Event ID
   * @param calendarId - Calendar ID (default: 'primary')
   */
  async deleteEvent(
    accessToken: string,
    eventId: string,
    target: MicrosoftCalendarTarget | string
  ): Promise<void> {
    const eventsPath = microsoftCalendarEventsPath(target)
    const client = createGraphClient(accessToken)
    await this.assertMailsNobody(client, `${eventsPath}/${encodeURIComponent(eventId)}`, target)
    try {
      console.log(`[MicrosoftCalendarService] Deleting event ${eventId}...`)

      await client.api(`${eventsPath}/${encodeURIComponent(eventId)}`).header('Prefer', microsoftCalendarPreferHeader(typeof target === 'string' ? undefined : target.idType)).delete()

      console.log(`[MicrosoftCalendarService] Deleted event ${eventId}`)
    } catch (error) {
      console.error('[MicrosoftCalendarService] Error deleting event:', error)
      throw new Error('Failed to delete calendar event')
    }
  }

  /**
   * Sync calendar events to database
   *
   * @param userId - User ID
   * @param accessToken - Valid access token
   * @param tenantId - Tenant ID
   * @param calendarId - Calendar ID (default: 'primary')
   * @returns Sync result
   */
  async syncEventsToDatabase(
    _userId: string,
    _accessToken: string,
    _tenantId: string,
    _calendarId: string = 'primary'
  ): Promise<SyncResult> {
    return {
      success: false,
      events_created: 0,
      events_updated: 0,
      events_deleted: 0,
      errors: [
        'Legacy MicrosoftCalendarService database sync is retired. Use IntegrationSyncService/ExternalSyncService, which writes calendar_event and calendar_attendee.',
      ],
    }
  }

  /**
   * Validate access by attempting to list events
   *
   * @param accessToken - Valid access token
   * @returns True if access is valid
   */
  async validateAccess(accessToken: string, idType: MicrosoftCalendarIdType = 'restId'): Promise<boolean> {
    try {
      const startTime = new Date()
      const endTime = new Date()
      endTime.setHours(endTime.getHours() + 1)

      await this.listEvents(accessToken, startTime, endTime, 'primary', idType)
      return true
    } catch (error) {
      console.error('[MicrosoftCalendarService] Access validation failed:', error)
      return false
    }
  }

  /**
   * Map Microsoft Graph event to internal CalendarEvent format
   */
  private mapGraphEventToCalendarEvent(item: any): CalendarEvent {
    return {
      id: crypto.randomUUID(), // Generate local ID
      provider_event_id: item.id,
      title: item.subject || 'No Title',
      description: item.bodyPreview || item.body?.content || undefined,
      start_time: new Date(item.start?.dateTime || item.start),
      end_time: new Date(item.end?.dateTime || item.end),
      all_day: item.isAllDay || false,
      location: item.location?.displayName || undefined,
      meeting_url: item.onlineMeeting?.joinUrl || undefined,
      conference_data: item.onlineMeeting || undefined,
      status: item.showAs || 'confirmed',
      recurrence_rule: item.recurrence ? JSON.stringify(item.recurrence) : undefined,
      attendees:
        item.attendees?.map((att: any) => ({
          email: att.emailAddress?.address || '',
          name: att.emailAddress?.name || undefined,
          response_status: att.status?.response || 'needs_action',
          is_organizer: att.emailAddress?.name === item.organizer?.emailAddress?.name,
          comment: undefined,
        })) || [],
    }
  }

  /**
   * Map internal CalendarEvent to Microsoft Graph event format
   */
  private mapCalendarEventToGraphEvent(event: Partial<CalendarEvent>, transactionId?: string): any {
    const graphEvent: any = {}
    if ('title' in event) graphEvent.subject = event.title
    if ('description' in event) {
      graphEvent.body = event.description
        ? { contentType: 'HTML', content: event.description }
        : { contentType: 'HTML', content: '' }
    }
    if ('start_time' in event && event.start_time) {
      graphEvent.start = { dateTime: event.start_time.toISOString(), timeZone: 'UTC' }
    }
    if ('end_time' in event && event.end_time) {
      graphEvent.end = { dateTime: event.end_time.toISOString(), timeZone: 'UTC' }
    }
    if ('all_day' in event) graphEvent.isAllDay = event.all_day === true
    if ('location' in event) {
      graphEvent.location = event.location ? { displayName: event.location } : { displayName: '' }
    }
    if ('meeting_url' in event) {
      graphEvent.onlineMeeting = event.meeting_url ? { joinUrl: event.meeting_url } : undefined
    }
    if (transactionId) graphEvent.transactionId = transactionId

    // Add attendees if provided
    if ('attendees' in event && event.attendees) {
      graphEvent.attendees = event.attendees.map((att) => ({
        emailAddress: {
          address: att.email,
          name: att.name || '',
        },
        type: att.is_required === false ? 'optional' : 'required',
      }))
    }

    return graphEvent
  }
}

// ============================================================================
// Singleton Instance
// ============================================================================

let microsoftCalendarServiceInstance: MicrosoftCalendarService | null = null

export function getMicrosoftCalendarService(): MicrosoftCalendarService {
  if (!microsoftCalendarServiceInstance) {
    microsoftCalendarServiceInstance = new MicrosoftCalendarService()
  }
  return microsoftCalendarServiceInstance
}

export function createMicrosoftCalendarService(): MicrosoftCalendarService {
  return new MicrosoftCalendarService()
}
