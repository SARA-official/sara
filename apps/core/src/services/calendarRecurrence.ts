import ICAL from 'ical.js'
import { parentPort, workerData } from 'node:worker_threads'
import { deserialize, serialize } from 'node:v8'
import type { CalendarRun, CalendarRunTemplate } from './calendarOccurrenceRows'
import type { CalDavObject, CalDavCalendar } from './CalDavClient'

const DAY = 86400000

/** Safe, stable diagnostics: never include provider bodies, URLs, or credentials. */
export class CalDavError extends Error {
  readonly code: string
  readonly status?: number
  /** Host of a refused URL, so the caller can show it and ask. Never a full URL. */
  readonly host?: string
  constructor(code: string, status?: number, host?: string) {
    super(code)
    this.code = code
    this.status = status
    this.host = host
    this.name = 'CalDavError'
  }
}

type ICalTime = InstanceType<typeof ICAL.Time>
type ICalEvent = InstanceType<typeof ICAL.Event>
type ICalComponent = InstanceType<typeof ICAL.Component>

export interface CalDavEvent {
  sourceObjectId: string
  icalUid: string
  title: string | null
  description: string | null
  location: string | null
  startDateTime: string | null
  endDateTime: string | null
  startDate: string | null
  endDate: string | null
  status: string
  visibility: string
  recurrenceRule: string | null
  recurrenceRaw: unknown
  seriesMasterSourceObjectId: string | null
  recurrenceId: string | null
  originalStartTime: string | null
  conference: null
  sourceEtag: string | null
  sourceLastModifiedAt: string | null
  deleted: false
  raw: Record<string, unknown>
  attendees: Array<{
    name: string | null; email: string | null; role: string | null
    responseStatus: string | null; isOrganizer: boolean; isSelf: boolean
  }>
}

const valueText = (value: unknown): string | null => typeof value === 'string' && value.length ? value : null
const mailAddress = (value: unknown): string | null => typeof value === 'string' && /^mailto:/i.test(value) ? value.slice(7) : null

function zoneComponents(raw: string | undefined): ICalComponent[] {
  if (!raw) return []
  const component = new ICAL.Component(ICAL.parse(raw))
  return component.name === 'vtimezone' ? [component] : component.getAllSubcomponents('vtimezone')
}

/** CalDAV query dates use the calendar's declared zone, or the protocol's UTC default. */
/** The address this account is known by in one object: the login, or the account's calendar address that appears there. */
export function ownCalendarAddress(login: string | null | undefined, addresses: string[] | undefined, data: string): string | null {
  const mine = login?.toLowerCase()
  if (mine && addresses?.includes(mine)) return mine
  const text = data.replace(/\r?\n[ \t]/g, '').toLowerCase()
  return addresses?.find(address => text.includes('mailto:' + address)) ?? login ?? null
}

export function allDayWindow(calendar: CalDavCalendar, start: Date, end: Date): { start: string; end: string } {
  const zones = zoneComponents(calendar.timeZone)
  const component = zones[0]
  const zone = component ? new ICAL.Timezone({ component, tzid: String(component.getFirstPropertyValue('tzid')) })
    : ICAL.Timezone.utcTimezone
  const first = ICAL.Time.fromJSDate(start, true).convertToZone(zone)
  const last = ICAL.Time.fromJSDate(end, true).convertToZone(zone)
  if (last.hour || last.minute || last.second || end.getUTCMilliseconds()) last.adjust(1, 0, 0, 0)
  return { start: first.toString().slice(0, 10), end: last.toString().slice(0, 10) }
}

/** Time zones stay local to this resource: a different account cannot replace a global zone. */
export function prepareTimeZones(calendar: ICalComponent, fallback: string | undefined): void {
  const fallbackZones = zoneComponents(fallback)
  for (const zone of fallbackZones) {
    const id = String(zone.getFirstPropertyValue('tzid') || '')
    if (!id) throw new CalDavError('CALDAV_TIMEZONE_INVALID')
    if (!calendar.getTimeZoneByID(id)) calendar.addSubcomponent(new ICAL.Component(zone.toJSON()))
  }
  const defaultId = valueText(calendar.getFirstPropertyValue('x-wr-timezone')) ||
    valueText(fallbackZones[0]?.getFirstPropertyValue('tzid'))
  // A TZID can name an IANA zone without embedding a VTIMEZONE. Keep its
  // wall-clock recurrence in that zone without registering it across accounts.
  const zones = new Map<string, InstanceType<typeof ICAL.Timezone>>()
  const resolveZone = (id: string) => {
    const embedded = calendar.getTimeZoneByID(id) || zones.get(id)
    if (embedded) return embedded
    let format: Intl.DateTimeFormat
    try {
      format = new Intl.DateTimeFormat('en-GB', { timeZone: id, year: 'numeric', month: '2-digit',
        day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    } catch { throw new CalDavError('CALDAV_TIMEZONE_UNRESOLVED') }
    const zone = new ICAL.Timezone({ tzid: id })
    const offsetAt = (instant: number) => {
      const wall = Object.fromEntries(format.formatToParts(instant).map(part => [part.type, Number(part.value)]))
      return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - instant
    }
    zone.utcOffset = time => {
      // ICAL.js also compares date-only values while calculating week numbers.
      const clock = Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute, time.second)
      const before = offsetAt(clock - 36 * 3600000), after = offsetAt(clock + 36 * 3600000)
      if (before === after) return before / 1000
      // RFC 5545 uses the earlier instant for repeated times and the offset
      // before a gap for a nonexistent wall time.
      const valid = [before, after].filter(offset => offsetAt(clock - offset) === offset)
      return (valid.length ? Math.max(...valid) : before) / 1000
    }
    zones.set(id, zone)
    return zone
  }
  const defaultZone = defaultId ? resolveZone(defaultId) : null
  for (const component of calendar.getAllSubcomponents('vevent')) {
    for (const name of ['dtstart', 'dtend', 'recurrence-id', 'rdate', 'exdate']) {
      for (const property of component.getAllProperties(name)) {
        const id = valueText(property.getParameter('tzid'))
        for (const raw of property.getValues()) {
          const times = raw instanceof ICAL.Period ? [raw.start, raw.end].filter(Boolean) : [raw]
          for (const time of times) {
            if (!(time instanceof ICAL.Time) || time.isDate || time.zone === ICAL.Timezone.utcTimezone) continue
            const zone = id ? resolveZone(id) : defaultZone
            if (!zone) throw new CalDavError('CALDAV_TIMEZONE_UNRESOLVED')
            time.zone = zone
          }
        }
      }
    }
  }
}

function instant(time: ICalTime): string {
  if (!time || time.isDate || time.zone === ICAL.Timezone.localTimezone) throw new CalDavError('CALDAV_TIMEZONE_UNRESOLVED')
  const date = time.toJSDate()
  if (!Number.isFinite(date.getTime())) throw new CalDavError('CALDAV_EVENT_TIME_INVALID')
  return date.toISOString()
}

/** Stable identity uses the provider resource, UID and original recurrence time, never a moved start. */
function normalizedEvent(object: CalDavObject, master: ICalEvent, item: ICalEvent,
  start: ICalTime, end: ICalTime, recurrenceId: ICalTime | null, ownerEmail: string | null): CalDavEvent {
  if (!master.uid || !start || !end || start.isDate !== end.isDate) throw new CalDavError('CALDAV_EVENT_INVALID')
  const identity = `${object.url}#${encodeURIComponent(master.uid)}`
  const recurrenceKey = recurrenceId ? recurrenceId.isDate ? recurrenceId.toString() : instant(recurrenceId) : null
  const field = (name: string) => (item.component.hasProperty(name) ? item.component : master.component).getFirstPropertyValue(name)
  const organizerComponent = item.component.hasProperty('organizer') ? item.component : master.component
  const organizerEmail = mailAddress(field('organizer'))
  const attendeeProperties = item.component.hasProperty('attendee') ? item.attendees : master.attendees
  const attendees = attendeeProperties.map(property => {
    const email = mailAddress(property.getFirstValue())
    const role = String(property.getParameter('role') || '').toUpperCase()
    return { name: valueText(property.getParameter('cn')), email,
      role: role === 'OPT-PARTICIPANT' ? 'optional' : 'required',
      responseStatus: valueText(property.getParameter('partstat'))?.toLowerCase() || null,
      isOrganizer: Boolean(email && organizerEmail && email.toLowerCase() === organizerEmail.toLowerCase()),
      isSelf: Boolean(email && ownerEmail && email.toLowerCase() === ownerEmail.toLowerCase()) }
  })
  if (organizerEmail && !attendees.some(attendee => attendee.email?.toLowerCase() === organizerEmail.toLowerCase())) {
    attendees.push({ name: valueText(organizerComponent.getFirstProperty('organizer')?.getParameter('cn')), email: organizerEmail,
      role: 'required', responseStatus: null, isOrganizer: true,
      isSelf: Boolean(ownerEmail && organizerEmail.toLowerCase() === ownerEmail.toLowerCase()) })
  }
  if (end.compare(start) < 0 || start.isDate && end.compare(start) === 0) throw new CalDavError('CALDAV_EVENT_TIME_INVALID')
  const exclusiveEnd = end.clone()
  if (start.isDate) exclusiveEnd.adjust(-1, 0, 0, 0)
  const modified = item.component.getFirstPropertyValue('last-modified') || master.component.getFirstPropertyValue('last-modified')
  const rules = master.component.getAllProperties('rrule').map(property => property.toICALString())
  return {
    sourceObjectId: recurrenceKey ? `${identity}#${encodeURIComponent(recurrenceKey)}` : identity,
    icalUid: master.uid, title: valueText(field('summary')), description: valueText(field('description')), location: valueText(field('location')),
    startDateTime: start.isDate ? null : instant(start), endDateTime: end.isDate ? null : instant(end),
    startDate: start.isDate ? start.toString() : null, endDate: start.isDate ? exclusiveEnd.toString() : null,
    status: String(field('status') || 'confirmed').toLowerCase(),
    visibility: String(field('class') || 'default').toLowerCase(),
    recurrenceRule: recurrenceKey ? null : rules[0] || null, recurrenceRaw: rules.length ? rules : null,
    seriesMasterSourceObjectId: recurrenceKey ? identity : null, recurrenceId: recurrenceKey,
    originalStartTime: recurrenceId && !recurrenceId.isDate ? instant(recurrenceId) : null,
    conference: null, sourceEtag: object.etag,
    sourceLastModifiedAt: modified instanceof ICAL.Time ? instant(modified) : null,
    deleted: false,
    raw: { caldav_resource_url: object.url, ical_component: item.component.toJSON(), caldav_original_recurrence_id: recurrenceKey,
      caldav_attendees: attendees },
    attendees,
  }
}

function expand(object: CalDavObject, calendar: CalDavCalendar, start: Date, end: Date,
  ownerEmail: string | null, store: (event: CalDavEvent, item: ICalComponent, length?: number, step?: number) => void, history: boolean, intervals: boolean): Date {
  try {
    const component = new ICAL.Component(ICAL.parse(object.data))
    if (component.name !== 'vcalendar') throw new CalDavError('CALDAV_OBJECT_INVALID')
    prepareTimeZones(component, calendar.timeZone)
    const components = component.getAllSubcomponents('vevent')
    if (history && !components.length && component.getFirstSubcomponent('vtodo')) return start
    if (!components.length) throw new CalDavError('CALDAV_OBJECT_EMPTY')
    const masters = components.filter(event => !event.hasProperty('recurrence-id'))
    if (!masters.length) throw new CalDavError('CALDAV_SERIES_MASTER_MISSING')
    if (history) for (const item of components) {
      for (const name of ['dtstart', 'recurrence-id', 'rdate']) {
        for (const property of item.getAllProperties(name)) {
          for (const value of property.getValues()) {
            const time = value instanceof ICAL.Period ? value.start : value
            if (time instanceof ICAL.Time && time.toJSDate() < start) start.setTime(time.toJSDate().getTime() - DAY)
          }
        }
      }
    }
    const days = allDayWindow(calendar, start, end)
    const append = (master: ICalEvent, item: ICalEvent, first: ICalTime, last: ICalTime, original: ICalTime | null) => {
      if (String(item.component.getFirstPropertyValue('status')).toLowerCase() === 'cancelled') return
      const event = normalizedEvent(object, master, item, first, last, original, ownerEmail)
      const inWindow = first.isDate
        ? first.toString() < days.end && last.toString() > days.start
        : Date.parse(event.startDateTime!) < end.getTime() &&
          (Date.parse(event.endDateTime!) > start.getTime() || event.startDateTime === event.endDateTime && Date.parse(event.startDateTime!) >= start.getTime())
      if (inWindow) store(event, item.component)
    }
    const uids = new Set<string>()
    for (const head of masters) {
      const uid = valueText(head.getFirstPropertyValue('uid'))
      if (!uid || uids.has(uid)) throw new CalDavError('CALDAV_EVENT_IDENTITY_INVALID')
      uids.add(uid)
      const exceptions = components.filter(event => event.hasProperty('recurrence-id') && event.getFirstPropertyValue('uid') === uid)
      const master = new ICAL.Event(head, { strictExceptions: true, exceptions })
      if (String(head.getFirstPropertyValue('status')).toLowerCase() === 'cancelled') continue
      if (!master.isRecurring()) {
        if (exceptions.length) throw new CalDavError('CALDAV_RECURRENCE_INVALID')
        append(master, master, master.startDate, master.endDate, null)
        continue
      }
      // A moved occurrence or THISANDFUTURE range can enter the window from beyond its original end.
      const moved = exceptions.map(event => new ICAL.Event(event))
      let backwardsShift = 0
      const cancelled = new Set<string>()
      for (const exception of moved) {
        if (String(exception.component.getFirstPropertyValue('status')).toLowerCase() === 'cancelled') {
          if (!exception.recurrenceId) throw new CalDavError('CALDAV_RECURRENCE_INVALID')
          cancelled.add(exception.recurrenceId.isDate ? exception.recurrenceId.toString() : instant(exception.recurrenceId))
          // Cancelled overrides may contain only UID/RECURRENCE-ID. ICAL.js reads DTSTART/DTEND
          // before returning the override, including when applying a THISANDFUTURE cancellation.
          if (!exception.startDate) exception.startDate = exception.recurrenceId.clone()
          if (!exception.component.hasProperty('dtend') && !exception.component.hasProperty('duration')) {
            const cancelledEnd = exception.startDate.clone()
            cancelledEnd.addDuration(master.duration)
            exception.endDate = cancelledEnd
          }
          continue
        }
        if (!exception.startDate || !exception.recurrenceId) throw new CalDavError('CALDAV_RECURRENCE_INVALID')
        if (!exception.component.hasProperty('dtend') && !exception.component.hasProperty('duration')) {
          const inheritedEnd = exception.startDate.clone()
          inheritedEnd.addDuration(master.duration)
          exception.endDate = inheritedEnd
        }
        backwardsShift = Math.max(backwardsShift, (exception.recurrenceId.toUnixTime() - exception.startDate.toUnixTime()) * 1000)
      }
      const periodEnds = new Map<string, ICalTime>()
      const hasPeriods = head.getAllProperties('rdate').some(property => property.getValues().some(value => value instanceof ICAL.Period))
      let iteratorEvent = master
      if (hasPeriods) {
        // ICAL.js expands date RDATEs but not PERIOD values. Normalize only an iterator copy;
        // retain the source component and each explicit period duration for the stored evidence.
        const iteratorCalendar = new ICAL.Component(ICAL.parse(component.toString()))
        prepareTimeZones(iteratorCalendar, calendar.timeZone)
        const iteratorHead = iteratorCalendar.getAllSubcomponents('vevent').find(event =>
          !event.hasProperty('recurrence-id') && event.getFirstPropertyValue('uid') === uid)!
        for (const property of iteratorHead.getAllProperties('rdate')) {
          const values = property.getValues()
          if (!values.some(value => value instanceof ICAL.Period)) continue
          for (const value of values) {
            if (!(value instanceof ICAL.Period)) throw new CalDavError('CALDAV_RECURRENCE_INVALID')
            periodEnds.set(instant(value.start), value.getEnd())
          }
          property.resetType('date-time')
          property.setValues(values.map(value => value.start))
        }
        iteratorEvent = new ICAL.Event(iteratorHead, { exceptions: [] })
      }
      // UTC subdaily clocks without calendar selectors have constant spacing.
      // Split their ordinal range at exclusions and overrides, preserving the
      // original COUNT. Calendar selectors and range overrides use ICAL as before.
      const rules = head.getAllProperties('rrule')
      const exdates = head.getAllProperties('exdate').flatMap(p => p.getValues())
      const simple = intervals && rules.length === 1 && !head.hasProperty('rdate') && !head.hasProperty('exrule') &&
        exceptions.every(e => !e.getFirstProperty('recurrence-id')?.getParameter('range')) &&
        moved.every(e => !e.recurrenceId.isDate && e.recurrenceId.zone === ICAL.Timezone.utcTimezone) &&
        exdates.every(v => v instanceof ICAL.Time && !v.isDate && v.zone === ICAL.Timezone.utcTimezone) &&
        !master.startDate.isDate && master.startDate.zone === ICAL.Timezone.utcTimezone && master.startDate.toJSDate() >= start &&
        /^RRULE:FREQ=(SECONDLY|MINUTELY|HOURLY)(?:;(?:COUNT=[1-9][0-9]*|INTERVAL=[1-9][0-9]*|UNTIL=\d{8}T\d{6}Z))*$/i.test(rules[0]!.toICALString())
      if (simple) {
        const rule = rules[0]!.getFirstValue() as InstanceType<typeof ICAL.Recur>
        const step = (rule.freq === 'SECONDLY' ? 1000 : rule.freq === 'MINUTELY' ? 60000 : 3600000) * rule.interval
        const base = master.startDate.toJSDate().getTime()
        const length = Math.min(rule.count ?? Infinity, Math.ceil((end.getTime()-base)/step),
          rule.until ? Math.floor((rule.until.toJSDate().getTime()-base)/step)+1 : Infinity)
        const skipped = new Set<number>()
        for (const date of [...exdates as ICalTime[], ...moved.map(e => e.recurrenceId)]) {
          const index = (date.toJSDate().getTime()-base)/step
          if (Number.isInteger(index) && index>=0 && index<length) skipped.add(index)
        }
        let offset = 0
        for (const index of [...skipped].sort((a,b) => a-b).concat(length)) {
          if (index>offset) {
            const first = ICAL.Time.fromJSDate(new Date(base+offset*step),true)
            const last = first.clone()
            last.addDuration(master.duration)
            store(normalizedEvent(object,master,master,first,last,first,ownerEmail),head,index-offset,step)
          }
          offset = index+1
        }
      } else {
        const expansion = iteratorEvent.iterator()
        let previous: number | undefined
        for (let occurrence = expansion.next(); occurrence; occurrence = expansion.next()) {
          const occurrenceTime = occurrence.toUnixTime() * 1000
          if (previous !== undefined && occurrenceTime <= previous) throw new CalDavError('CALDAV_RECURRENCE_NOT_ADVANCING')
          previous = occurrenceTime
          if (occurrenceTime >= end.getTime() + backwardsShift + DAY) break
          if (cancelled.has(occurrence.isDate ? occurrence.toString() : instant(occurrence))) continue
          const detail = master.getOccurrenceDetails(occurrence)
          const periodEnd = detail.item === master && !occurrence.isDate ? periodEnds.get(instant(occurrence)) : undefined
          // DTEND fixes elapsed duration across DST, while DURATION may express calendar days.
          const exactEnd = !periodEnd && !detail.startDate.isDate && detail.item.component.hasProperty('dtend')
            ? ICAL.Time.fromJSDate(new Date((detail.startDate.toUnixTime() + detail.item.duration.toSeconds()) * 1000), true)
            : detail.endDate
          append(master, detail.item, detail.startDate, periodEnd || exactEnd, detail.recurrenceId)
        }
      }
      // Exceptions may move into the window from an original occurrence later than the iterator horizon.
      for (const exception of moved) {
        if (String(exception.component.getFirstPropertyValue('status')).toLowerCase() !== 'cancelled')
          append(master, exception, exception.startDate, exception.endDate, exception.recurrenceId)
      }
    }
    if (components.some(event => event.hasProperty('recurrence-id') && !uids.has(String(event.getFirstPropertyValue('uid'))))) {
      throw new CalDavError('CALDAV_SERIES_MASTER_MISSING')
    }
    return start
  } catch (error) {
    if (error instanceof CalDavError) throw error
    if (error instanceof Error && 'code' in error && error.code === 'ERR_SQLITE_ERROR')
      throw new CalDavError('CALDAV_PROJECTION_FAILED')
    throw new CalDavError('CALDAV_ICAL_INVALID')
  }
}

// A projection lives for one import, collection or decision. SQLite's empty filename opens
// an anonymous private temporary file. Only the changing dates and lookup keys grow per slot.
// No DB connection or provider client is passed to the worker.
function occurrenceStore(db: import('node:sqlite').DatabaseSync) {
  db.exec(`
    CREATE TABLE slot (series INTEGER, rid, template INTEGER, first, last, UNIQUE(series,rid));
    CREATE TABLE journal (kind TEXT, data BLOB);
    CREATE INDEX by_kind ON journal(kind);
  `)
  const put = db.prepare(`INSERT INTO slot VALUES (?,?,?,?,?) ON CONFLICT(series,rid) DO UPDATE SET
    template=excluded.template, first=excluded.first, last=excluded.last WHERE slot.template>=?`)
  const get = db.prepare('SELECT * FROM slot WHERE series=? AND rid=?')
  const templates: CalDavEvent[] = []
  const prefixes: string[] = []
  const seriesByPrefix = new Map<string, number>()
  const byUid = new Map<string, Set<number>>()
  // Keep the full resource URL, UID and component once. Store ISO instants as exact
  // milliseconds and leave date-only values as dates, including their original type.
  const compact = (value: string | null) => value?.endsWith('Z') ? Date.parse(value) : value || ''
  const restore = (value: unknown) => typeof value === 'number' ? new Date(value).toISOString() : String(value)
  const lookup = (id: string) => {
    const single = seriesByPrefix.get(id)
    if (single !== undefined) return get.get(single, '')
    const split = id.lastIndexOf('#')
    const series = seriesByPrefix.get(id.slice(0, split))
    if (series === undefined || split < 0) return
    const suffix = id.slice(split + 1)
    let rid: string
    try { rid = decodeURIComponent(suffix) } catch { return }
    const key = compact(rid)
    if (!rid || Number.isNaN(key) || restore(key) !== rid || encodeURIComponent(rid) !== suffix) return
    return get.get(series, key)
  }
  const runs: Array<CalendarRun & { index: number }> = []
  let defaultTemplate: CalendarRunTemplate | undefined
  const fields = (event: CalDavEvent): CalendarRunTemplate => ({
    title:event.title, description:event.description, location:event.location,
    organizer:event.attendees.find(a => a.isOrganizer)?.email ?? null,
    status:event.status === 'tentative' ? 'tentative' : 'confirmed',
    visibility:['public','private','confidential'].includes(event.visibility)
      ? event.visibility as CalendarRunTemplate['visibility'] : 'default',
  })
  const count = db.prepare('SELECT count(*) AS n FROM slot')
  const page = db.prepare('SELECT rowid, * FROM slot WHERE rowid>? ORDER BY rowid LIMIT ?')
  const write = db.prepare('INSERT INTO journal VALUES (?,?)')
  const read = db.prepare('SELECT rowid,data FROM journal WHERE kind=? AND rowid>? ORDER BY rowid LIMIT ?')
  const materialize = (row: Record<string, unknown>) => {
    const event = templates[Number(row.template)]!
    const recurrenceId = restore(row.rid) || null
    const first = restore(row.first), last = restore(row.last)
    const sourceObjectId = prefixes[Number(row.series)]! + (recurrenceId ? '#' + encodeURIComponent(recurrenceId) : '')
    return { ...event, sourceObjectId, recurrenceId,
      startDate: event.startDate ? first : null, endDate: event.endDate ? last : null,
      startDateTime: event.startDateTime ? first : null, endDateTime: event.endDateTime ? last : null,
      originalStartTime: event.originalStartTime ? recurrenceId : null,
      raw: { ...event.raw, caldav_original_recurrence_id: recurrenceId } }
  }
  return {
    project(object: CalDavObject, calendar: CalDavCalendar, start: Date, end: Date,
      ownerEmail: string | null, mode: 'history' | 'window' | 'import' | 'intervals') {
      const firstTemplate = templates.length
      const keys = new Map<ICalComponent, number>()
      if (mode === 'history') {
        const root = new ICAL.Component(ICAL.parse(object.data))
        if (!root.getAllSubcomponents('vevent').length && root.getFirstSubcomponent('vtodo')) return start
      }
      const intervals = mode === 'intervals'
      return expand(object, calendar, start, end, ownerEmail, (event, item, length, step) => {
        let template = keys.get(item)
        if (template === undefined) {
          template = templates.push(event) - 1
          keys.set(item, template)
        }
        const prefix = mode === 'import' || intervals ? object.url : event.seriesMasterSourceObjectId || event.sourceObjectId
        let series = seriesByPrefix.get(prefix)
        if (series === undefined) {
          series = prefixes.push(prefix) - 1
          seriesByPrefix.set(prefix, series)
          const resources = byUid.get(event.icalUid) ?? new Set<number>()
          resources.add(series)
          byUid.set(event.icalUid, resources)
        }
        if (intervals && event.startDateTime && event.endDateTime && event.originalStartTime) {
          const rid = item.getFirstPropertyValue('recurrence-id')
          // A detached override is a real row. THISANDFUTURE projects subsequent
          // slots with the changed template while preserving their original dates.
          if (!rid || (rid instanceof ICAL.Time && instant(rid) !== event.recurrenceId)) {
            const first = Date.parse(event.startDateTime)
            const original = Date.parse(event.originalStartTime)
            const duration = Date.parse(event.endDateTime) - first
            const prior = runs[runs.length-1]
            const delta = prior ? (first-prior.first)/prior.count : 0
            if (length===undefined && prior && prior.index===template && prior.duration===duration && delta>0 &&
                (prior.original ?? prior.first)-prior.first === original-first &&
                (prior.count===1 || prior.step===delta)) {
              prior.step = delta
              prior.count++
              return
            }
            if (!defaultTemplate) defaultTemplate = fields(event)
            runs.push({index:template, first, duration, count:length ?? 1, step:step ?? 1000,
              ...(first!==original && {original}),
              ...(runs.length && template!==runs[0]!.index ? {template:fields(event)} : {})})
            // Keep the first occurrence as the durable source anchor.
            if (runs.length>1) return
          }
        }
        const inserted = put.run(series, compact(event.recurrenceId), template, compact(event.startDate || event.startDateTime),
          compact(event.endDate || event.endDateTime), firstTemplate)
        if (!inserted.changes) throw new CalDavError('CALDAV_EVENT_IDENTITY_DUPLICATE')
      }, mode === 'history', intervals)
    },
    projection() {
      return { template: defaultTemplate ?? null, runs: runs.map(({index, ...run}) => run) }
    },
    // Preserve every already-persisted primary key, including edited/deleted slots,
    // when an exception is withdrawn or an earlier materialization is reimported.
    restore(ids: string[]) {
      if (!runs.length) return
      for (const id of ids) {
        if (lookup(id)) continue
        const split = id.lastIndexOf('#')
        const series = seriesByPrefix.get(id.slice(0,split))
        if (split < 0 || series === undefined) continue
        const ms = Date.parse(decodeURIComponent(id.slice(split+1)))
        if (!Number.isFinite(ms)) continue
        let low = 0, high = runs.length
        while (low < high) {
          const mid = Math.floor((low+high)/2)
          const run = runs[mid]!
          if ((run.original ?? run.first) <= ms) low = mid+1
          else high = mid
        }
        const run = runs[low-1]
        if (!run) continue
        const offset = ms - (run.original ?? run.first)
        if (offset % run.step || offset/run.step >= run.count) continue
        put.run(series, ms, run.index, run.first+offset, run.first+offset+run.duration, 0)
      }
    },
    count() { return Number(count.get()!.n) },
    find(ids: string[]) { return ids.map(id => { const row = lookup(id); return row && materialize(row) }) },
    present(ids: string[]) { return ids.map(id => !!lookup(id)) },
    move(uid: string | null, rid: string | null) {
      let match: { id: string; master: string | null } | null = null
      if (!uid) return null
      for (const series of byUid.get(uid) ?? []) {
        const row = get.get(series, compact(rid))
        if (!row || (restore(row.rid) || null) !== rid) continue
        if (match) throw new CalDavError('CALDAV_AMBIGUOUS_MOVE')
        const event = materialize(row)
        match = { id: event.sourceObjectId, master: event.seriesMasterSourceObjectId }
      }
      return match
    },
    page(after: number, size: number) {
      return page.all(after, size)
        .map(row => ({ cursor: Number(row.rowid), event: materialize(row) }))
    },
    record(kind: string, values: unknown[]) {
      for (const value of values) write.run(kind, serialize(value))
    },
    read(kind: string, after: number, size: number) {
      return read.all(kind, after, size).map(row => ({ cursor: Number(row.rowid), value: deserialize(row.data as Uint8Array) }))
    },
    counts(object: CalDavObject, calendar: CalDavCalendar, original: string) {
      const root = new ICAL.Component(ICAL.parse(object.data))
      prepareTimeZones(root, calendar.timeZone)
      const head = root.getAllSubcomponents('vevent').find(item => !item.hasProperty('recurrence-id'))!
      const start = new ICAL.Event(head).startDate
      const end = start.isDate ? ICAL.Time.fromDateString(original)
        : ICAL.Time.fromJSDate(new Date(original), true).convertToZone(start.zone)
      return head.getAllProperties('rrule').map(rule => {
        const value = rule.getFirstValue()
        if (!(value instanceof ICAL.Recur) || !value.count) return null
        const iterator = value.iterator(start)
        let count = 0
        for (let t = iterator.next(); t && t.compare(end) < 0; t = iterator.next()) count++
        return count
      })
    },
  }
}

export type OccurrenceStore = ReturnType<typeof occurrenceStore>

if (parentPort && workerData === 'calendar-recurrence') {
  const port = parentPort
  void import('node:sqlite').then(({ DatabaseSync }) => {
    let db = new DatabaseSync('')
    let store = occurrenceStore(db)
    port.on('message', ({ method, args }: { method: keyof OccurrenceStore | 'reset'; args: unknown[] }) => {
      try {
        if (method === 'reset') {
          db.close()
          db = new DatabaseSync('')
          store = occurrenceStore(db)
          port.postMessage({})
          return
        }
        const value = Reflect.apply(store[method], store, args)
        port.postMessage({ value })
      } catch (error) {
        port.postMessage({ code: error instanceof CalDavError ? error.code : 'CALDAV_PROJECTION_FAILED' })
      }
    })
    port.once('close', () => db.close())
  })
}
