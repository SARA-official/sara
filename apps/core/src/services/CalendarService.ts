import { readCompactCalendarInventory, readUpTo, sourceCovered } from './lagebild/CalendarSeriesInventory'
import { calendarMarkerRefs, calendarOccurrenceId, calendarOccurrenceRows, calendarOccurrenceSources, importEndsBefore, materializeCalendarOccurrence, repeatingImports } from './calendarOccurrenceRows'
import { withOccurrences, PAGE_SIZE, type CalendarProjection } from './calendarOccurrenceStore'
import type { CalendarImport } from './CalendarExportService'
import { calendarWritableSql } from './calendarWriteAccess'
import { calendarItemVisibleSql, effectiveCalendarSettings, calendarSettingsVersionSql, calendarAccessibleSql, calendarActiveSql, calendarWeightSql } from './CalendarOwnerSettings'
import { applyTestObjectMarkers } from './TestObjectMarkerService'
import { auditLogService } from './logging/AuditLogService'
/**
 * Calendar Service (Schema V2)
 *
 * Uses normalized ingestion tables:
 * - calendar_event
 * - calendar_attendee
 * - external_container
 * - integration_account (provider=sara for local/manual events)
 *
 * Keeps API payload compatibility for existing frontend contracts.
 */

import * as crypto from 'crypto'
import { CalendarPreparedSemanticsService } from './CalendarPreparedSemanticsService'
import { withInheritedAllDay } from './calendarAllDayInheritance'
import { addDay, localDay } from './lagebild/semantics'
import { localDayStart, projectTodayCalendarApiEvents } from './today/TodayCalendarProjection'
import { readCalendarEventContexts, unknownCalendarEventContext } from './CalendarEventContext'
import type { TodayCalendarEventSource, TodayCalendarOwnResponseStatus } from '@sara/contracts'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { OperationError } from '../utils/errors'
import { integrationAccountService } from './IntegrationAccountService'
import { getKnowledgeJobService } from './KnowledgeJobService'
import { preparedObjectRegistrationService } from './prepared-metadata'

// ============================================================
// Type Definitions (API compatibility)
// ============================================================

export interface CalendarEvent {
  id: string
  is_test?: boolean
  test_marker_reason?: string
  tenant_id: string
  user_id: string
  provider_id: string
  provider_event_id: string
  occurrences?: { anchor:string; count:number; step_ms:number; original:string }
  imported_series?: boolean
  imported_slot?: { uid: string; original: string | null }
  title: string
  description?: string | null
  start_time: Date
  end_time: Date
  start_date?: string | null
  end_date?: string | null
  all_day: boolean
  location?: string | null
  meeting_url?: string | null
  conference_data?: any
  status: 'confirmed' | 'tentative' | 'cancelled'
  recurrence_rule?: string | null
  recurrence_exceptions?: Date[] | null
  category?: string
  color?: string | null
  bg_color?: string | null
  border_color?: string | null
  drag_bg_color?: string | null
  state?: 'busy' | 'free' | 'tentative'
  visibility?: 'default' | 'public' | 'private'
  calendar_id?: string
  contact_id?: string | null
  project_id?: string | null
  created_at: Date
  updated_at: Date
  attendees?: CalendarAttendee[]
  source?: TodayCalendarEventSource
  own_response_status?: TodayCalendarOwnResponseStatus | null
}

export interface CalendarDefinition {
  id: string
  provider: 'sara' | 'google' | 'microsoft' | 'imap' | 'caldav'
  provider_calendar_id: string
  dav?: { edit: boolean; remove: boolean; scheduling: boolean }
  name: string
  account_label: string | null
  account_email: string | null
  color: string | null
  foreground_color: string | null
  is_default: boolean
  is_primary: boolean
  writable: boolean
  visible_by_default: boolean
  enabled: boolean
  display_name: string
  description: string
  weight: 1 | 2 | 3
  provider_name: string
  settings_version: string
  hidden_series?: Array<{ id: string; scope: 'series' | 'from' | 'occurrence'; original: string; title: string | null; event_id: string | null }>
  event_count_30d: number
}

export interface CalendarAttendee {
  id: string
  calendar_event_id: string
  contact_id?: string | null
  email: string
  name?: string | null
  response_status: 'accepted' | 'declined' | 'tentative' | 'needs_action'
  is_organizer: boolean
  is_self?: boolean
  comment?: string | null
}

export interface EventFilters {
  summary_timezone?: string
  /** Today ranges share the canonical own-response/copy visibility; calendar keeps all history. */
  view?: 'calendar' | 'today'
  start_date: Date
  end_date: Date
  category?: string
  calendar_id?: string
  state?: 'busy' | 'free' | 'tentative'
  include_hidden?: boolean
  export_ics?: boolean
  export_compact?: boolean
  search?: string
}

type CalendarPage = {
  size: number
  after?: {at:string;id:string}
  seriesId?: string
  inventory?: boolean
}

export interface CreateEventData {
  title: string
  description?: string
  start_time: Date
  end_time: Date
  all_day?: boolean
  location?: string
  category?: string
  color?: string
  bg_color?: string
  border_color?: string
  state?: 'busy' | 'free' | 'tentative'
  visibility?: 'default' | 'public' | 'private'
  calendar_id?: string
  contact_id?: string
  project_id?: string
  recurrence_rule?: string
  provider_id?: string
  provider_event_id?: string
}

export interface UpdateEventData extends Omit<
  Partial<CreateEventData>,
  'description' | 'location' | 'contact_id' | 'project_id'
> {
  description?: string | null
  location?: string | null
  contact_id?: string | null
  project_id?: string | null
}

function getLegacyUi(raw: any): any {
  if (!raw || typeof raw !== 'object') return {}
  if (raw.ui && typeof raw.ui === 'object') return raw.ui
  if (raw.legacy && typeof raw.legacy === 'object') return raw.legacy
  return {}
}

const MICROSOFT_CALENDAR_COLOR_MAP: Record<string, string> = {
  auto: '#0f766e',
  lightBlue: '#3b82f6',
  lightGreen: '#22c55e',
  lightOrange: '#fb923c',
  lightGray: '#94a3b8',
  lightYellow: '#eab308',
  lightTeal: '#14b8a6',
  lightPink: '#ec4899',
  lightBrown: '#a16207',
  lightRed: '#ef4444',
  maxColor: '#6366f1',
}

function getCalendarPreferenceId(additionalPreferences: unknown): string | null {
  if (!additionalPreferences || typeof additionalPreferences !== 'object') return null
  const record = additionalPreferences as Record<string, unknown>
  const calendar =
    record.calendar && typeof record.calendar === 'object'
      ? (record.calendar as Record<string, unknown>)
      : null
  const defaultCalendarId = calendar?.defaultCalendarId
  return typeof defaultCalendarId === 'string' && defaultCalendarId.trim().length > 0
    ? defaultCalendarId.trim()
    : null
}

function normalizeMeaningfulTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.replace(/\s+/g, ' ').trim()
  if (!trimmed) return null
  const lower = trimmed.toLowerCase()
  if (
    lower === 'untitled' ||
    lower === 'untitled event' ||
    lower === 'ohne titel' ||
    lower === 'unknown' ||
    lower === 'unknown event'
  ) {
    return null
  }
  return trimmed
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function toHexOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed : null
}

function getContrastingTextColor(hex: string | null): string | null {
  if (!hex || !/^#[0-9a-fA-F]{6}$/.test(hex)) return null
  const normalized = hex.slice(1)
  const r = parseInt(normalized.slice(0, 2), 16)
  const g = parseInt(normalized.slice(2, 4), 16)
  const b = parseInt(normalized.slice(4, 6), 16)
  const brightness = (r * 299 + g * 587 + b * 114) / 1000
  return brightness > 155 ? '#0f172a' : '#ffffff'
}

function resolveCalendarColors(
  provider: string,
  attributes: Record<string, any>
): {
  color: string | null
  foregroundColor: string | null
} {
  if (provider === 'google') {
    const color = toHexOrNull(attributes.backgroundColor) || '#3b82f6'

    return {
      color,
      foregroundColor: toHexOrNull(attributes.foregroundColor) || getContrastingTextColor(color),
    }
  }

  if (provider === 'microsoft') {
    const colorName =
      typeof attributes.color === 'string' && attributes.color.trim().length > 0
        ? attributes.color.trim()
        : 'auto'
    const color = MICROSOFT_CALENDAR_COLOR_MAP[colorName] || MICROSOFT_CALENDAR_COLOR_MAP.auto
    return {
      color,
      foregroundColor: getContrastingTextColor(color),
    }
  }

  if (provider === 'sara') {
    const color = toHexOrNull(attributes.color) || '#0f766e'
    return {
      color,
      foregroundColor: toHexOrNull(attributes.foregroundColor) || getContrastingTextColor(color),
    }
  }

  const color = toHexOrNull(attributes.color) || '#64748b'
  return {
    color,
    foregroundColor: toHexOrNull(attributes.foregroundColor) || getContrastingTextColor(color),
  }
}

function pickMeetingUrl(conference: any): string | null {
  if (!conference || typeof conference !== 'object') return null
  return conference.meeting_url || conference.hangoutLink || conference.joinUrl || null
}

function toDateOnlyString(value: Date | string | null): string | null {
  if (!value) return null
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null
    const year = value.getFullYear()
    const month = String(value.getMonth() + 1).padStart(2, '0')
    const day = String(value.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
  }

  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.length >= 10 ? trimmed.slice(0, 10) : trimmed
}

function asDateTimeOrFallback(
  dateTime: Date | null,
  dateOnly: Date | string | null,
  fallbackToEnd: boolean
): Date {
  if (dateTime) return dateTime
  const dateOnlyString = toDateOnlyString(dateOnly)
  if (!dateOnlyString) return new Date()
  const suffix = fallbackToEnd ? 'T23:59:59.999Z' : 'T00:00:00.000Z'
  const parsed = new Date(`${dateOnlyString}${suffix}`)
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed
}

// ============================================================
// Calendar Service
// ============================================================

export class CalendarService {
  private db = getDatabase()

  async list(tenantId: string, userId: string, filters: EventFilters): Promise<CalendarEvent[]> {
    return (await this.listPage(tenantId,userId,filters)).events
  }

  async seriesBounds(tenantId: string, userId: string, id: string) {
    const { rows } = await sql<{ start_date:Date; end_date:Date }>`
      with source as (select * from ${calendarOccurrenceSources({tenantId,userId})} s where s.id=${id}::uuid)
      select min(first) as start_date,max(last) as end_date from (
        select to_timestamp(r.first::numeric/1000) as first,
          to_timestamp((r.first+(r.count-1)*r.step+r.duration)::numeric/1000) as last
        from source s cross join lateral jsonb_to_recordset(s.raw#>'{ics_import,runs}')
          as r(first bigint,step bigint,count bigint,duration bigint)
        union all
        select coalesce(e.start_time,e.start_date::timestamptz), coalesce(e.end_time,e.end_date::timestamptz)
        from source s join public.calendar_event e on e.tenant_id=s.tenant_id and e.user_id=s.user_id and
          e.source_account_id=s.source_account_id and e.source_provider='sara' and
          coalesce(e.series_master_source_object_id,e.source_object_id)=coalesce(s.series_master_source_object_id,s.source_object_id)
        where e.deleted_at is null
      ) slots`.execute(this.db)
    return rows[0]?.start_date && rows[0].end_date ? rows[0] : null
  }

  async hasProjectedSeries(tenantId: string, userId: string) {
    return !!await this.db.selectFrom(calendarOccurrenceSources({tenantId,userId}).as('s'))
      .select('s.id').limit(1).executeTakeFirst()
  }

  // Keep the original JSON array contract without holding an entire dense range
  // in memory. Today groups equal starts, so carry the last group across pages.
  async *eventPages(tenantId: string, userId: string, filters: EventFilters) {
    const today = filters.view === 'today'
    const range = today ? {...filters,view:'calendar' as const} : filters
    let after: CalendarPage['after']
    let pending: CalendarEvent[] = []
    const now = new Date()
    do {
      const result = await this.listPage(tenantId,userId,range,{size:PAGE_SIZE,after})
      after = result.next_cursor ? JSON.parse(Buffer.from(result.next_cursor,'base64url').toString('utf8')) : undefined
      if (!today) yield result.events
      else {
        const batch = pending.concat(result.events)
        const last = batch.at(-1)?.start_time.getTime()
        let cut = batch.length
        while (after && cut && batch[cut-1]!.start_time.getTime() === last) cut--
        pending = batch.slice(cut)
        if (cut) yield projectTodayCalendarApiEvents(batch.slice(0,cut),now)
      }
    } while (after)
  }

  async listPage(tenantId: string, userId: string, filters: EventFilters, page?: CalendarPage) {
    let current = page
    for (;;) {
      const result = await this.readCalendarPage(tenantId,userId,filters,current)
      if (!current || !result.next_cursor || result.events.length) return result
      current = {...current, after: JSON.parse(Buffer.from(result.next_cursor,'base64url').toString('utf8'))}
    }
  }

  private async readCalendarPage(tenantId: string, userId: string, filters: EventFilters, page?: CalendarPage) {
    const extend = () => this.ensureImportedRange(tenantId, userId, filters.end_date)
    if (page?.inventory) return this.storedCalendarPage(tenantId, userId, filters, page)
    if (page || filters.export_compact || (filters.view === 'today' && filters.summary_timezone))
      return readUpTo(filters.end_date, until => this.storedCalendarPage(tenantId, userId, filters, page, until), extend)
    // This list expands every series in SQL and reads no inventory that could answer the question.
    await extend()
    return this.storedCalendarPage(tenantId, userId, filters)
  }

  private async storedCalendarPage(tenantId: string, userId: string, filters: EventFilters, page?: CalendarPage, until?: Date) {
    const scope = { tenantId, userId }
    const after = page?.after ? new Date(page.after.at) : undefined
    const through = filters.end_date
    const order = sql`coalesce(ce.start_time,ce.start_date::timestamptz)`
    const zone = filters.view === 'today' && !page ? filters.summary_timezone : undefined
    const virtualIds: string[] = []
    if (page) {
      // Split on the cursor as well as range edges. An excluded calendar or a
      // nonmatching template must not cause millions of empty continuation pages.
      const cuts = [filters.start_date.getTime()-1,through.getTime()+1]
      if (after) cuts.push(after.getTime(),after.getTime()+1)
      const groups = await readCompactCalendarInventory(this.db,scope,cuts,null,false,until)
      for (const group of groups) {
        const { anchor, count, step_ms, original } = group.occurrences
        if ((page.seriesId && anchor !== page.seriesId) || (filters.calendar_id && filters.calendar_id !== group.calendar_container_id) ||
            !filters.include_hidden && !group.item_visible ||
            group.start_time > through || group.end_time < filters.start_date || after && group.start_time < after ||
            filters.category && filters.category !== 'default' || filters.state && filters.state !== 'busy') continue
        if (filters.search && ![normalizeMeaningfulTitle(group.title) || 'Untitled', group.description || '', group.location || '']
            .join(' ').toLowerCase().includes(filters.search.toLowerCase())) continue
        // Every slot within a span has the same template, policy and filter outcome.
        // One span can contribute at most one page plus the continuation witness.
        const first = Date.parse(original)
        for (let i=0; i<Math.min(count,page.size+1); i++) {
          const id = calendarOccurrenceId(anchor,first+i*step_ms)
          if (after && group.start_time.getTime()===after.getTime() && i===0 && id<=page.after!.id) continue
          virtualIds.push(id)
        }
      }
    }
    // The groups come before the rows, so a read that has to extend an import stops at its first query.
    let grouped: Awaited<ReturnType<typeof readCompactCalendarInventory>> = []
    if (zone || filters.export_compact) {
      const cuts = [filters.start_date.getTime()-1, through.getTime() + 1]
      if (zone) {
        // Split before grouping, so a midnight move is counted on its actual day.
        const last = localDay(through, zone)
        for (let day = localDay(filters.start_date, zone); day <= last; day = addDay(day, 1))
          cuts.push(localDayStart(day, zone))
      }
      grouped = await readCompactCalendarInventory(this.db, scope, cuts, null, false, until)
    }
    const selection = page || zone || filters.export_compact ? {virtualIds} : {start:filters.start_date,end:through}
    const rows = await this.db
      .selectFrom(calendarOccurrenceRows(scope,selection).as('ce'))
      .select(sql<string>`to_char(${order} at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('cursor_at'))
      .leftJoin('external_container as ec', 'ec.id', 'ce.calendar_container_id')
      .select([
        'ce.id',
        'ce.tenant_id',
        'ce.user_id',
        'ce.source_provider',
        'ce.source_account_id',
        'ce.source_object_id',
        'ce.ical_uid',
        'ce.recurrence_id',
        'ce.title',
        'ce.description',
        'ce.start_time',
        'ce.end_time',
        'ce.start_date',
        'ce.end_date',
        'ce.is_all_day',
        'ce.location',
        'ce.conference',
        'ce.status',
        'ce.visibility',
        'ce.recurrence_rule',
        'ce.recurrence_raw',
        'ce.raw',
        'ce.calendar_container_id',
        'ce.created_at',
        'ce.updated_at',
        'ec.source_container_id as calendar_source_container_id',
        'ec.name as calendar_name',
        sql<string | null>`(
          SELECT master.title
          FROM calendar_event master
          WHERE master.tenant_id = ce.tenant_id
            AND master.user_id = ce.user_id
            AND master.source_provider = ce.source_provider
            AND master.source_account_id = ce.source_account_id
            AND master.source_object_id = ce.series_master_source_object_id
            AND master.deleted_at IS NULL
          LIMIT 1
        )`.as('series_master_title'),
        sql<boolean | null>`(
          SELECT master.is_all_day
          FROM calendar_event master
          WHERE master.tenant_id = ce.tenant_id
            AND master.user_id = ce.user_id
            AND master.source_provider = ce.source_provider
            AND master.source_account_id = ce.source_account_id
            AND master.source_object_id = ce.series_master_source_object_id
            AND master.deleted_at IS NULL
          LIMIT 1
        )`.as('series_master_is_all_day'),
      ])
      .where('ce.tenant_id', '=', tenantId)
      .where('ce.user_id', '=', userId)
      .where(calendarActiveSql('ec'))
      .$if(!filters.include_hidden, query => query.where(calendarItemVisibleSql('ce','ec')))
      .where('ce.deleted_at', 'is', null)
      .where(
        sql<boolean>`(
        COALESCE(ce.start_time, ce.start_date::timestamptz) <= ${through}
        AND COALESCE(ce.end_time, ce.end_date::timestamptz) >= ${filters.start_date}
      )`
      )
      .$if(!!page?.seriesId, q => q.where(sql<boolean>`exists(select from ${calendarOccurrenceSources(scope)} source
        where source.id=${page!.seriesId}::uuid and ce.source_provider='sara' and ce.source_account_id=source.source_account_id
          and coalesce(ce.series_master_source_object_id,ce.source_object_id)=coalesce(source.series_master_source_object_id,source.source_object_id))`))
      .$if(!!page?.after, q => q.where(sql<boolean>`(${order},ce.id)>(${page!.after!.at}::timestamptz,${page!.after!.id}::uuid)`))
      .$if(!!page,q => q.orderBy(order,'asc').orderBy('ce.id','asc').limit(page!.size+1))
      .$if(!page,q => q.orderBy('ce.start_time','asc').orderBy('ce.start_date','asc').orderBy(calendarWeightSql('ec'),'desc'))
      .execute()

    let next_cursor: string | null = null
    if (page) {
      const more = rows.length > page.size
      if (more) rows.pop()
      const last = rows[rows.length-1]
      const key = more && last ? {at:last.cursor_at,id:last.id} : null
      if (key) next_cursor=Buffer.from(JSON.stringify(key)).toString('base64url')
    }
    const combined: Array<Record<string, any>> = rows
    if (grouped.length) {
      const anchors = [...new Set(grouped.map(row => row.occurrences.anchor))]
      const created = new Map((await this.db.selectFrom('calendar_event').select(['id','created_at'])
        .where('tenant_id','=',tenantId).where('user_id','=',userId)
        .where(sql<boolean>`id=any(${anchors}::uuid[])`).execute()).map(row => [row.id,row.created_at]))
      for (const row of grouped) {
        if (row.start_time > through || row.end_time < filters.start_date || (!row.item_visible && !filters.include_hidden)) continue
        const created_at = created.get(row.occurrences.anchor)
        if (!created_at) throw new Error('ICS_SOURCE_CHANGED')
        combined.push({ ...row, created_at, tenant_id: tenantId, user_id: userId, calendar_source_container_id: row.provider_calendar_id })
      }
      combined.sort((a,b) => +new Date(a.start_time ?? a.start_date) - +new Date(b.start_time ?? b.start_date))
    }
    const eventIds = combined.map(row => row.id)
    const attendeesByEvent = await this.getAttendeesByEventIds(eventIds)
    const contexts = await readCalendarEventContexts(this.db, { tenantId, userId }, eventIds)

    const markers = await calendarMarkerRefs(this.db,scope,eventIds)
    const marked=await applyTestObjectMarkers(this.db,tenantId,combined,row=>markers.get(row.id)!)
    let events = marked.map((row: any) => ({...this.toApiEvent(row, attendeesByEvent.get(row.id) || []),
      ...(row.occurrences && {occurrences:row.occurrences}),
      ...(contexts.get(row.id) ?? unknownCalendarEventContext({ provider: row.source_provider, account_id: row.source_account_id ?? null,
        calendar_id: row.calendar_container_id ?? null, calendar_name: row.calendar_name ?? null,
        provider_calendar_id: row.calendar_source_container_id ?? null })),
      ...(filters.export_ics && row.source_provider === 'sara' && row.raw?.ics_import && row.ical_uid &&
        { imported_slot: { uid: row.ical_uid, original: row.recurrence_id } }),
      is_test:row.is_test,...(row.test_marker_reason?{test_marker_reason:row.test_marker_reason}:{})}))

    if (filters.category) {
      events = events.filter((event) => (event.category || 'default') === filters.category)
    }

    if (filters.calendar_id) {
      events = events.filter((event) => event.calendar_id === filters.calendar_id)
    }

    if (filters.state) {
      events = events.filter((event) => (event.state || 'busy') === filters.state)
    }

    if (filters.search) {
      const needle = filters.search.toLowerCase()
      events = events.filter((event) =>
        [event.title, event.description || '', event.location || '']
          .join(' ')
          .toLowerCase()
          .includes(needle)
      )
    }

    return { events: filters.view==='today'?projectTodayCalendarApiEvents(events):events, next_cursor }
  }

  async getById(tenantId: string, userId: string, eventId: string): Promise<CalendarEvent> {
    const row = await this.db
      .selectFrom(calendarOccurrenceRows({tenantId,userId}, {ids:[eventId]}).as('ce'))
      .leftJoin('external_container as ec', 'ec.id', 'ce.calendar_container_id')
      .select([
        'ce.id',
        'ce.tenant_id',
        'ce.user_id',
        'ce.source_provider',
        'ce.source_account_id',
        'ce.source_object_id',
        'ce.title',
        'ce.description',
        'ce.start_time',
        'ce.end_time',
        'ce.start_date',
        'ce.end_date',
        'ce.is_all_day',
        'ce.location',
        'ce.conference',
        'ce.status',
        'ce.visibility',
        'ce.recurrence_rule',
        'ce.recurrence_raw',
        'ce.raw',
        'ce.calendar_container_id',
        'ce.created_at',
        'ce.updated_at',
        'ce.deleted_at',
        'ec.source_container_id as calendar_source_container_id',
        'ec.name as calendar_name',
        sql<string | null>`(
          SELECT master.title
          FROM calendar_event master
          WHERE master.tenant_id = ce.tenant_id
            AND master.user_id = ce.user_id
            AND master.source_provider = ce.source_provider
            AND master.source_account_id = ce.source_account_id
            AND master.source_object_id = ce.series_master_source_object_id
            AND master.deleted_at IS NULL
          LIMIT 1
        )`.as('series_master_title'),
        sql<boolean | null>`(
          SELECT master.is_all_day
          FROM calendar_event master
          WHERE master.tenant_id = ce.tenant_id
            AND master.user_id = ce.user_id
            AND master.source_provider = ce.source_provider
            AND master.source_account_id = ce.source_account_id
            AND master.source_object_id = ce.series_master_source_object_id
            AND master.deleted_at IS NULL
          LIMIT 1
        )`.as('series_master_is_all_day'),
      ])
      .where('ce.id', '=', eventId)
      .where('ce.tenant_id', '=', tenantId)
      .where('ce.user_id', '=', userId)
      .where(calendarActiveSql('ec'))
      .executeTakeFirst()

    // A series head projected into provider instances remains readable by its existing link.
    // Genuine deletion (including a later deletion after projection) still returns NOT_FOUND.
    const projection = row?.source_provider === 'google' ? (row.raw as any)?.sara_series_projection : null
    const projectionOnly = row?.deleted_at && typeof projection?.deleted_at === 'string' &&
      projection.deleted_at === new Date(row.deleted_at).toISOString() && !(row.raw as any)?.sara_provider_deletion
    if (!row || (row.deleted_at && !projectionOnly)) {
      throw new OperationError('Event not found', 'NOT_FOUND', 404)
    }

    const attendees = await this.getAttendees(eventId)
    const contexts = await readCalendarEventContexts(this.db, { tenantId, userId }, [eventId])
    const markers = await calendarMarkerRefs(this.db,{tenantId,userId},[eventId])
    const [marked]=await applyTestObjectMarkers(this.db,tenantId,[row],row=>markers.get(row.id)!)
    return {...this.toApiEvent(row, attendees),
      ...(contexts.get(eventId) ?? unknownCalendarEventContext({ provider: row.source_provider, account_id: row.source_account_id ?? null,
        calendar_id: row.calendar_container_id ?? null, calendar_name: row.calendar_name ?? null,
        provider_calendar_id: row.calendar_source_container_id ?? null })),is_test:marked.is_test,
      ...(marked.test_marker_reason?{test_marker_reason:marked.test_marker_reason}:{})}
  }

  /** Materialize the missing part only when the owner requests dates beyond the imported projection. */
  async ensureImportedRange(tenantId: string, userId: string, end: Date) {
    const { rows } = await repeatingImports({ tenantId, userId }, importEndsBefore(end)).execute(this.db)
    if (rows.length) await withOccurrences(async store => {
      for (const input of rows) await this.importICal(tenantId, userId, input, store, new Date(end.getTime() + 86400000))
    })
  }

  async exportImportedSeries(tenantId: string, userId: string, eventId: string) {
    const { calendarExportService } = await import('./CalendarExportService')
    const { rows } = await sql<{
      source: string | null; anchor: string | null; original: string | null; removed: boolean; edited: boolean; protected: boolean;
      title: string | null; description: string | null; location: string | null; start: string | null; end: string | null; allDay: boolean
    }>`select e.raw#>>'{ics_import,source}' as source, e.recurrence_id as original,
        case when jsonb_array_length(e.raw#>'{ics_import,runs}')>0 then e.id end as anchor,
        (e.deleted_at is not null and (e.raw#>>'{ics_import,excluded}') is distinct from 'true') as removed,
        e.raw#>>'{ics_import,edited}'='true' as edited, e.title,e.description,e.location,e.is_all_day as "allDay",
        coalesce(e.start_date::text,to_jsonb(e.start_time)#>>'{}') as start,
        coalesce((e.end_date+1)::text,to_jsonb(e.end_time)#>>'{}') as end,
        (c.id is null or c.deleted_at is not null or not ${calendarActiveSql('c')} or not ${calendarItemVisibleSql('e','c')}
          or exists(select from public.object_ref r where r.tenant_id=e.tenant_id and r.object_id in (e.id,c.id,a.id)
            and (r.no_ai_usage or (r.deleted_at is not null and e.deleted_at is null)
              or (r.visibility_scope<>'tenant' and r.owner_user_id is distinct from e.user_id)))) as protected
      from ${calendarOccurrenceRows({tenantId,userId},{ids:[eventId]})} seed join public.calendar_event e on e.tenant_id=seed.tenant_id
        and e.user_id=seed.user_id and e.source_provider=seed.source_provider and e.source_account_id=seed.source_account_id
        and coalesce(e.series_master_source_object_id,e.source_object_id)=coalesce(seed.series_master_source_object_id,seed.source_object_id)
      join public.integration_account a on a.id=e.source_account_id and a.tenant_id=e.tenant_id and a.user_id=e.user_id
        and a.provider='sara' and a.status='active' and a.deleted_at is null
      left join public.external_container c on c.id=e.calendar_container_id and c.tenant_id=e.tenant_id and c.user_id=e.user_id
        and c.source_account_id=a.id
      where seed.id=${eventId}::uuid and seed.tenant_id=${tenantId}::uuid and seed.user_id=${userId}::uuid
        and seed.source_provider='sara' and seed.deleted_at is null and seed.raw ? 'ics_import'`.execute(this.db)
    const anchor = rows.find(row => row.source)
    const source = anchor?.source
    if (!source || rows.some(row => row.protected) ||
        (anchor?.anchor && !await sourceCovered(this.db,{tenantId,userId},anchor.anchor))) throw new OperationError('ICS_SOURCE_UNAVAILABLE','NOT_FOUND',404)
    return calendarExportService.exportImportedSeries(source, rows.filter(row => row.edited || row.removed))
  }

  /** A file always belongs to the local account. A UID cannot select a live provider copy. */
  async importICal(tenantId: string, userId: string, input: CalendarImport, store: CalendarProjection, requestedEnd?: Date) {
    const { calendarExportService } = await import('./CalendarExportService')
    const account = await integrationAccountService.ensureSaraAccount(tenantId, userId)
    const container = await this.resolveCalendarContainerId(tenantId, userId, account.id)
    const series = (db: typeof this.db) => db.selectFrom('calendar_event')
      .select(['id','raw','source_object_id','ical_uid','deleted_at'])
      .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('source_provider', '=', 'sara')
      .where('source_account_id', '=', account.id)
      .where(eb => eb.or([eb('source_object_id','=',input.masterId), eb('series_master_source_object_id','=',input.masterId)]))
    type Member = Awaited<ReturnType<ReturnType<typeof series>['execute']>>[number]
    const meta = (row: Member) => (row.raw as any)?.ics_import
    const sourceRow = (db: typeof this.db) => series(db).where(sql<boolean>`raw#>>'{ics_import,source}' is not null`)
    // If another import commits while the iterator runs, plan again from the new source.
    for (;;) {
      const anchor = await sourceRow(this.db).executeTakeFirst()
      const priorSource = anchor && meta(anchor).source
      if (requestedEnd && priorSource !== input.source) throw new Error('ICS_SOURCE_CHANGED')
      const previousEnd = anchor && meta(anchor).through ? new Date(meta(anchor).through) : undefined
      const end = previousEnd && (!requestedEnd || previousEnd > requestedEnd) ? previousEnd : requestedEnd
      const merged = calendarExportService.mergeICal(input, priorSource, end)
      store.signal?.throwIfAborted()
      await store.call('reset')
      await merged.project(store, true)
      const projection = await store.call('projection')
      const originalSource = { source: merged.source, through: merged.through, recurring: merged.recurring,
        ...(projection.runs.length || (anchor && meta(anchor).runs?.length) ? projection : {}) }
      const total = await store.call('count')
      const result = await this.db.transaction().execute(async trx => {
        await sql`select pg_advisory_xact_lock(hashtextextended(${account.id + ':' + input.masterId},0))`.execute(trx)
        const locked = await sourceRow(trx).forUpdate().executeTakeFirst()
        if (locked?.id !== anchor?.id || (locked && (meta(locked).source !== priorSource ||
            meta(locked).through !== meta(anchor!).through))) return null
        if (requestedEnd && locked) {
          const scoped = await repeatingImports({ tenantId, userId }, sql<boolean>`e.id=${locked.id}::uuid`).execute(trx)
          if (!scoped.rows.length) throw new Error('ICS_SOURCE_CHANGED')
        }
        const anchorId = locked?.id ?? crypto.randomUUID()
        let changed = 0, removed = 0, retained = 0
        let after: string | undefined
        const now = new Date()
        // Check the current owner edits under row locks, including absent and deleted slots.
        for (;;) {
          store.signal?.throwIfAborted()
          const query = series(trx).orderBy('id').limit(PAGE_SIZE).forUpdate()
          const rows: Member[] = await (after ? query.where('id','>',after) : query).execute()
          if (!rows.length) break
          after = rows[rows.length - 1]!.id
          if (rows.some(row => !meta(row) || meta(row).removed_series || row.ical_uid !== input.uid))
            throw new Error('ICS_OWNER_CONFLICT')
          if (!locked) throw new Error('ICS_SOURCE_UNAVAILABLE')
          if (projection.runs.length) await store.call('restore', rows.map(row => row.source_object_id))
          if (requestedEnd) continue
          const present = await store.call('present', rows.map(row => row.source_object_id))
          const absent: Member[] = []
          for (const [index, row] of rows.entries()) {
            if (present[index] || row.deleted_at) continue
            if (meta(row).edited) retained++
            else absent.push(row)
          }
          if (absent.length) await store.call('record', 'absent', absent)
        }
        // Keep exactly one intact calendar resource, even when its first occurrence is cancelled.
        if (!locked && !total) {
          await trx.insertInto('calendar_event').values({ tenant_id: tenantId, user_id: userId, source_provider: 'sara',
            source_account_id: account.id, calendar_container_id: container, source_object_id: input.masterId,
            ical_uid: input.uid, status: 'cancelled', deleted_at: now, sync_state: 'tombstoned',
            raw: { ics_import: { ...originalSource, excluded: true } } } as any).execute()
        }
        if (locked && (priorSource !== merged.source || (requestedEnd && previousEnd && previousEnd < requestedEnd) ||
            (projection.runs.length && !meta(locked).runs))) {
          await trx.updateTable('calendar_event').set({ raw: { ...locked.raw as any,
            ics_import: { ...meta(locked), ...originalSource } } }).where('id', '=', locked.id)
            .where('tenant_id', '=', tenantId).where('user_id', '=', userId).execute()
        }
        let first = true
        for await (const page of store.pages()) {
          store.signal?.throwIfAborted()
          const rows = locked ? await series(trx).where('source_object_id', 'in', page.map(event => event.sourceObjectId)).forUpdate().execute() : []
          const existing = new Map(rows.map(row => [row.source_object_id, row]))
          const ids: string[] = []
          const inserts = []
          for (const event of page) {
            const id = event.sourceObjectId
            const prior = existing.get(id)
            if (prior && (meta(prior).edited || (prior.deleted_at && !meta(prior).excluded))) { retained++; continue }
            if (prior && !prior.deleted_at && locked && meta(locked).source === merged.source) continue
            const original = locked ? locked.id === prior?.id : first
            first = false
            const fields = {
              title: event.title, description: event.description, location: event.location, is_all_day: !!event.startDate,
              start_date: event.startDate, end_date: event.endDate, start_time: event.startDateTime ? new Date(event.startDateTime) : null,
              end_time: event.endDateTime ? new Date(event.endDateTime) : null, ical_uid: input.uid,
              status: event.status === 'tentative' ? 'tentative' : 'confirmed', deleted_at: null, sync_state: 'active',
              visibility: ['private','confidential','public'].includes(event.visibility) ? event.visibility : 'default',
              series_master_source_object_id: event.recurrenceId ? input.masterId : null, recurrence_id: event.recurrenceId,
              original_start_time: event.originalStartTime ? new Date(event.originalStartTime) : null,
              raw: { ...(prior?.raw as any || {}), ics_import: { recurrence: merged.recurrence,
                  ...(projection.runs.length && {anchor:anchorId}),
                organizer: event.attendees.find(attendee => attendee.isOrganizer)?.email ?? null,
                ...(original && originalSource) } },
            }
            if (prior) {
              const updated = await trx.updateTable('calendar_event').set(fields as any)
                .where('id','=',prior.id).where('tenant_id','=',tenantId).where('user_id','=',userId)
                .returning('id').executeTakeFirstOrThrow()
              ids.push(updated.id)
            } else {
              const eventId = original ? anchorId : (projection.runs.length || (locked && meta(locked).runs?.length))
                && event.originalStartTime ? calendarOccurrenceId(anchorId,Date.parse(event.originalStartTime)) : crypto.randomUUID()
              inserts.push({ ...fields, id:eventId, tenant_id: tenantId, user_id: userId, source_provider: 'sara',
                source_account_id: account.id, calendar_container_id: container, source_object_id: id })
            }
          }
          if (inserts.length) {
            const created = await trx.insertInto('calendar_event').values(inserts as any).returning('id').execute()
            for (const item of created) ids.push(item.id)
          }
          changed += ids.length
          if (ids.length) await store.call('record', 'changed', ids)
        }
        for await (const prior of store.records<Member>('absent')) {
          store.signal?.throwIfAborted()
          await trx.updateTable('calendar_event').set({ deleted_at: now, sync_state: 'tombstoned', raw: { ...prior.raw as any,
            ics_import: { ...meta(prior), excluded: true, ...(locked?.id === prior.id && originalSource) } } })
            .where('tenant_id','=',tenantId).where('user_id','=',userId).where('id','=',prior.id).execute()
          await new CalendarPreparedSemanticsService(trx).removePreparedBriefForEvent(tenantId, userId, prior.id)
          await store.call('record', 'removed', [prior.id])
          removed++
        }
        for (const kind of ['changed','removed']) for await (const recordPk of store.records<string>(kind))
          await auditLogService.logPrincipalMailProvenance(trx, { tenantId, tableName: 'calendar_event', recordPk })
        store.signal?.throwIfAborted()
        return { changed, removed, retained, through: merged.through }
      })
      if (!result) continue
      for await (const id of store.records<string>('removed'))
        await getKnowledgeJobService().invalidatePrimaryEntity(tenantId, 'calendar_event', id)
      for await (const id of store.records<string>('changed')) {
        await preparedObjectRegistrationService.registerCalendarEventById(tenantId, id)
        await getKnowledgeJobService().enqueueEntityRefresh({ tenantId, userId, entityType: 'calendar_event',
          entityId: id, source: 'calendar_service.create' })
      }
      return result
    }
  }

  async create(tenantId: string, userId: string, data: CreateEventData): Promise<CalendarEvent> {
    const saraAccount = await integrationAccountService.ensureSaraAccount(tenantId, userId)
    const sourceObjectId = data.provider_event_id || crypto.randomUUID()

    const containerId = await this.resolveCalendarContainerId(
      tenantId,
      userId,
      saraAccount.id,
      data.calendar_id
    )

    const now = new Date()
    const uiMeta = {
      category: data.category || 'default',
      color: data.color || null,
      bg_color: data.bg_color || null,
      border_color: data.border_color || null,
      drag_bg_color: null,
      state: data.state || 'busy',
      calendar_id: containerId,
      contact_id: data.contact_id || null,
      project_id: data.project_id || null,
    }

    const isAllDay = Boolean(data.all_day)

    await this.db
      .insertInto('calendar_event')
      .values({
        id: crypto.randomUUID(),
        tenant_id: tenantId,
        user_id: userId,
        source_provider: 'sara',
        source_account_id: saraAccount.id,
        source_object_id: sourceObjectId,
        calendar_container_id: containerId,
        title: data.title,
        description: data.description || null,
        location: data.location || null,
        is_all_day: isAllDay,
        start_time: isAllDay ? null : data.start_time,
        end_time: isAllDay ? null : data.end_time,
        start_date: isAllDay ? toDateOnlyString(data.start_time) : null,
        end_date: isAllDay ? toDateOnlyString(data.end_time) : null,
        status: 'confirmed',
        visibility: data.visibility || 'default',
        recurrence_rule: data.recurrence_rule || null,
        recurrence_raw: null,
        conference: null,
        ingested_at: now,
        created_at: now,
        updated_at: now,
        sync_state: 'active',
        raw: {
          ui: uiMeta,
        },
      } as any)
      .execute()

    const created = await this.db
      .selectFrom('calendar_event')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('source_provider', '=', 'sara')
      .where('source_account_id', '=', saraAccount.id)
      .where('source_object_id', '=', sourceObjectId)
      .executeTakeFirstOrThrow()

    const event = await this.getById(tenantId, userId, created.id)
    void getKnowledgeJobService()
      .enqueueEntityRefresh({
        tenantId,
        userId,
        entityType: 'calendar_event',
        entityId: created.id,
        source: 'calendar_service.create',
      })
      .catch((error) =>
        console.error('[KnowledgeJobService] Failed to enqueue calendar create refresh', error)
      )
    await preparedObjectRegistrationService.registerCalendarEventById(tenantId, created.id)
    return event
  }

  async update(
    tenantId: string,
    userId: string,
    eventId: string,
    changes: UpdateEventData
  ): Promise<CalendarEvent> {
    await materializeCalendarOccurrence(this.db,{tenantId,userId},eventId)
    const existing = await this.db
      .selectFrom('calendar_event')
      .selectAll()
      .where('id', '=', eventId)
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()

    if (!existing) {
      throw new OperationError('Event not found', 'NOT_FOUND', 404)
    }

    const currentMetadata = getLegacyUi(existing.raw)
    const nextMetadata = {
      ...currentMetadata,
      ...(changes.category !== undefined ? { category: changes.category || 'default' } : {}),
      ...(changes.color !== undefined ? { color: changes.color || null } : {}),
      ...(changes.bg_color !== undefined ? { bg_color: changes.bg_color || null } : {}),
      ...(changes.border_color !== undefined ? { border_color: changes.border_color || null } : {}),
      ...(changes.state !== undefined ? { state: changes.state || 'busy' } : {}),
      ...(changes.calendar_id !== undefined
        ? { calendar_id: changes.calendar_id || currentMetadata.calendar_id || null }
        : {}),
      ...(changes.contact_id !== undefined ? { contact_id: changes.contact_id || null } : {}),
      ...(changes.project_id !== undefined ? { project_id: changes.project_id || null } : {}),
    }

    let containerId = existing.calendar_container_id as string | null

    if (changes.calendar_id !== undefined) {
      const saraAccount = await integrationAccountService.ensureSaraAccount(tenantId, userId)
      containerId = await this.resolveCalendarContainerId(
        tenantId,
        userId,
        saraAccount.id,
        changes.calendar_id
      )
    }

    const nextAllDay =
      changes.all_day !== undefined ? Boolean(changes.all_day) : Boolean(existing.is_all_day)

    const startTime = changes.start_time ?? existing.start_time
    const endTime = changes.end_time ?? existing.end_time

    await this.db.transaction().execute(async (trx) => {
      await trx
      .updateTable('calendar_event')
      .set({
        title: changes.title ?? existing.title,
        description: changes.description !== undefined ? changes.description : existing.description,
        location: changes.location !== undefined ? changes.location : existing.location,
        is_all_day: nextAllDay,
        start_time: nextAllDay ? null : startTime || null,
        end_time: nextAllDay ? null : endTime || null,
        start_date: nextAllDay
          ? (toDateOnlyString(changes.start_time || existing.start_date || existing.start_time || new Date()) as any)
          : null,
        end_date: nextAllDay
          ? (toDateOnlyString(changes.end_time || existing.end_date || existing.end_time || new Date()) as any)
          : null,
        visibility: (changes.visibility || existing.visibility || 'default') as any,
        recurrence_rule:
          changes.recurrence_rule !== undefined
            ? changes.recurrence_rule
            : existing.recurrence_rule,
        calendar_container_id: containerId,
        raw: {
          ...(existing.raw || {}),
          ...((existing.raw as any)?.ics_import && { ics_import: { ...(existing.raw as any).ics_import, edited: true } }),
          ui: nextMetadata,
        },
        updated_at: new Date(),
      } as any)
      .where('id', '=', eventId)
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .execute()

      await auditLogService.logPrincipalMailProvenance(trx, {
        tenantId, tableName: 'calendar_event', recordPk: eventId,
      })
    })

    const event = await this.getById(tenantId, userId, eventId)
    void getKnowledgeJobService()
      .enqueueEntityRefresh({
        tenantId,
        userId,
        entityType: 'calendar_event',
        entityId: eventId,
        source: 'calendar_service.update',
      })
      .catch((error) =>
        console.error('[KnowledgeJobService] Failed to enqueue calendar update refresh', error)
      )
    await preparedObjectRegistrationService.registerCalendarEventById(tenantId, eventId)
    return event
  }

  async delete(tenantId: string, userId: string, eventId: string): Promise<void> {
    await materializeCalendarOccurrence(this.db,{tenantId,userId},eventId)
    const existing = await this.db
      .selectFrom('calendar_event')
      .select(['id'])
      .where('id', '=', eventId)
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()

    if (!existing) {
      throw new OperationError('Event not found', 'NOT_FOUND', 404)
    }

    await this.db.transaction().execute(async (trx) => {
      await trx
      .updateTable('calendar_event')
      .set({
        deleted_at: new Date(),
        sync_state: 'tombstoned' as any,
        updated_at: new Date(),
      })
      .where('id', '=', eventId)
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .execute()
      await new CalendarPreparedSemanticsService(trx).removePreparedBriefForEvent(
        tenantId, userId, eventId
      )
      await auditLogService.logPrincipalMailProvenance(trx, {
        tenantId, tableName: 'calendar_event', recordPk: eventId,
      })
    })

    await getKnowledgeJobService().invalidatePrimaryEntity(tenantId, 'calendar_event', eventId)
  }

  async getAttendees(eventId: string): Promise<CalendarAttendee[]> {
    const rows = await this.db
      .selectFrom('calendar_attendee')
      .selectAll()
      .where('calendar_event_id', '=', eventId)
      .execute()

    return rows.map((row: any) => this.toApiAttendee(row))
  }

  async addAttendee(
    tenantId: string,
    userId: string,
    eventId: string,
    attendee: {
      contact_id?: string
      email: string
      name?: string
      response_status?: 'accepted' | 'declined' | 'tentative' | 'needs_action'
      is_organizer?: boolean
      comment?: string
    }
  ): Promise<CalendarAttendee> {
    await materializeCalendarOccurrence(this.db,{tenantId,userId},eventId)
    await this.getById(tenantId, userId, eventId)

    const row = await this.db
      .insertInto('calendar_attendee')
      .values({
        id: crypto.randomUUID(),
        calendar_event_id: eventId,
        email: attendee.email,
        name: attendee.name || null,
        role: null,
        response_status: attendee.response_status || 'needs_action',
        is_organizer: attendee.is_organizer || false,
        is_self: false,
      })
      .onConflict((oc) =>
        oc.columns(['calendar_event_id', 'email']).doUpdateSet({
          name: attendee.name || null,
          response_status: attendee.response_status || 'needs_action',
          is_organizer: attendee.is_organizer || false,
        })
      )
      .returningAll()
      .executeTakeFirstOrThrow()

    await preparedObjectRegistrationService.registerCalendarEventById(tenantId, eventId)
    return this.toApiAttendee(row)
  }

  async updateAttendee(
    tenantId: string,
    userId: string,
    eventId: string,
    attendeeId: string,
    changes: {
      response_status?: 'accepted' | 'declined' | 'tentative' | 'needs_action'
      comment?: string
    }
  ): Promise<CalendarAttendee> {
    await this.getById(tenantId, userId, eventId)

    const existing = await this.db
      .selectFrom('calendar_attendee')
      .selectAll()
      .where('id', '=', attendeeId)
      .where('calendar_event_id', '=', eventId)
      .executeTakeFirst()

    if (!existing) {
      throw new OperationError('Attendee not found', 'NOT_FOUND', 404)
    }

    const row = await this.db
      .updateTable('calendar_attendee')
      .set({
        response_status: changes.response_status ?? existing.response_status,
      })
      .where('id', '=', attendeeId)
      .where('calendar_event_id', '=', eventId)
      .returningAll()
      .executeTakeFirstOrThrow()

    await preparedObjectRegistrationService.registerCalendarEventById(tenantId, eventId)
    return this.toApiAttendee(row)
  }

  async removeAttendee(
    tenantId: string,
    userId: string,
    eventId: string,
    attendeeId: string
  ): Promise<void> {
    await this.getById(tenantId, userId, eventId)

    await this.db
      .deleteFrom('calendar_attendee')
      .where('id', '=', attendeeId)
      .where('calendar_event_id', '=', eventId)
      .execute()
    await preparedObjectRegistrationService.registerCalendarEventById(tenantId, eventId)
  }

  async listCalendars(tenantId: string, userId: string): Promise<CalendarDefinition[]> {
    const saraAccount = await integrationAccountService.ensureSaraAccount(tenantId, userId)
    await this.ensureDefaultSaraCalendarContainer(tenantId, userId, saraAccount.id)

    const start = Date.now()
    const end = start + 30 * 86400000
    const [calendarRows, preferenceRow, spans] = await Promise.all([
      this.db
        .selectFrom('external_container as ec')
        .leftJoin('integration_account as ia', 'ia.id', 'ec.source_account_id')
        .select([
          'ec.id',
          'ec.source_provider',
          'ec.source_container_id',
          'ec.name',
          'ec.attributes',
          'ec.owner_settings',
          calendarSettingsVersionSql('ec').as('settings_version'),
          sql`(select jsonb_agg(jsonb_build_object('id',h->>'id','scope',h->>'scope','original',h->>'original',
            'title',e.title,'event_id',e.id)) from jsonb_array_elements(ec.owner_settings->'hidden_series') h
            left join lateral (select ce.id, ce.title from public.calendar_event ce
              where ce.tenant_id=ec.tenant_id and ce.user_id=ec.user_id and ce.calendar_container_id=ec.id
                and ce.source_provider=ec.source_provider and ce.source_account_id=ec.source_account_id
                and ce.deleted_at is null and ce.sync_state<>'tombstoned' and ce.visibility not in ('private','confidential')
                and (ce.source_object_id=h->>'occurrence' or (h->>'scope'<>'occurrence' and ce.series_master_source_object_id=h->>'master'))
                and not exists (select from public.object_ref r where r.tenant_id=ce.tenant_id and r.object_type='calendar_event'
                  and r.object_id=ce.id and (r.deleted_at is not null or r.no_ai_usage or
                    (r.visibility_scope<>'tenant' and r.owner_user_id is distinct from ce.user_id)))
              order by (ce.source_object_id=h->>'occurrence') desc, ce.id limit 1) e on true)`.as('hidden_series'),
          calendarWritableSql().as('writable'),
          sql<number>`(select count(*)::int from public.calendar_event ce
            where ce.calendar_container_id=ec.id and ce.tenant_id=ec.tenant_id and ce.user_id=ec.user_id
              and ce.deleted_at is null and ce.start_time>=${new Date(start)} and ce.start_time<${new Date(end)})`.as('event_count_30d'),
          'ia.account_label',
          'ia.provider_account_id',
          'ia.account_email',
          'ia.is_primary',
        ])
        .where('ec.tenant_id', '=', tenantId)
        .where('ec.user_id', '=', userId)
        .where('ec.product', '=', 'calendar')
        .where('ec.deleted_at', 'is', null)
        .where(calendarAccessibleSql('ec'))
        .orderBy('ia.is_primary', 'desc')
        .orderBy('ec.name', 'asc')
        .execute(),
      this.db
        .selectFrom('user_preferences')
        .select('additional_preferences')
        .where('user_id', '=', userId)
        .executeTakeFirst(),
      readCompactCalendarInventory(this.db,{tenantId,userId},[start,end],null,true),
    ])

    const projected = new Map<string,number>()
    for (const span of spans) {
      const time = span.start_time.getTime()
      if (time < start || time >= end) continue
      const id = span.calendar_container_id
      projected.set(id,(projected.get(id) ?? 0)+span.occurrences.count)
    }
    const preferredId = getCalendarPreferenceId(preferenceRow?.additional_preferences || null)
    const fallbackDefaultId =
      (preferredId && calendarRows.some((row: any) => String(row.id) === preferredId)
        ? preferredId
        : null) ||
      calendarRows.find(
        (row: any) => row.source_provider === 'sara' && row.source_container_id === 'default'
      )?.id ||
      calendarRows.find((row: any) => Boolean((row.attributes || {}).isDefaultCalendar))?.id ||
      calendarRows.find((row: any) => Boolean(row.is_primary))?.id ||
      calendarRows[0]?.id ||
      null

    return calendarRows.map((row: any) => {
      const provider = (row.source_provider || 'sara') as CalendarDefinition['provider']
      const attributes =
        row.attributes && typeof row.attributes === 'object'
          ? (row.attributes as Record<string, any>)
          : {}
      const colors = resolveCalendarColors(provider, attributes)
      const rawName = row.name || row.source_container_id || 'Calendar'
      const name =
        provider === 'sara' && row.source_container_id === 'default' && rawName === 'default'
          ? 'My Calendar'
          : rawName
      const ownerSettings = effectiveCalendarSettings({ name, owner_settings: row.owner_settings })

      return {
        id: String(row.id),
        provider,
        provider_calendar_id: String(row.source_container_id || row.id),
        name: ownerSettings.display_name,
        account_label:
          typeof row.account_label === 'string' && row.account_label.trim().length > 0
            ? row.account_label
            : provider === 'sara'
              ? 'SARA'
              : null,
        account_email:
          typeof row.account_email === 'string' && row.account_email.trim().length > 0
            ? row.account_email
            : null,
        color: colors.color,
        foreground_color: colors.foregroundColor,
        is_default: String(row.id) === String(fallbackDefaultId || ''),
        is_primary: Boolean(row.is_primary),
        writable: row.writable === true,
        ...(provider === 'caldav' && { dav: { edit: attributes.canEdit === true,
          remove: attributes.canDelete === true, scheduling: attributes.canSchedule === true } }),
        visible_by_default: ownerSettings.enabled,
        ...ownerSettings,
        provider_name: row.name,
        hidden_series: row.hidden_series ?? [],
        settings_version: row.settings_version,
        event_count_30d: Number(row.event_count_30d)+(projected.get(row.id) ?? 0),
      }
    })
  }

  private async getAttendeesByEventIds(
    eventIds: string[]
  ): Promise<Map<string, CalendarAttendee[]>> {
    const result = new Map<string, CalendarAttendee[]>()
    if (eventIds.length === 0) return result

    const rows = await this.db
      .selectFrom('calendar_attendee')
      .selectAll()
      .where(sql<boolean>`calendar_event_id=any(${eventIds}::uuid[])`)
      .execute()

    for (const row of rows as any[]) {
      const mapped = this.toApiAttendee(row)
      const list = result.get(mapped.calendar_event_id) || []
      list.push(mapped)
      result.set(mapped.calendar_event_id, list)
    }

    return result
  }

  private toApiEvent(sourceRow: any, attendees: CalendarAttendee[]): CalendarEvent {
    const row = withInheritedAllDay(sourceRow)
    const ui = getLegacyUi(row.raw)

    const startTime = asDateTimeOrFallback(row.start_time || null, row.start_date || null, false)
    const endTime = asDateTimeOrFallback(
      row.end_time || null,
      row.end_date || row.start_date || null,
      true
    )
    const startDate = toDateOnlyString(row.start_date || null)
    const endDate = toDateOnlyString(row.end_date || row.start_date || null)
    const title =
      normalizeMeaningfulTitle(row.title) ||
      normalizeMeaningfulTitle(row.series_master_title) ||
      'Untitled'
    const calendarId =
      nonEmptyString(row.calendar_container_id) ||
      nonEmptyString(ui.calendar_id) ||
      nonEmptyString(row.calendar_source_container_id) ||
      'default'

    return {
      id: row.id,
      tenant_id: row.tenant_id,
      user_id: row.user_id,
      provider_id: row.source_provider,
      provider_event_id: row.source_object_id,
      ...(row.source_provider === 'sara' && row.raw?.ics_import && { imported_series: true }),
      title,
      description: row.description || null,
      start_time: startTime,
      end_time: endTime,
      start_date: row.is_all_day ? startDate : null,
      end_date: row.is_all_day ? endDate : null,
      all_day: Boolean(row.is_all_day),
      location: row.location || null,
      meeting_url: pickMeetingUrl(row.conference),
      conference_data: row.conference || null,
      status: row.status || 'confirmed',
      recurrence_rule: row.recurrence_rule || null,
      recurrence_exceptions: Array.isArray(row.recurrence_raw)
        ? row.recurrence_raw.map((v: any) => new Date(v))
        : null,
      category: ui.category || 'default',
      color: ui.color || null,
      bg_color: ui.bg_color || null,
      border_color: ui.border_color || null,
      drag_bg_color: ui.drag_bg_color || null,
      state: ui.state || 'busy',
      visibility: row.visibility || 'default',
      calendar_id: calendarId,
      contact_id: ui.contact_id || null,
      project_id: ui.project_id || null,
      created_at: row.created_at,
      updated_at: row.updated_at,
      attendees,
    }
  }

  private toApiAttendee(row: any): CalendarAttendee {
    return {
      id: row.id,
      calendar_event_id: row.calendar_event_id,
      contact_id: null,
      email: row.email,
      name: row.name || null,
      response_status: row.response_status || 'needs_action',
      is_organizer: Boolean(row.is_organizer),
      is_self: Boolean(row.is_self),
      comment: null,
    }
  }

  private async ensureCalendarContainer(input: {
    tenantId: string
    userId: string
    sourceProvider: string
    sourceAccountId: string
    calendarId: string
    name: string
  }): Promise<string> {
    const row = await this.db
      .insertInto('external_container')
      .values({
        tenant_id: input.tenantId,
        user_id: input.userId,
        source_provider: input.sourceProvider as any,
        source_account_id: input.sourceAccountId,
        product: 'calendar',
        container_type: 'calendar',
        source_container_id: input.calendarId,
        name: input.name,
        attributes: {},
      } as any)
      .onConflict((oc) =>
        oc
          .columns([
            'tenant_id',
            'user_id',
            'source_provider',
            'source_account_id',
            'product',
            'source_container_id',
          ])
          .doUpdateSet({
            name: input.name,
            deleted_at: null,
            updated_at: new Date(),
          })
      )
      .returning('id')
      .executeTakeFirstOrThrow()

    return row.id
  }

  private async ensureDefaultSaraCalendarContainer(
    tenantId: string,
    userId: string,
    saraAccountId: string
  ): Promise<string> {
    return this.ensureCalendarContainer({
      tenantId,
      userId,
      sourceProvider: 'sara',
      sourceAccountId: saraAccountId,
      calendarId: 'default',
      name: 'My Calendar',
    })
  }

  private async resolveCalendarContainerId(
    tenantId: string,
    userId: string,
    saraAccountId: string,
    requestedCalendarId?: string | null
  ): Promise<string> {
    const normalized =
      typeof requestedCalendarId === 'string' && requestedCalendarId.trim().length > 0
        ? requestedCalendarId.trim()
        : null

    if (!normalized || normalized === 'default') {
      return this.ensureDefaultSaraCalendarContainer(tenantId, userId, saraAccountId)
    }

    const existingById = await this.db
      .selectFrom('external_container')
      .select('id')
      .where('id', '=', normalized)
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('product', '=', 'calendar')
      .where('deleted_at', 'is', null)
      .executeTakeFirst()

    if (existingById?.id) {
      return String(existingById.id)
    }

    const existingBySourceId = await this.db
      .selectFrom('external_container')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('product', '=', 'calendar')
      .where('source_container_id', '=', normalized)
      .where('deleted_at', 'is', null)
      .orderBy('updated_at', 'desc')
      .executeTakeFirst()

    if (existingBySourceId?.id) {
      return String(existingBySourceId.id)
    }

    return this.ensureDefaultSaraCalendarContainer(tenantId, userId, saraAccountId)
  }
}

export const calendarService = new CalendarService()
