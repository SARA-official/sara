/**
 * Calendar Export Service
 *
 * Exports calendar events to various formats:
 * - iCal (ICS) format - RFC 5545 standard
 * - JSON format - SARA internal format
 *
 * Created: 2026-02-10
 */

import type { CalendarEvent } from './CalendarService'
import { calendarOccurrenceId } from './calendarOccurrenceRows'
import { PAGE_SIZE } from './calendarOccurrenceStore'
import { setImmediate } from 'node:timers/promises'
import ICAL from 'ical.js'
import { createHash } from 'node:crypto'
import { prepareTimeZones } from './calendarRecurrence'
import type { CalendarProjection } from './calendarOccurrenceStore'
import { CALENDAR_SYNC_FORWARD_MONTHS } from './IntegrationSyncProfileService'

type Component = InstanceType<typeof ICAL.Component>
export type CalendarImport = { uid: string; masterId: string; source: string }
const slot = (item: Component) => {
  const rid = item.getFirstPropertyValue('recurrence-id')
  if (!(rid instanceof ICAL.Time)) return ''
  return rid.isDate ? rid.toString() : rid.toJSDate().toISOString()
}
const organizer = (item: Component) => String(item.getFirstPropertyValue('organizer') || '').toLowerCase()
const version = (item: Component) => {
  const sequence = Number(item.getFirstPropertyValue('sequence') || 0)
  const stamp = item.getFirstPropertyValue('dtstamp')
  if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error('ICS_INVALID_SEQUENCE')
  return { sequence, stamp: stamp instanceof ICAL.Time ? stamp.toUnixTime() : 0 }
}
const cancelled = (item: Component) => String(item.getFirstPropertyValue('status')).toUpperCase() === 'CANCELLED'
const newer = (item: Component, prior: Component) => {
  const next = version(item), before = version(prior)
  const diff = next.sequence - before.sequence || next.stamp - before.stamp
  if (diff) return diff > 0
  if (cancelled(item) !== cancelled(prior)) return cancelled(item)
  if (item.toString() !== prior.toString()) throw new Error('ICS_VERSION_CONFLICT')
  return false
}


export class CalendarExportService {
  /** Only the selected, authorized slots may enter a range export. Iterate the
   * same compact snapshot for both its finite recurrence sets and its overrides. */
  private *members(event: CalendarEvent): Generator<CalendarEvent> {
    const run = event.occurrences
    if (!run) { yield event; return }
    const original = Date.parse(run.original)
    for (let index=0; index<run.count; index++) {
      const offset = index*run.step_ms
      const slot = original+offset
      yield { ...event, id:calendarOccurrenceId(run.anchor,slot),
        start_time:new Date(+event.start_time+offset), end_time:new Date(+event.end_time+offset),
        ...(event.imported_slot && { imported_slot:{uid:event.imported_slot.uid, original:new Date(slot).toISOString()} }) }
    }
  }

  private *icalLines(events: CalendarEvent[], calendarName: string) {
    yield 'BEGIN:VCALENDAR'
    yield 'VERSION:2.0'
    yield 'PRODID:-//SARA//Calendar//EN'
    yield 'CALSCALE:GREGORIAN'
    yield 'METHOD:PUBLISH'
    yield 'X-WR-CALNAME:'+calendarName
    yield 'X-WR-TIMEZONE:UTC'
    yield 'X-WR-CALDESC:Exported from SARA'

    // A range export must not bring hidden or removed siblings back through an open RRULE.
    // Use the selected original slots as a finite recurrence set, then preserve their actual overrides.
    const groups = new Map<string, CalendarEvent[]>()
    for (const event of events) {
      if (!event.imported_slot?.original) continue
      const group = groups.get(event.imported_slot.uid) ?? []
      group.push(event)
      groups.set(event.imported_slot.uid, group)
    }
    for (const group of groups.values()) {
      group.sort((a,b) => a.imported_slot!.original!.localeCompare(b.imported_slot!.original!))
      const first = group[0]!
      const start = new Date(first.imported_slot!.original!)
      const duration = new Date(first.end_time).getTime() - new Date(first.start_time).getTime()
      const template = this.eventToICal({ ...first, start_time: start, end_time: new Date(start.getTime() + duration),
        imported_slot: { uid: first.imported_slot!.uid, original: null } })
      template.pop()
      yield* template
      if (group.length === 1 && (first.occurrences?.count ?? 1) === 1) yield 'RRULE:FREQ=DAILY;COUNT=1'
      for (const row of group) {
        for (const event of this.members(row)) {
          const original = event.imported_slot!.original!
          if (original === first.imported_slot!.original) continue
          yield 'RDATE' + (original.length === 10 ? ';VALUE=DATE:' : ':') + this.formatICalDate(original, original.length === 10)
        }
      }
      yield 'END:VEVENT'
    }
    for (const row of events) for (const event of this.members(row)) yield* this.eventToICal(event)
    yield 'END:VCALENDAR'
  }

  exportToICal(events: CalendarEvent[], calendarName: string = 'SARA Calendar'): string {
    return [...this.icalLines(events,calendarName)].join('\r\n')
  }

  async *streamRange(events: CalendarEvent[], format: 'ics' | 'json' | 'csv') {
    if (format==='ics') {
      let chunk: string[] = []
      for (const line of this.icalLines(events,'SARA Calendar')) {
        chunk.push(line)
        if (chunk.length === PAGE_SIZE && line !== 'END:VCALENDAR') {
          yield chunk.join('\r\n')+'\r\n'
          chunk = []
          await setImmediate()
        }
      }
      yield chunk.join('\r\n')
      return
    }
    if (format==='csv') yield this.exportToCSV([])
    else yield JSON.stringify(this.jsonExport([])).slice(0,-2)
    let emitted = false
    let page: CalendarEvent[] = []
    const flush = () => {
      if (format==='csv') {
        const csv=this.exportToCSV(page)
        return csv.slice(csv.indexOf('\n'))
      }
      return (emitted?',':'')+JSON.stringify(this.jsonExport(page).events).slice(1,-1)
    }
    for (const row of events) for (const event of this.members(row)) {
      page.push(event)
      if (page.length===PAGE_SIZE) {
        yield flush()
        emitted = true
        page = []
        await setImmediate()
      }
    }
    if (page.length) yield flush()
    if (format==='json') yield ']}'
  }

  /**
   * Convert a single event to iCal format
   */
  private eventToICal(event: CalendarEvent): string[] {
    const lines: string[] = [];
    const now = new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';

    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${this.escapeICalText(event.imported_slot?.uid || event.id)}`)
    const original = event.imported_slot?.original
    if (original) lines.push('RECURRENCE-ID' + (original.length === 10 ? ';VALUE=DATE:' : ':') +
      this.formatICalDate(original, original.length === 10))
    lines.push(`DTSTAMP:${now}`);
    lines.push(`CREATED:${this.formatICalDate(event.created_at)}`);
    lines.push(`LAST-MODIFIED:${this.formatICalDate(event.updated_at)}`);

    // Start and end times
    if (event.all_day) {
      const startDate = this.formatICalDate(event.start_time, true);
      const exclusive = new Date(event.end_time)
      exclusive.setUTCDate(exclusive.getUTCDate() + 1)
      const endDate = this.formatICalDate(exclusive, true);
      lines.push(`DTSTART;VALUE=DATE:${startDate}`);
      lines.push(`DTEND;VALUE=DATE:${endDate}`);
    } else {
      const startDate = this.formatICalDate(event.start_time);
      const endDate = this.formatICalDate(event.end_time);
      lines.push(`DTSTART:${startDate}`);
      lines.push(`DTEND:${endDate}`);
    }

    // Event details
    lines.push(`SUMMARY:${this.escapeICalText(event.title)}`);

    if (event.description) {
      lines.push(`DESCRIPTION:${this.escapeICalText(event.description)}`);
    }

    if (event.location) {
      lines.push(`LOCATION:${this.escapeICalText(event.location)}`);
    }

    if (event.meeting_url) {
      lines.push(`URL:${event.meeting_url}`);
    }

    // Status
    if (event.status === 'cancelled') {
      lines.push('STATUS:CANCELLED');
    } else if (event.status === 'tentative') {
      lines.push('STATUS:TENTATIVE');
    } else {
      lines.push('STATUS:CONFIRMED');
    }

    // Recurrence rule
    if (event.recurrence_rule) {
      lines.push(`RRULE:${event.recurrence_rule}`);
    }

    // Attendees
    if (event.attendees && event.attendees.length > 0) {
      for (const attendee of event.attendees) {
        lines.push(`ATTENDEE;CN=${attendee.name || attendee.email}:mailto:${attendee.email}`);
      }
    }

    lines.push('END:VEVENT');

    return lines;
  }

  /**
   * Format date for iCal
   */
  private formatICalDate(date: Date | string, dateOnly: boolean = false): string {
    const d = typeof date === 'string' ? new Date(date) : date;

    if (dateOnly) {
      // Format: YYYYMMDD
      return d.toISOString().split('T')[0].replace(/-/g, '');
    }

    // Format: YYYYMMDDTHHmmssZ
    return d.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
  }

  /**
   * Escape special characters in iCal text
   */
  private escapeICalText(text: string): string {
    return text
      .replace(/\\/g, '\\\\')
      .replace(/;/g, '\\;')
      .replace(/,/g, '\\,')
      .replace(/\n/g, '\\n')
      .split('')
      .join('')
      .match(/.{1,75}/g)
      ?.join('\r\n ') || text;
  }

  /**
   * Export events to JSON format
   */
  private jsonExport(events: CalendarEvent[]) {
    return {
      version: '1.0',
      exportedAt: new Date().toISOString(),
      calendar: 'SARA Calendar',
      events: events.map((event) => ({
        id: event.id,
        title: event.title,
        description: event.description,
        start: event.start_time,
        end: event.end_time,
        allDay: event.all_day,
        location: event.location,
        meetingUrl: event.meeting_url,
        status: event.status,
        recurrence: event.recurrence_rule,
        category: event.category,
        color: event.color,
        attendees: event.attendees,
        createdAt: event.created_at,
        updatedAt: event.updated_at,
      })),
    };

  }

  exportToJSON(events: CalendarEvent[], pretty: boolean = true): string {
    const data = this.jsonExport(events)
    return pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
  }

  /**
   * Export events to CSV format
   */
  exportToCSV(events: CalendarEvent[]): string {
    const headers = [
      'Subject',
      'Start Date',
      'Start Time',
      'End Date',
      'End Time',
      'All Day Event',
      'Description',
      'Location',
      'Categories',
    ];

    const rows = events.map((event) => {
      const start = new Date(event.start_time);
      const end = new Date(event.end_time);

      return [
        `"${event.title.replace(/"/g, '""')}"`,
        start.toISOString().split('T')[0],
        event.all_day ? '' : start.toTimeString().split(' ')[0].substring(0, 5),
        end.toISOString().split('T')[0],
        event.all_day ? '' : end.toTimeString().split(' ')[0].substring(0, 5),
        event.all_day ? 'True' : 'False',
        `"${(event.description || '').replace(/"/g, '""')}"`,
        `"${(event.location || '').replace(/"/g, '""')}"`,
        `"${(event.category || '').replace(/"/g, '""')}"`,
      ].join(',');
    });

    return [headers.join(','), ...rows].join('\n');
  }

  /**
   * Generate export filename with timestamp
   */
  generateFilename(format: 'ics' | 'json' | 'csv'): string {
    const timestamp = new Date().toISOString().split('T')[0];
    return `sara-calendar-${timestamp}.${format}`;
  }

  /** Export an entire explicitly selected local series. Never synthesize a finite RRULE for this path. */
  exportImportedSeries(source: string, changes: Array<{
    original: string | null; removed: boolean; title: string | null; description: string | null; location: string | null;
    start: string | null; end: string | null; allDay: boolean
  }>) {
    const root = new ICAL.Component(ICAL.parse(source))
    prepareTimeZones(root, undefined)
    const components = root.getAllSubcomponents('vevent')
    const master = components.find(c => !c.hasProperty('recurrence-id'))
    if (!master) throw new Error('ICS_MASTER_MISSING')
    const overrides = new Map(components.filter(c => c !== master).map(c => [slot(c), c]))
    let exclusionsChanged = false
    for (const change of changes) {
      const original = change.original
      const prior = original ? overrides.get(original) : master
      if (prior?.getFirstProperty('recurrence-id')?.getParameter('range')) throw new Error('ICS_RANGE_CHANGED')
      const rid = original ? original.length === 10 ? ICAL.Time.fromDateString(original)
        : ICAL.Time.fromJSDate(new Date(original), true) : null
      if (change.removed) {
        if (!rid) throw new Error('ICS_DELETED')
        // An older detached override may still exist in a prior import. Carry
        // its cancellation as well as excluding the slot from the rule.
        if (prior) {
          prior.updatePropertyWithValue('status', 'CANCELLED')
          prior.updatePropertyWithValue('sequence', version(prior).sequence + 1)
          prior.updatePropertyWithValue('dtstamp', ICAL.Time.fromJSDate(new Date(), true))
        }
        master.addPropertyWithValue('exdate', rid)
        exclusionsChanged = true
        continue
      }
      if (!change.start || !change.end) throw new Error('ICS_START_MISSING')
      const item = prior || new ICAL.Component(structuredClone(master.toJSON()))
      if (!prior && rid) {
        for (const field of ['rrule','exrule','rdate','exdate']) item.removeAllProperties(field)
        root.addSubcomponent(item)
        new ICAL.Event(item).recurrenceId = rid
      }
      const event = new ICAL.Event(item)
      event.startDate = change.allDay ? ICAL.Time.fromDateString(change.start) : ICAL.Time.fromJSDate(new Date(change.start), true)
      event.endDate = change.allDay ? ICAL.Time.fromDateString(change.end) : ICAL.Time.fromJSDate(new Date(change.end), true)
      for (const [field, value] of [['summary',change.title],['description',change.description],['location',change.location]] as const) {
        if (value === null) item.removeAllProperties(field)
        else item.updatePropertyWithValue(field, value)
      }
      item.updatePropertyWithValue('sequence', version(item).sequence + 1)
      item.updatePropertyWithValue('dtstamp', ICAL.Time.fromJSDate(new Date(), true))
    }
    if (exclusionsChanged) {
      master.updatePropertyWithValue('sequence', version(master).sequence + 1)
      master.updatePropertyWithValue('dtstamp', ICAL.Time.fromJSDate(new Date(), true))
    }
    return root.toString() + '\r\n'
  }

  /** Separate independent UIDs, keeping timezone definitions and exceptions with their master. */
  parseICal(icsContent: string): CalendarImport[] {
    const root = new ICAL.Component(ICAL.parse(icsContent))
    const method = String(root.getFirstPropertyValue('method') || 'PUBLISH').toUpperCase()
    if (root.name !== 'vcalendar' || !['PUBLISH', 'REQUEST', 'CANCEL'].includes(method)) throw new Error('ICS_INVALID_METHOD')
    const groups = new Map<string, Component>()
    for (const component of root.getAllSubcomponents('vevent')) {
      const uid = String(component.getFirstPropertyValue('uid') || '')
      if (!uid) throw new Error('ICS_UID_MISSING')
      let calendar = groups.get(uid)
      if (!calendar) {
        calendar = new ICAL.Component('vcalendar')
        for (const p of root.getAllProperties()) if (p.name !== 'method') calendar.addProperty(new ICAL.Property(structuredClone(p.toJSON())))
        for (const zone of root.getAllSubcomponents('vtimezone')) calendar.addSubcomponent(new ICAL.Component(structuredClone(zone.toJSON())))
        groups.set(uid, calendar)
      }
      const copy = new ICAL.Component(structuredClone(component.toJSON()))
      if (method === 'CANCEL') copy.updatePropertyWithValue('status', 'CANCELLED')
      calendar.addSubcomponent(copy)
    }
    if (!groups.size) throw new Error('ICS_EVENTS_MISSING')
    return [...groups].map(([uid, calendar]) => ({
      uid, masterId: 'import-' + createHash('sha256').update(uid).digest('hex'), source: calendar.toString(),
    }))
  }

  mergeICal(input: CalendarImport, previous?: string, requestedEnd?: Date) {
    const next = new ICAL.Component(ICAL.parse(input.source))
    const prior = previous ? new ICAL.Component(ICAL.parse(previous)) : null
    if (prior) {
      for (const zone of prior.getAllSubcomponents('vtimezone')) {
        if (!next.getTimeZoneByID(String(zone.getFirstPropertyValue('tzid'))))
          next.addSubcomponent(new ICAL.Component(structuredClone(zone.toJSON())))
      }
      prepareTimeZones(prior, undefined)
    }
    prepareTimeZones(next, undefined)
    const parts = new Map<string, Component>()
    for (const component of [...(prior?.getAllSubcomponents('vevent') ?? []), ...next.getAllSubcomponents('vevent')]) {
      const key = slot(component), existing = parts.get(key)
      if (component.getFirstPropertyValue('uid') !== input.uid) throw new Error('ICS_OWNER_CONFLICT')
      if (existing && organizer(existing) !== organizer(component)) throw new Error('ICS_ORGANIZER_CONFLICT')
      if (!existing || newer(component, existing)) parts.set(key, component)
    }
    const head = parts.get('')
    if (!head) throw new Error('ICS_MASTER_MISSING')
    // A first detached update has no prior override to compare. It can inherit
    // the head's organizer, but cannot introduce a conflicting identity.
    for (const component of parts.values()) {
      if (organizer(component) && organizer(component) !== organizer(head)) throw new Error('ICS_ORGANIZER_CONFLICT')
    }
    next.removeAllSubcomponents('vevent')
    for (const part of parts.values()) next.addSubcomponent(new ICAL.Component(structuredClone(part.toJSON())))
    const source = next.toString()
    const recurrence = head.getFirstProperty('rrule')?.toICALString() ?? null
    const end = new Date()
    end.setMonth(end.getMonth() + CALENDAR_SYNC_FORWARD_MONTHS)
    if (requestedEnd && requestedEnd > end) end.setTime(requestedEnd.getTime())
    const first = new ICAL.Event(head, { exceptions: [] }).startDate
    if (!first && !cancelled(head)) throw new Error('ICS_START_MISSING')
    if (first && first.toJSDate() >= end) end.setTime(first.toJSDate().getTime() + 86400000)
    const start = new Date(end)
    for (const component of parts.values()) {
      for (const name of ['dtstart','recurrence-id','rdate']) for (const prop of component.getAllProperties(name)) {
        for (const value of prop.getValues()) {
          const time = value instanceof ICAL.Period ? value.start : value
          if (time instanceof ICAL.Time && time.toJSDate() <= start) start.setTime(time.toJSDate().getTime() - 86400000)
        }
      }
    }
    const project = async (store: CalendarProjection, compact = false) => {
      const subdaily = head.getAllProperties('rrule').some(prop =>
        /(?:^|[:;])(?:FREQ=(?:SECONDLY|MINUTELY|HOURLY)|BY(?:SECOND|MINUTE|HOUR)=)/i.test(prop.toICALString()))
      if (!cancelled(head)) await store.call('project', { url: input.masterId, etag: null, data: source },
        { url: input.masterId, displayName: 'ICS' }, start, end, null, compact && subdaily ? 'intervals' : 'import')
    }
    return { source, recurrence, project, through: end.toISOString(), cancelled: cancelled(head),
      recurring: !cancelled(head) && (head.hasProperty('rrule') || head.hasProperty('rdate')) }
  }

}

export const calendarExportService = new CalendarExportService();
