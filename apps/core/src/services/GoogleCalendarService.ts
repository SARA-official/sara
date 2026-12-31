import { googleReminderPolicy, type GoogleReminderPolicy } from './googleReminderPolicy'
/**
 * Google Calendar API Service
 *
 * Handles calendar operations:
 * - List events (with time range filtering)
 * - Create, update, delete events
 * - Sync events to database
 *
 * Reference: https://developers.google.com/calendar/api/v3/reference
 *
 * Created: 2026-02-06
 */

import { google, type calendar_v3 } from 'googleapis'
import { readGoogleCalendarPages } from './googleCalendarSeries'
import { OAuth2Client } from 'google-auth-library'
import { createHash } from 'node:crypto'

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
  recurrence_exceptions?: Date[]
  reminder_policy?: GoogleReminderPolicy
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

export interface GoogleCalendarCreateOptions {
  /** Server-derived CoreEngine step identity. Never accept this from a model-facing payload. */
  idempotencyKey?: string
}

/** Google event ids accept lower-case base32hex characters; lowercase hex is a valid subset. */
export function googleCalendarEventIdForIdempotencyKey(idempotencyKey: string): string {
  return createHash('sha256').update(`sara-calendar-create:${idempotencyKey}`).digest('hex')
}

export function googleCalendarIdempotencyMarker(idempotencyKey: string): string {
  return createHash('sha256').update(`sara-calendar-marker:${idempotencyKey}`).digest('hex')
}

function providerHttpStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null
  const record = error as Record<string, unknown>
  const response =
    record.response && typeof record.response === 'object'
      ? (record.response as Record<string, unknown>)
      : null
  for (const candidate of [record.statusCode, record.status, record.code, response?.status]) {
    const status = Number(candidate)
    if (Number.isInteger(status) && status >= 100 && status <= 599) return status
  }
  return null
}

export class GoogleCalendarService {
  // Keep the client local across asynchronous readback and duplicate-ID recovery.
  private client(accessToken: string) {
    const auth = new OAuth2Client()
    auth.setCredentials({ access_token: accessToken })
    return google.calendar({ version: 'v3', auth })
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
    startTime?: Date,
    endTime?: Date,
    calendarId: string = 'primary'
  ): Promise<CalendarEvent[]> {
    try {
      const client = this.client(accessToken)

      const events: CalendarEvent[] = []
      await readGoogleCalendarPages({ read: async pageToken => {
        const { data } = await client.events.list({
          calendarId, pageToken,
          ...(startTime && { timeMin: startTime.toISOString() }),
          ...(endTime && { timeMax: endTime.toISOString() }),
          singleEvents: true, orderBy: 'startTime', maxResults: 2500,
        })
        for (const event of data.items ?? []) events.push(this.transformGoogleEvent(event, data.defaultReminders))
        return data
      } })
      return events
    } catch (error) {
      console.error('[GoogleCalendarService] Error listing events:', providerHttpStatus(error))
      throw new Error('Failed to list calendar events')
    }
  }

  /**
   * Get a single event by ID
   *
   * @param accessToken - Valid access token
   * @param eventId - Google event ID
   * @param calendarId - Calendar ID (default: 'primary')
   * @returns Calendar event
   */
  async getEvent(
    accessToken: string,
    eventId: string,
    calendarId: string = 'primary'
  ): Promise<CalendarEvent> {
    try {
      const client = this.client(accessToken)

      const response = await client.events.get({
        calendarId,
        eventId,
      })

      console.log('[GoogleCalendarService] Fetched event ' + eventId)
      return this.eventReceipt(client, calendarId, response.data)
    } catch (error) {
      console.error('[GoogleCalendarService] Error getting event:', providerHttpStatus(error))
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
    calendarId: string = 'primary',
    options: GoogleCalendarCreateOptions = {}
  ): Promise<CalendarEvent> {
    const client = this.client(accessToken)
    let eventId: string | null = null
    const idempotencyMarker = options.idempotencyKey
      ? googleCalendarIdempotencyMarker(options.idempotencyKey)
      : null
    try {
      if (options.idempotencyKey && idempotencyMarker) {
        eventId = googleCalendarEventIdForIdempotencyKey(options.idempotencyKey)
      }
      const googleEvent = this.toGoogleEventFormat({
        ...event,
        ...(eventId ? { id: eventId } : {}),
      })
      if (eventId && idempotencyMarker) {
        googleEvent.id = eventId
        googleEvent.extendedProperties = {
          ...(googleEvent.extendedProperties ?? {}),
          private: {
            ...(googleEvent.extendedProperties?.private ?? {}),
            sara_idempotency_marker: idempotencyMarker,
          },
        }
      }

      const response = await client.events.insert({
        calendarId,
        requestBody: googleEvent,
        sendUpdates: 'none',
        conferenceDataVersion: 1,
      })

      console.log('[GoogleCalendarService] Created event: ' + response.data.id)
      return this.eventReceipt(client, calendarId, response.data)
    } catch (error) {
      console.error('[GoogleCalendarService] Error creating event:', providerHttpStatus(error))
      const status = providerHttpStatus(error)
      if (eventId && idempotencyMarker && status === 409) {
        try {
          const existing = await client.events.get({ calendarId, eventId })
          if (
            existing.data?.id === eventId &&
            existing.data.extendedProperties?.private?.sara_idempotency_marker ===
            idempotencyMarker
          ) {
            return this.eventReceipt(client, calendarId, existing.data)
          }
          throw new Error('The deterministic Google event id is already owned by another event.')
        } catch (lookupError) {
          if (
            lookupError instanceof Error &&
            lookupError.message ===
              'The deterministic Google event id is already owned by another event.'
          ) {
            throw lookupError
          }
          throw new Error(
            'Google Calendar create outcome is unknown; reconcile the event before retrying.'
          )
        }
      }
      if (status === null || status >= 500) {
        throw new Error(
          'Google Calendar create outcome is unknown; reconcile the event before retrying.'
        )
      }
      throw new Error('Failed to create calendar event')
    }
  }

  /** A direct Chat write must use the exact event version whose participants we checked. */
  async directWriteAudience(token: string, calendarId: string, eventId: string) {
    const client = this.client(token)
    const { data } = await client.events.get({
      calendarId, eventId, fields: 'id,etag,attendees,attendeesOmitted,organizer,status',
    }).catch(() => { throw new Error('Google Calendar participants could not be verified.') })
    if (data.id !== eventId || !data.etag || data.status === 'cancelled' || data.attendeesOmitted)
      throw new Error('Google Calendar participants could not be verified.')
    const guests = (data.attendees ?? []).some(a =>
      !a.self || !!a.additionalGuests || (!data.organizer?.self && a.email !== data.organizer?.email))
    return { etag: data.etag, guests }
  }

  /**
   * Update an existing calendar event
   *
   * @param accessToken - Valid access token
   * @param eventId - Google event ID
   * @param event - Updated event data
   * @param calendarId - Calendar ID (default: 'primary')
   * @returns Updated event
   */
  async updateEvent(
    accessToken: string,
    eventId: string,
    event: Partial<CalendarEvent>,
    calendarId: string = 'primary',
    ifMatch?: string
  ): Promise<CalendarEvent> {
    try {
      const client = this.client(accessToken)

      const googleEvent = this.toGoogleEventFormat(event)

      const request = { calendarId, eventId, requestBody: googleEvent, sendUpdates: 'none' }
      const response = ifMatch
        ? await client.events.patch(request, { headers: { 'If-Match': ifMatch }, retry: false })
        : await client.events.patch(request)

      console.log('[GoogleCalendarService] Updated event: ' + eventId)
      return this.eventReceipt(client, calendarId, response.data)
    } catch (error) {
      console.error('[GoogleCalendarService] Error updating event:', providerHttpStatus(error))
      throw new Error('Failed to update calendar event')
    }
  }

  async applyDecision(token: string, calendarId: string, eventId: string, etag: string,
    updates: 'all' | 'none', patch: calendar_v3.Schema$Event | null) {
    const client = this.client(token)
    const request = { calendarId, eventId, sendUpdates: updates }
    const options = { headers: { 'If-Match': etag }, retry: false }
    if (patch) await client.events.patch({ ...request, requestBody: patch }, options)
    else await client.events.delete(request, options)
  }

  /** An unexpanded list contains the heads and all explicit exceptions, even outside
   * SARA's rolling sync range. Pin the client locally across awaits and pages. */
  async seriesReader(token: string, calendarId: string) {
    const client = this.client(token)
    const calendar = (await client.calendarList.get({ calendarId })).data
    if (calendar.id !== calendarId || calendar.deleted || calendar.hidden || !calendar.accessRole)
      throw new Error('Calendar unavailable.')
    const role = calendar.accessRole
    const { items } = await readGoogleCalendarPages({
      requireSyncToken: true,
      read: async pageToken => {
        const { data } = await client.events.list({
          calendarId, pageToken, singleEvents: false, showDeleted: true, showHiddenInvitations: true,
          fields: 'kind,nextPageToken,nextSyncToken,accessRole,items(id,etag,status,recurringEventId,originalStartTime)',
        })
        if (!data.accessRole || (role && role !== data.accessRole)) throw new Error('Calendar access changed.')
        return data
      },
    })
    const ids = new Set<string>()
    for (const item of items) {
      if (!item?.id || ids.has(item.id)) throw new Error('Incomplete Google calendar inventory.')
      ids.add(item.id)
    }
    // Cancelled exceptions need not contain an iCalUID. Read identities unfiltered,
    // then hydrate only the requested head and its active exceptions.
    async function read(eventId: string, etag?: string): Promise<calendar_v3.Schema$Event> {
      const { data } = await client.events.get({ calendarId, eventId,
        fields: 'id,etag,iCalUID,status,recurringEventId,recurrence,summary,description,location,start,end,originalStartTime,organizer,attendees,attendeesOmitted,privateCopy,locked,reminders,creator,eventType' })
      if (data.id !== eventId || (etag && data.etag !== etag)) throw new Error('Google event changed during read.')
      return data
    }
    return async (seriesId: string, occurrenceId?: string) => {
      const head = items.find(row => row.id === seriesId)
      const master: calendar_v3.Schema$Event | undefined = head && head.status !== 'cancelled'
        ? await read(seriesId, head.etag) : head
      const exceptions: calendar_v3.Schema$Event[] = []
      for (const row of items) {
        if (row.recurringEventId !== seriesId) continue
        const event = row.status === 'cancelled' ? row : await read(row.id, row.etag)
        if (event.recurringEventId !== seriesId) throw new Error('Google exception changed series.')
        exceptions.push(event)
      }
      const occurrence = occurrenceId ? await read(occurrenceId) : undefined
      return { role, master, exceptions, occurrence, defaults: googleReminderPolicy({ useDefault: true }, calendar.defaultReminders).effective, zone: calendar.timeZone, primary: calendar.primary === true }
    }
  }

  /**
   * Delete a calendar event
   *
   * @param accessToken - Valid access token
   * @param eventId - Google event ID
   * @param calendarId - Calendar ID (default: 'primary')
   */
  async deleteEvent(
    accessToken: string,
    eventId: string,
    calendarId: string = 'primary',
    ifMatch?: string
  ): Promise<void> {
    try {
      const client = this.client(accessToken)

      const request = { sendUpdates: 'none', calendarId, eventId }
      if (ifMatch) {
        await client.events.delete(request, { headers: { 'If-Match': ifMatch }, retry: false })
      } else {
        await client.events.delete(request)
      }

      console.log('[GoogleCalendarService] Deleted event: ' + eventId)
    } catch (error) {
      if (ifMatch) {
        const status = providerHttpStatus(error)
        // SDK errors can contain authorization headers. Never pass them through to the journal.
        throw Object.assign(new Error('Google series deletion was not confirmed.'), { status })
      }
      console.error('[GoogleCalendarService] Error deleting event:', providerHttpStatus(error))
      throw new Error('Failed to delete calendar event')
    }
  }

  /**
   * Sync events from Google Calendar to database
   *
   * @param userId - User ID for database operations
   * @param accessToken - Valid access token
   * @param tenantId - Tenant ID (optional, will be fetched from user)
   * @returns Sync result
   */
  async syncEventsToDatabase(
    _userId: string,
    _accessToken: string,
    _tenantId?: string,
    _options: {
      rangeMode?: 'months' | 'all' | 'future'
      monthsBack?: number
    } = {}
  ): Promise<SyncResult> {
    return {
      success: false,
      events_created: 0,
      events_updated: 0,
      events_deleted: 0,
      errors: [
        'Legacy GoogleCalendarService database sync is retired. Use IntegrationSyncService/ExternalSyncService, which writes calendar_event and calendar_attendee.',
      ],
    }
  }

  private async eventReceipt(client: calendar_v3.Calendar, calendarId: string, event: calendar_v3.Schema$Event) {
    let defaults: unknown
    if (event.reminders?.useDefault === true) {
      try {
        const { data } = await client.calendarList.get({ calendarId, fields: 'id,primary,deleted,defaultReminders' })
        if (!data.deleted && (calendarId === 'primary' ? data.primary === true : data.id === calendarId)) {
          defaults = data.defaultReminders
        }
      } catch {
        // A missing settings read cannot undo a confirmed write or prove reminders disabled.
      }
    }
    return this.transformGoogleEvent(event, defaults)
  }

  /**
   * Transform Google Calendar event to internal format
   *
   * @param googleEvent - Google Calendar event object
   * @returns Internal calendar event
   */
  private transformGoogleEvent(googleEvent: any, defaults?: unknown): CalendarEvent {
    const start = googleEvent.start || {}
    const end = googleEvent.end || {}

    return {
      id: googleEvent.id,
      provider_event_id: googleEvent.id,
      reminder_policy: googleReminderPolicy(googleEvent.reminders, defaults),
      title: googleEvent.summary || 'No Title',
      description: googleEvent.description,
      start_time: start.dateTime ? new Date(start.dateTime) : new Date(start.date),
      end_time: end.dateTime ? new Date(end.dateTime) : new Date(end.date),
      all_day: !start.dateTime,
      location: googleEvent.location,
      meeting_url: googleEvent.hangoutLink,
      conference_data: googleEvent.conferenceData,
      status: googleEvent.status === 'cancelled' ? 'cancelled' : 'confirmed',
      recurrence_rule: googleEvent.recurrence?.[0],
      attendees: googleEvent.attendees?.map((a: any) => ({
        email: a.email,
        name: a.displayName,
        response_status: a.responseStatus || 'needs_action',
        is_organizer: a.organizer || false,
        comment: a.comment,
      })),
    }
  }

  /**
   * Transform internal event format to Google Calendar format
   *
   * @param event - Internal calendar event
   * @returns Google Calendar event object
   */
  private toGoogleEventFormat(event: Partial<CalendarEvent>): any {
    const googleEvent: any = {}
    if ('title' in event) googleEvent.summary = event.title
    if ('description' in event) googleEvent.description = event.description
    if ('location' in event) googleEvent.location = event.location
    if ('status' in event) googleEvent.status = event.status

    if ('start_time' in event || 'end_time' in event || 'all_day' in event) {
      const allDay = event.all_day === true
      if ('start_time' in event) {
        googleEvent.start = allDay
          ? { date: event.start_time?.toISOString().split('T')[0] }
          : { dateTime: event.start_time?.toISOString() }
      }
      if ('end_time' in event) {
        googleEvent.end = allDay
          ? { date: event.end_time?.toISOString().split('T')[0] }
          : { dateTime: event.end_time?.toISOString() }
      }
    }

    if (event.meeting_url || event.conference_data) {
      googleEvent.conferenceData = {
        createRequest: {
          requestId: `meet-${
            event.id
              ? googleCalendarEventIdForIdempotencyKey(event.id)
              : createHash('sha256').update(String(Date.now())).digest('hex')
          }`,
          conferenceSolutionKey: { type: 'hangoutsMeet' },
        },
      }
    }

    if ('attendees' in event && event.attendees) {
      googleEvent.attendees = event.attendees.map((a) => ({
        email: a.email,
        displayName: a.name,
        responseStatus: a.response_status === 'needs_action' ? 'needsAction' : a.response_status,
        optional: a.is_required === false,
        comment: a.comment,
      }))
    }

    if (event.recurrence_rule) {
      googleEvent.recurrence = [event.recurrence_rule]
      if (event.time_zone && !event.all_day) {
        googleEvent.start.timeZone = event.time_zone
        googleEvent.end.timeZone = event.time_zone
      }
    }

    return googleEvent
  }

  /**
   * Validate access token
   *
   * @param accessToken - Access token to validate
   * @returns True if token is valid
   */
  async validateAccess(accessToken: string): Promise<boolean> {
    try {
      const client = this.client(accessToken)
      await client.events.list({
        calendarId: 'primary',
        timeMin: new Date().toISOString(),
        maxResults: 1,
      })
      return true
    } catch {
      return false
    }
  }

  /**
   * Sync events from database to Google Calendar
   *
   * @param tenantId - Tenant ID
   * @param userId - User ID
   * @param accessToken - Valid access token
   * @returns Sync result
   */
  async syncEventsToGoogle(
    _tenantId: string,
    _userId: string,
    _accessToken: string
  ): Promise<SyncResult> {
    return {
      success: false,
      events_created: 0,
      events_updated: 0,
      events_deleted: 0,
      errors: [
        'Legacy GoogleCalendarService push sync is retired. Use the schema-v2 integration sync path before enabling provider writes.',
      ],
    }
  }

  /**
   * Full bidirectional sync between SARA and Google Calendar
   *
   * @param tenantId - Tenant ID
   * @param userId - User ID
   * @param accessToken - Valid access token
   * @returns Sync result
   */
  async fullSync(_tenantId: string, _userId: string, _accessToken: string): Promise<SyncResult> {
    return {
      success: false,
      events_created: 0,
      events_updated: 0,
      events_deleted: 0,
      errors: [
        'Legacy GoogleCalendarService full sync is retired. Use IntegrationSyncService/ExternalSyncService.',
      ],
    }
  }
}

export const googleCalendarService = new GoogleCalendarService()
