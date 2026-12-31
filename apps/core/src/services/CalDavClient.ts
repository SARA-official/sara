import { calendarQuery } from 'tsdav'
import { CalDavError } from './calendarRecurrence'
import { DavClient, davEndpoint, list, scalar, type DavCredentials } from './DavClient'

export { CalDavError }

export interface CalDavCalendar {
  url: string
  displayName: string
  syncToken?: string
  canCreate?: boolean
  canEdit?: boolean
  canDelete?: boolean
  canSchedule?: boolean
  outbox?: string
  addresses?: string[]
  owner?: boolean
  /** Raw CalDAV calendar-timezone (VCALENDAR/VTIMEZONE), when supplied by iCloud. */
  timeZone?: string
}

export interface CalDavObject {
  url: string
  etag: string | null
  data: string
  scheduleTag?: string | null
}

const ROOT_URL = 'https://caldav.icloud.com/'
const WELL_KNOWN = '/.well-known/caldav'
const utcRange = (date: Date): string => date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')

export const calendarEndpoint = (raw: string): string => davEndpoint(raw, WELL_KNOWN)

export class CalDavClient extends DavClient {
  constructor(credentials: DavCredentials) {
    super(credentials, ROOT_URL, WELL_KNOWN)
  }

  async discoverCalendars(): Promise<CalDavCalendar[]> {
    const principal = await this.discoverPrincipal()
    const home = await this.properties(principal, { 'c:calendar-home-set': {},
      'c:calendar-user-address-set': {}, 'c:schedule-outbox-URL': {} })
    const addresses = list(home.rows[0]?.props?.calendarUserAddressSet?.href).map(scalar)
      .filter((value): value is string => !!value && /^mailto:/i.test(value)).map(value => value.slice(7).toLowerCase())
    const outbox = scalar(home.rows[0]?.props?.scheduleOutboxURL?.href)
    const homes = list(home.rows[0]?.props?.calendarHomeSet?.href).map(scalar)
    if (!homes.length || homes.some(value => !value)) throw new CalDavError('CALDAV_HOME_MISSING')
    const calendars = new Map<string, CalDavCalendar>()
    for (const href of homes) {
      const result = await this.properties(this.target(href!, home.baseUrl), {
        'd:resourcetype': {}, 'd:displayname': {}, 'd:sync-token': {}, 'c:calendar-timezone': {},
        'd:owner': {}, 'd:current-user-privilege-set': {}, 'c:supported-calendar-component-set': {},
      }, '1')
      for (const row of result.rows) {
        if (!row.props?.resourcetype) throw new CalDavError('CALDAV_RESOURCE_TYPE_MISSING')
        if (!Object.prototype.hasOwnProperty.call(row.props.resourcetype, 'calendar')) continue
        if (!row.href) throw new CalDavError('CALDAV_CALENDAR_URL_MISSING')
        const url = this.target(row.href, result.baseUrl)
        const supported = list(row.props.supportedCalendarComponentSet?.comp)
        if (supported.length && !supported.some(comp => comp?._attributes?.name === 'VEVENT')) continue
        const privileges = list(row.props.currentUserPrivilegeSet?.privilege)
        const has = (key: string) => privileges.some(privilege => Object.hasOwn(privilege || {}, key))
        const writable = has('all') || has('write')
        const owner = scalar(row.props.owner?.href)
        calendars.set(url, {
          // Apple answers from a shard host, so the principal is compared by path there.
          owner: !!owner && (this.apple
            ? new URL(this.target(owner, result.baseUrl)).pathname === new URL(principal).pathname
            : this.target(owner, result.baseUrl) === principal),
          canCreate: writable || has('bind'),
          addresses, canEdit: writable || has('writeContent'),
          canDelete: writable || has('unbind'),
          canSchedule: !!outbox && !!addresses.length,
          outbox: outbox ? this.target(outbox, home.baseUrl) : undefined,
          url, displayName: scalar(row.props.displayname) ?? url,
          syncToken: scalar(row.props.syncToken), timeZone: scalar(row.props.calendarTimezone),
        })
      }
    }
    return [...calendars.values()]
  }

  async queryCalendar(calendarUrl: string, start?: Date, end?: Date): Promise<CalDavObject[]> {
    if ((start || end) && (!start || !end || !Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end)) {
      throw new CalDavError('CALDAV_INVALID_RANGE')
    }
    const result = await this.request(calendarUrl, (url, fetch) => calendarQuery({
      url,
      props: { 'd:getetag': {}, 'c:calendar-data': {} },
      filters: { 'comp-filter': { _attributes: { name: 'VCALENDAR' }, 'comp-filter': {
        _attributes: { name: 'VEVENT' }, ...(start && end && { 'time-range': { _attributes: { start: utcRange(start), end: utcRange(end) } } }),
      } } },
      depth: '1', fetch,
    }))
    const objects: CalDavObject[] = []
    for (const row of result.rows) {
      this.requireSuccess(row)
      if (!row.href && !row.props) continue // A valid empty multistatus.
      const data = scalar(row.props?.calendarData)
      if (!row.href || data === undefined) throw new CalDavError('CALDAV_OBJECT_DATA_MISSING')
      const href = this.target(row.href, result.baseUrl)
      objects.push({ url: this.apple ? href : this.member(calendarUrl, href), etag: scalar(row.props?.getetag) ?? null, data })
    }
    return objects
  }

  async getObject(objectUrl: string): Promise<CalDavObject> {
    try {
      let url = this.target(objectUrl)
      const response = await this.readFetch(url, { method: 'GET' }, target => { url = target })
      return { url, etag: response.headers.get('etag'), scheduleTag: response.headers.get('schedule-tag'), data: await response.text() }
    } catch (error) {
      if (error instanceof CalDavError) throw error
      throw new CalDavError('CALDAV_REQUEST_FAILED')
    }
  }

  async supportsScheduling(calendar: CalDavCalendar, role: 'organizer' | 'invitee'): Promise<boolean> {
    if (!calendar.canSchedule || !calendar.outbox) return false
    const response = await this.readFetch(calendar.url, { method: 'OPTIONS' })
    await response.body?.cancel()
    if (!(response.headers.get('dav') || '').split(/[,\s]+/).includes('calendar-auto-schedule')) return false
    const outbox = await this.properties(calendar.outbox, { 'd:current-user-privilege-set': {} })
    const privileges = list(outbox.rows[0]?.props?.currentUserPrivilegeSet?.privilege)
    const needed = role === 'organizer' ? 'scheduleSendInvite' : 'scheduleSendReply'
    return privileges.some(item => ['all', 'scheduleSend', needed].some(key => Object.hasOwn(item || {}, key)))
  }

  async writeObject(calendar: CalDavCalendar, object: CalDavObject, data: string | null, create = false) {
    if (create ? !calendar.canCreate || object.etag !== null || !data
      : !(data === null ? calendar.canDelete : calendar.canEdit) || !object.etag || !/^"[^"\r\n]+"$/.test(object.etag))
      throw new CalDavError('CALDAV_WRITE_NOT_AUTHORIZED')
    await this.writeResource(this.member(calendar.url, object.url), data === null ? 'DELETE' : 'PUT', data, {
      ...(create ? { 'if-none-match': '*' } : { 'if-match': object.etag! }),
      ...(object.scheduleTag && { 'if-schedule-tag-match': object.scheduleTag }),
      ...(data !== null && { 'content-type': 'text/calendar; charset=utf-8' }),
    })
  }

  async syncCalendar(calendarUrl: string, syncToken: string): Promise<{
    objects: CalDavObject[]; deletedUrls: string[]; syncToken: string
  }> {
    const changes = await this.syncMembers(calendarUrl, { 'd:getetag': {}, 'c:calendar-data': {} }, syncToken)
    const objects: CalDavObject[] = []
    for (const { url, row } of changes.rows) {
      if (!this.apple) this.member(calendarUrl, url)
      const data = scalar(row.props?.calendarData)
      objects.push(data === undefined ? await this.getObject(url) : { url, etag: scalar(row.props?.getetag) ?? null, data })
    }
    return { objects, deletedUrls: changes.deletedUrls, syncToken: changes.syncToken }
  }
}
