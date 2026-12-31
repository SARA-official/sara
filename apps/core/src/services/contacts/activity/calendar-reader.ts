import { calendarEventActiveSql } from '../../CalendarOwnerSettings'
import type { FastifyRequest } from 'fastify'
import { sql, type Kysely, type RawBuilder } from 'kysely'
import { ContactsCalendarPageSchema, type ContactsCalendarWhen } from '@sara/contracts'
import { getDatabase, type Database } from '../../../config/database'
import { resolveAuthorizedContactScope } from '../read/scope/AuthorizedContactScope'
import {
  activityCount,
  activityScope,
  boundedLimit,
  decodeActivityCursor,
  encodeActivityCursor,
  iso,
  isMissingSchema,
  sortKey,
  type ActivityQuality,
} from './page'

type CalendarPage = ReturnType<typeof ContactsCalendarPageSchema.parse>

interface CalendarRow {
  id: string
  title: string | null
  starts_at: Date
  sort_key: string
  start_day: string | null
  ends_at: Date | null
  all_day: boolean | null
  location: string | null
  status: string | null
  provider: string | null
  organizer: boolean | null
  response_status: string | null
  attendee_count: string | number
}

/** A valid IANA zone, else `null`; the day a meeting links to is computed in it. */
export function calendarTimeZone(value: string | undefined): string | null {
  if (!value || value.length > 64) return null
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    return value
  } catch {
    return null
  }
}

/** `YYYY-MM-DD` of an instant in a zone; an all-day event keeps its own stored day. */
export function calendarDay(
  row: Pick<CalendarRow, 'starts_at' | 'start_day' | 'all_day'>,
  zone: string
): string {
  if (row.all_day && row.start_day && /^\d{4}-\d{2}-\d{2}$/.test(row.start_day))
    return row.start_day
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(row.starts_at))
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? ''
  return `${part('year')}-${part('month')}-${part('day')}`
}

/**
 * How complete the principal's calendars in SARA are. Provider calendars are synced for a window
 * (months back, months ahead), so what SARA holds of them is a lower bound; SARA's own calendar
 * is complete by construction.
 */
export function calendarCoverage(
  providers: readonly string[],
  hasAddress: boolean
): { quality: ActivityQuality; reason_codes: string[] } {
  if (!hasAddress) return { quality: 'unknown', reason_codes: ['contact_has_no_address'] }
  const external = providers.filter((provider) => provider !== 'sara')
  if (external.length === 0) return { quality: 'complete', reason_codes: ['no_provider_calendar'] }
  return { quality: 'partial', reason_codes: ['calendar_sync_window'] }
}

/**
 * Meetings with the contact from the principal's own calendars. Visibility is the calendar
 * domain's: `calendar_event.user_id` is the requesting user (as in `CalendarService.list`), never
 * a colleague's calendar. A meeting matches when one of the contact's addresses (legacy record and
 * canonical links, as the Communication tab resolves them) is an attendee or the organizer.
 */
export class ContactCalendarReader {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly clock: () => Date = () => new Date()
  ) {}

  async read(
    request: FastifyRequest,
    contactId: string,
    input: { when: ContactsCalendarWhen; limit?: number; cursor?: string; timeZone?: string }
  ): Promise<CalendarPage> {
    const scope = await resolveAuthorizedContactScope(this.db, request, contactId)
    const when = input.when
    const cursor = decodeActivityCursor(`calendar:${when}`, input.cursor)
    const limit = boundedLimit(input.limit)
    const zone = calendarTimeZone(input.timeZone) ?? 'UTC'
    const base = {
      kind: 'calendar' as const,
      contact_id: contactId,
      when,
      scope: activityScope(scope),
      sources: ['calendar_event', 'calendar_attendee'],
    }
    const unknown = (reason: string): CalendarPage =>
      ContactsCalendarPageSchema.parse({
        ...base,
        items: [],
        count: { value: null, relation: 'unknown' },
        next_cursor: null,
        coverage: { quality: 'unknown', reason_codes: [reason] },
      })
    const addresses = scope.addresses
    try {
      // The principal's calendars, and the providers of events they still hold (a calendar can be
      // disconnected while its synced events remain).
      const containers = await sql<{ provider: string }>`
        SELECT source_provider::text AS provider FROM external_container
        WHERE tenant_id = ${scope.tenantId}::uuid AND user_id = ${scope.principalId}::uuid
          AND product = 'calendar' AND deleted_at IS NULL
        UNION
        SELECT DISTINCT source_provider::text FROM calendar_event
        WHERE tenant_id = ${scope.tenantId}::uuid AND user_id = ${scope.principalId}::uuid
          AND deleted_at IS NULL`.execute(this.db)
      const coverage = calendarCoverage(
        containers.rows.map((row) => row.provider),
        addresses.length > 0
      )
      if (coverage.quality === 'unknown') return unknown(coverage.reason_codes[0]!)
      const list = sql.join(addresses.map((address) => sql`${address}`))
      const organizerAddress = sql`lower(coalesce(ce.raw->'organizer'->>'email',
        ce.raw->'organizer'->'emailAddress'->>'address', ''))`
      const startsAt = sql`coalesce(ce.start_time, ce.start_date::timestamptz)`
      const now = this.clock().toISOString()
      const predicate: RawBuilder<boolean> = sql<boolean>`ce.tenant_id = ${scope.tenantId}::uuid
        AND ce.user_id = ${scope.principalId}::uuid AND ce.deleted_at IS NULL
        AND ${calendarEventActiveSql('ce')}
        AND ${startsAt} IS NOT NULL
        AND (EXISTS (SELECT 1 FROM calendar_attendee ca WHERE ca.calendar_event_id = ce.id
              AND lower(ca.email) IN (${list}))
          OR ${organizerAddress} IN (${list}))
        AND ${when === 'upcoming' ? sql`${startsAt} >= ${now}::timestamptz` : sql`${startsAt} < ${now}::timestamptz`}`
      const after = cursor
        ? when === 'upcoming'
          ? sql`AND (${startsAt}, ce.id) > (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
          : sql`AND (${startsAt}, ce.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
        : sql``
      const order = when === 'upcoming' ? sql`starts_at ASC, id ASC` : sql`starts_at DESC, id DESC`
      const [total, page] = await Promise.all([
        sql<{ total: string }>`SELECT count(*)::text AS total FROM calendar_event ce
          WHERE ${predicate}`.execute(this.db),
        sql<CalendarRow>`SELECT ce.id,
            coalesce(nullif(btrim(ce.title), ''), (
              SELECT nullif(btrim(master.title), '') FROM calendar_event master
              WHERE master.tenant_id = ce.tenant_id AND master.user_id = ce.user_id
                AND master.source_provider = ce.source_provider
                AND master.source_account_id = ce.source_account_id
                AND master.source_object_id = ce.series_master_source_object_id
                AND master.deleted_at IS NULL AND ${calendarEventActiveSql('master')}
              LIMIT 1)) AS title,
            ${startsAt} AS starts_at, ${sortKey(startsAt)} AS sort_key,
            ce.start_date::text AS start_day,
            coalesce(ce.end_time, ce.end_date::timestamptz) AS ends_at,
            ce.is_all_day AS all_day, nullif(btrim(ce.location), '') AS location,
            ce.status::text AS status, ce.source_provider::text AS provider,
            (${organizerAddress} IN (${list}) OR EXISTS (SELECT 1 FROM calendar_attendee o
              WHERE o.calendar_event_id = ce.id AND o.is_organizer AND lower(o.email) IN (${list})))
              AS organizer,
            (SELECT ca.response_status FROM calendar_attendee ca
              WHERE ca.calendar_event_id = ce.id AND lower(ca.email) IN (${list})
              ORDER BY ca.is_organizer DESC, ca.id LIMIT 1) AS response_status,
            (SELECT count(*) FROM calendar_attendee ca WHERE ca.calendar_event_id = ce.id)
              AS attendee_count
          FROM calendar_event ce
          WHERE ${predicate} ${after}
          ORDER BY ${order} LIMIT ${limit + 1}`.execute(this.db),
      ])
      const rows = page.rows.slice(0, limit)
      const hasMore = page.rows.length > limit
      const last = rows.at(-1)
      return ContactsCalendarPageSchema.parse({
        ...base,
        items: rows.map((row) => ({
          id: row.id,
          title: row.title,
          starts_at: iso(row.starts_at),
          ends_at: iso(row.ends_at),
          all_day: Boolean(row.all_day),
          location: row.location,
          status: row.status || 'confirmed',
          contact_role: row.organizer ? 'organizer' : 'attendee',
          response_status: row.response_status,
          attendee_count: Number(row.attendee_count),
          provider: row.provider || 'sara',
          href: `/calendar?view=day&date=${calendarDay(row, zone)}`,
        })),
        count: activityCount(Number(total.rows[0]?.total ?? 0), coverage.quality),
        next_cursor:
          hasMore && last
            ? encodeActivityCursor(`calendar:${when}`, { at: last.sort_key, id: last.id })
            : null,
        coverage,
      })
    } catch (error) {
      if (isMissingSchema(error)) return unknown('calendar_source_unavailable')
      throw error
    }
  }
}
