import { googleReminderPolicy } from './googleReminderPolicy'
import { createHash } from 'node:crypto'
import { sql } from 'kysely'
import { RRule } from 'rrule'
import { OperationError } from '../utils/errors'
import { calendarActiveSql, effectiveCalendarSettings } from './CalendarOwnerSettings'
import { calendarWritableSql } from './calendarWriteAccess'
import type { CalendarDecisionInput as Input, CalendarDecisionEvidence as Evidence, CalendarDecisionWrite as Write } from './calendarDecisionTypes'
import { integrationAccountService } from './IntegrationAccountService'
import { googleCalendarService } from './GoogleCalendarService'
import { getMicrosoftCalendarService } from './MicrosoftCalendarService'
import { microsoftCalendarIdType } from './microsoftCalendarIdentity'
import { presentLogin, presentPersonMaySendMail } from './GuestAccessService'

function changed(): never {
  throw new OperationError('CALENDAR_CHANGED', 'STALE_SOURCE', 409)
}
function unsupported(): never {
  throw new OperationError('CALENDAR_ACTION_UNAVAILABLE', 'FORBIDDEN', 403)
}
function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value, (_key, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v)).digest('hex')
}
const email = (value: unknown) => typeof value === 'string' ? value.trim().toLowerCase() : ''
const dateOnly = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value)
const instant = (value: string) => new Date(value).toISOString()

/** Re-resolve the stored account, calendar and all protected series members for every phase. */
async function resolve(input: Input, after: boolean) {
  const { db, tenantId, userId, eventId } = input
  const row = await db.selectFrom('calendar_event as e')
    .innerJoin('external_container as c', j => j.onRef('e.calendar_container_id', '=', 'c.id')
      .onRef('c.source_account_id', '=', 'e.source_account_id').onRef('c.user_id', '=', 'e.user_id')
      .onRef('c.tenant_id', '=', 'e.tenant_id').on(sql<boolean>`c.source_provider::text=e.source_provider::text`))
    .innerJoin('integration_account as a', j => j.onRef('a.id', '=', 'e.source_account_id')
      .onRef('a.user_id', '=', 'e.user_id').onRef('a.tenant_id', '=', 'e.tenant_id')
      .on(sql<boolean>`a.provider::text=e.source_provider::text`))
    .where('e.id', '=', eventId).where('e.tenant_id', '=', tenantId).where('e.user_id', '=', userId)
    .where('a.status', '=', 'active').where(sql<boolean>`a.deleted_at is null`).where('c.product', '=', 'calendar').where('c.container_type', '=', 'calendar')
    .where('c.deleted_at', 'is', null).where('c.sync_state', '!=', 'tombstoned').where(calendarActiveSql('c'))
    .$if(!after, q => q.where('e.deleted_at', 'is', null).where('e.status', '!=', 'cancelled'))
    .select(['e.source_provider as provider', 'e.source_object_id as occurrenceId', 'e.ical_uid as uid',
      'e.series_master_source_object_id as seriesId', 'e.source_etag as version',
      'a.id as accountId', 'a.provider_account_id', 'a.account_email', 'a.account_label',
      'c.id as containerId', 'c.source_container_id as calendarId', 'c.name', 'c.owner_settings',
      calendarWritableSql('c','a').as('writable')]).executeTakeFirst()
  if (!row || (row.provider !== 'google' && row.provider !== 'microsoft') ||
      !row.occurrenceId || !row.calendarId || (!after && (!row.version || !row.uid))) changed()
  if (input.action !== 'inspect' && !row.writable) unsupported()
  const provider = row.provider
  const masterId = row.seriesId || row.occurrenceId
  const members = await db.selectFrom('calendar_event as e')
    .where('e.tenant_id', '=', tenantId).where('e.user_id', '=', userId)
    .where('e.source_provider', '=', provider).where('e.source_account_id', '=', row.accountId)
    .where('e.calendar_container_id', '=', row.containerId)
    .where(eb => eb.or([eb('e.source_object_id', '=', masterId), eb('e.series_master_source_object_id', '=', masterId)]))
    .select(['e.id','e.source_object_id','e.source_etag','e.deleted_at','e.status','e.start_time',
      'e.end_time','e.start_date','e.end_date','e.original_start_time','e.recurrence_id',
      sql<boolean>`exists(select 1 from public.object_ref r where r.tenant_id=e.tenant_id and
        r.object_id=e.id and r.object_type='calendar_event' and r.no_ai_usage)`.as('protected')])
    .orderBy('e.id').execute()
  if (members.some(m => m.protected) || !members.some(m => m.id === eventId)) unsupported()
  const account = (await integrationAccountService.getActiveAccounts(tenantId, userId))
    .find(a => a.id === row.accountId && a.tenant_id === tenantId && a.user_id === userId && a.enabled_products.calendar &&
      a.provider === provider && a.status === 'active' && a.provider_account_id === row.provider_account_id)
  if (!account) changed()
  const token = await integrationAccountService.getValidAccessToken(account)
  return { ...row, provider, masterId, members, account, token, idType: microsoftCalendarIdType(account) } as const
}
type Local = Awaited<ReturnType<typeof resolve>>
type Alarm = { method: string; minutes: number }
type Member = {
  id: string; version: string; etag: string; uid: string; parent?: string; title: string
  description?: string | null; location?: string | null
  original: string; slot: string; start: string; end: string; zone: string | null
  organizer: string; own: boolean; self: string; response: string; guests: string[]
  alarms: Alarm[]; alarmsKnown: boolean; inherited: boolean; locked: boolean; privateCopy: boolean
  recurrence: string[]; fingerprint: string
}
function member(event: any, local: Local, defaults: Alarm[] | null = null): Member | undefined {
  const google = local.provider === 'google'
  if (!event || event.status === 'cancelled' || event.isCancelled === true) return
  const time = (v: any) => {
    if (google) return v?.dateTime || v?.date
    if (!v?.dateTime || (!event.isAllDay && v.timeZone !== 'UTC')) changed()
    return event.isAllDay ? v.dateTime.slice(0,10) : instant(v.dateTime.replace(/Z?$/, 'Z'))
  }
  const start = time(event.start), end = time(event.end)
  const parent = google ? event.recurringEventId : event.seriesMasterId
  const original = google ? time(event.originalStartTime) : event.isAllDay && parent
    ? event.occurrenceId?.match(/\.(\d{4}-\d{2}-\d{2})$/)?.[1] : event.originalStart
  const organizer = email(google ? event.organizer?.email : event.organizer?.emailAddress?.address)
  const own = google ? event.organizer?.self === true : event.isOrganizer
  const version = google ? event.etag : event.changeKey
  const uid = google ? event.iCalUID : event.iCalUId
  if (!event.id || !version || !uid || !organizer || !start || !end || (parent && !original) ||
      (google ? (!['confirmed','tentative'].includes(event.status) || event.attendeesOmitted) :
        (event.isCancelled !== false || typeof own !== 'boolean' || !Array.isArray(event.attendees)))) changed()
  const attendees: any[] = event.attendees ?? [] // Google omits the empty array on full GET.
  const address = (a: any) => email(google ? a.email : a.emailAddress?.address)
  if (attendees.some(a => !address(a))) changed()
  const self = attendees.find(a => google ? a.self : address(a) === email(local.account_email))
  const guests = attendees.filter(a => address(a) !== organizer || a.additionalGuests).map(address).sort()
  const inherited = google && event.reminders?.useDefault === true
  const policy = google ? googleReminderPolicy(event.reminders, defaults) : null
  const alarms: Alarm[] = google ? (policy?.effective ?? []) :
    (event.isReminderOn ? [{ method: 'popup', minutes: event.reminderMinutesBeforeStart }] : [])
  if ((!google && typeof event.isReminderOn !== 'boolean') ||
      alarms.some(a => !a.method || !Number.isInteger(a.minutes))) changed()
  return {
    id: event.id, version, etag: google ? event.etag : event['@odata.etag'] || '', parent, uid,
    title: (google ? event.summary : event.subject) || '', original: original || start,
    slot: (!google && event.occurrenceId?.match(/\.(\d{4}-\d{2}-\d{2})$/)?.[1]) || (original || start).slice(0,10),
    start, end, zone: google ? event.start?.timeZone || null :
      event.recurrence?.range?.recurrenceTimeZone || event.originalStartTimeZone || event.start.timeZone,
    organizer, own, self: self ? address(self) : '', guests,
    response: (google ? self?.responseStatus : event.responseStatus?.response) || '',
    alarms, alarmsKnown: !google || policy?.effective != null, inherited, locked: event.locked === true, privateCopy: event.privateCopy === true,
    recurrence: event.recurrence ? (google ? event.recurrence : [JSON.stringify(event.recurrence)]) : [],
    fingerprint: hash([event.creator, event.eventType, attendees, event.responseStatus, event.reminders, event.reminderMinutesBeforeStart]),
  }
}
// Only the two scopes of a personal reminder choice share a preparation
// snapshot. No reader or token survives this publication or enters the grant.
type GoogleReader = ReturnType<typeof googleCalendarService.seriesReader>
export type CalendarPreparationReads = {
  readers: Map<string, GoogleReader>
  events: Map<string, ReturnType<Awaited<GoogleReader>>>
}
async function snapshot(input: Input, local: Local, after = false, batch?: CalendarPreparationReads) {
  const { token, calendarId, masterId, occurrenceId, seriesId, idType } = local
  let master: Member | undefined, occurrence: Member | undefined
  const exceptions: Member[] = [], cancelled: string[] = []
  let access: string, zone: string | null = null, defaults: Alarm[] | null = []
  if (local.provider === 'google') {
    const shared = !after && input.action === 'silence' ? batch : undefined
    const calendarKey = JSON.stringify([input.tenantId, input.userId, local.accountId, local.containerId, calendarId])
    const reader = shared?.readers.get(calendarKey) ?? googleCalendarService.seriesReader(token, calendarId)
    shared?.readers.set(calendarKey, reader)
    const read = await reader
    const omit = after && (['remove_copy','cancel','end'].includes(input.action) || input.edit === null)
    const eventKey = JSON.stringify([calendarKey, masterId, occurrenceId, local.version])
    const reading = shared?.events.get(eventKey) ?? read(masterId, seriesId && !omit ? occurrenceId : undefined)
    shared?.events.set(eventKey, reading)
    const result = await reading
    access = result.role
    if (input.action !== 'inspect' && !['writer','owner'].includes(access)) unsupported()
    zone = result.zone ?? null
    defaults = result.defaults
    master = member(result.master, local, defaults)
    occurrence = seriesId ? member(result.occurrence, local, defaults) : master
    if (input.action === 'edit' && occurrence) {
      const current = seriesId ? result.occurrence : result.master
      occurrence.description = current?.description ?? null
      occurrence.location = current?.location ?? null
    }
    for (const e of result.exceptions) {
      const current = member(e, local, defaults)
      if (current) exceptions.push(current)
      else cancelled.push(e.originalStartTime?.dateTime || e.originalStartTime?.date || changed())
    }
  } else {
    const result = await getMicrosoftCalendarService().decisionSnapshot(token, idType, calendarId, masterId, occurrenceId, !!seriesId, after)
    access = email(result.calendar.owner?.address)
    if (input.action !== 'inspect' && (result.calendar.canEdit !== true || !access || access !== email(local.account_email))) unsupported()
    master = member(result.master, local)
    occurrence = member(result.occurrence, local)
    for (const e of result.exceptions) exceptions.push(member(e, local) ?? changed())
    cancelled.push(...result.cancelled)
  }
  exceptions.sort((a,b) => a.id.localeCompare(b.id))
  cancelled.sort()
  if ((master && (master.id !== masterId || master.parent || Boolean(master.recurrence.length) !== Boolean(seriesId))) ||
      (occurrence && (occurrence.id !== occurrenceId || occurrence.uid !== local.uid ||
        (occurrence.parent ?? null) !== (seriesId ?? null))) ||
      exceptions.some(e => e.parent !== masterId || (local.provider === 'google' && e.uid !== local.uid))) changed()
  return { master, occurrence, exceptions, cancelled, access, zone, defaults }
}

type Snapshot = Awaited<ReturnType<typeof snapshot>>
function popups(m: Member) { return m.alarms.filter(a => a.method === 'popup') }
function otherAlarms(m: Member) { return m.alarms.filter(a => a.method !== 'popup') }
function protectedState(m: Member) {
  return hash([m.uid,m.original,m.start,m.end,m.organizer,m.own,m.self,m.guests,m.response,
    m.title,m.privateCopy,m.locked,otherAlarms(m)])
}
function visibleZone(zone: string | null) {
  if (!zone) return null
  try { return new Intl.DateTimeFormat('en', {timeZone: zone}).resolvedOptions().timeZone }
  catch { return 'UTC' } // Timed Graph reads use Prefer UTC, independently of Windows recurrence zone names.
}

function graphRule(value: string) {
  const { pattern:p, range:r } = JSON.parse(value)
  const frequency = ({ daily:'DAILY', weekly:'WEEKLY', absoluteMonthly:'MONTHLY', relativeMonthly:'MONTHLY',
    absoluteYearly:'YEARLY', relativeYearly:'YEARLY' } as Record<string,string>)[p.type]
  if (!frequency) unsupported()
  const day = (v:string) => v.slice(0,2).toUpperCase()
  const rule = ['FREQ='+frequency,'INTERVAL='+p.interval]
  if (p.daysOfWeek?.length) rule.push('BYDAY='+p.daysOfWeek.map(day).join(','))
  if (p.type === 'weekly' && p.firstDayOfWeek) rule.push('WKST='+day(p.firstDayOfWeek))
  if (p.dayOfMonth) rule.push('BYMONTHDAY='+p.dayOfMonth)
  if (p.month) rule.push('BYMONTH='+p.month)
  if (p.type.startsWith('relative')) {
    const n = ['first','second','third','fourth'].indexOf(p.index)+1
    rule.push('BYSETPOS='+(n || -1))
  }
  if (r.type === 'endDate') rule.push('UNTIL='+r.endDate.replaceAll('-',''))
  if (r.type === 'numbered') rule.push('COUNT='+r.numberOfOccurrences)
  return 'RRULE:'+rule.join(';')
}

function localStamp(value: string, zone: string | null) {
  if (dateOnly(value)) return value.replaceAll('-','')
  const parts = new Intl.DateTimeFormat('en-GB',{timeZone:zone || 'UTC',year:'numeric',month:'2-digit',
    day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(new Date(value))
  const get = (key:string) => parts.find(part => part.type === key)!.value
  return get('year')+get('month')+get('day')+'T'+get('hour')+get('minute')+get('second')
}
function recurrenceUntil(local: Local, master: Member, selected: Member) {
  if (local.provider === 'microsoft') {
    const { pattern, range } = JSON.parse(master.recurrence[0])
    if (!pattern || !range?.startDate || selected.slot <= range.startDate) unsupported()
    const previous = new Date(Date.parse(selected.slot) - 86400000).toISOString().slice(0,10)
    return { pattern, range: { type: 'endDate', startDate: range.startDate, endDate: previous,
      recurrenceTimeZone: range.recurrenceTimeZone } }
  }
  if (Date.parse(selected.original) <= Date.parse(master.start)) unsupported()
  const until = new Date(Date.parse(selected.original) - 1000).toISOString().replace(/[-:]/g,'').replace('.000Z','Z')
  const cutoff = dateOnly(selected.original) ? until.slice(0,8) : until
  return master.recurrence.flatMap(line => {
    if (line.startsWith('RRULE:')) {
      const parts = line.slice(6).split(';')
      const previous = parts.find(p => p.startsWith('UNTIL='))?.slice(6)
      if (previous && previous <= cutoff) return [line]
      const count = parts.find(p => p.startsWith('COUNT='))
      if (count) {
        // Count RRULE slots in wall time, before subtracting EXDATE or adding RDATE.
        const first = localStamp(master.start,master.zone)
        const boundary = localStamp(selected.original,master.zone)
        const rule = RRule.fromString('DTSTART:'+first+'\n'+line)
        const kept = rule.all(date => localStamp(date.toISOString(),'UTC').slice(0,boundary.length) < boundary)
        if (!kept.length) unsupported()
        return [line.replace(count,'COUNT='+kept.length)]
      }
      return ['RRULE:' + [...parts.filter(p => !p.startsWith('UNTIL=')), 'UNTIL=' + cutoff].join(';')]
    }
    const split = line.indexOf(':')
    if (split < 0 || !/^(RDATE|EXDATE)(;|:)/.test(line)) unsupported()
    const header = line.slice(0, split)
    const zone = header.match(/;TZID=([^;]+)/)?.[1]
    const earlier = line.slice(split+1).split(',').filter(value => {
      if (!/^\d{8}(T\d{6}Z?)?$/.test(value)) unsupported()
      if (value.endsWith('Z')) return value <= until
      if (value.length === 8) return value < selected.slot.replaceAll('-','')
      return value < localStamp(selected.original,zone || master.zone)
    })
    return earlier.length ? [header + ':' + earlier.join(',')] : []
  })
}

/** Resolve partial edits to the exact values shown on the card, including a change
 * between timed and all-day events. Null description/location means clear the field. */
function guestChanges(target: Member, edit: NonNullable<Input['edit']>) {
  const changes: NonNullable<Evidence['changes']> = []
  for (const field of ['title','description','location'] as const) {
    if (edit[field] !== undefined) changes.push({ field, before: target[field] ?? null, after: edit[field] })
  }
  const wasAllDay = dateOnly(target.start)
  const allDay = edit.all_day ?? wasAllDay
  if (wasAllDay !== allDay) changes.push({ field: 'all_day', before: String(wasAllDay), after: String(allDay) })
  const stamp = (value: string) => allDay ? instant(value).slice(0,10) : instant(value)
  const start = stamp(edit.start_time ?? target.start), end = stamp(edit.end_time ?? target.end)
  if (Date.parse(start) >= Date.parse(end)) unsupported()
  if (edit.start_time || wasAllDay !== allDay) changes.push({ field: 'start_time', before: target.start, after: start })
  if (edit.end_time || wasAllDay !== allDay) changes.push({ field: 'end_time', before: target.end, after: end })
  if (!changes.length) unsupported()
  return changes
}

function guestPatch(changes: NonNullable<Evidence['changes']>, zone: string | null) {
  const patch: import('googleapis').calendar_v3.Schema$Event = {}
  for (const { field, after } of changes) {
    if (field === 'title') patch.summary = after
    else if (field === 'description' || field === 'location') patch[field] = after
    else if (field === 'start_time' || field === 'end_time') {
      patch[field === 'start_time' ? 'start' : 'end'] = dateOnly(after!)
        ? { date: after } : { dateTime: after, timeZone: zone ?? undefined }
    }
  }
  return patch
}

function prepare(input: Input, local: Local, state: Snapshot): Evidence {
  const { action, scope, start, end, sendResponse } = input
  const { master, occurrence, exceptions, cancelled } = state
  const google = local.provider === 'google'
  if (!master || !occurrence || ![occurrence.version, occurrence.etag].includes(local.version ?? '') || (google && master.uid !== local.uid)) changed()
  if (!['inspect','remove_copy','cancel','decline','end','move','edit','silence'].includes(action)) unsupported()
  if ((action === 'end') !== (scope === 'from') || (scope !== 'occurrence' && !local.seriesId && action !== 'inspect')) unsupported()
  const target = scope === 'occurrence' ? occurrence : master
  const affected = scope === 'occurrence' ? [occurrence] : [master, occurrence, ...exceptions]
  const participants = [...new Set(affected.flatMap(e => e.guests))].sort()
  const role = target.own ? (participants.length ? 'organizer' : 'independent') : 'invitee'
  // Readback verifies the organizer on the series head, including after a
  // cancelled occurrence has disappeared. Never authorize a different organizer.
  if (action === 'edit' && (target.organizer !== master.organizer || target.own !== master.own)) changed()
  if (action === 'edit' && (!google || scope !== 'occurrence' || input.edit === undefined ||
      role === 'independent' || target.privateCopy)) unsupported()
  if (action !== 'inspect') {
    if (affected.some(e => e.own !== target.own || e.organizer !== target.organizer)) changed()
    if (google && (target.own ? target.organizer !== email(local.calendarId) :
        (action !== 'silence' && target.self !== email(local.calendarId)))) unsupported()
    if (!google && (target.own ? target.organizer !== state.access : target.self !== state.access)) unsupported()
    if (action !== 'silence' && affected.some(e => e.locked)) unsupported()
    if (action === 'remove_copy' && role !== 'independent') unsupported()
    if (google && target.own && state.access !== 'owner' && action !== 'silence') unsupported()
    if (action === 'cancel' && role !== 'organizer') unsupported()
    if (action === 'decline' && (role !== 'invitee' || !target.self || !target.response ||
        affected.some(e => e.self !== target.self) ||
        target.response === 'declined' || (google && sendResponse !== true))) unsupported()
    if (['cancel','decline'].includes(action) && affected.some(e => e.privateCopy)) unsupported()
    if (['move','end'].includes(action) && (role === 'invitee' ||
        (participants.length && affected.some(e => e.privateCopy)))) unsupported()
    if (action === 'move' && (scope !== 'occurrence' || !start || !end ||
        !(Date.parse(start) < Date.parse(end)) || [start,end].some(v => dateOnly(target.start)
          ? !dateOnly(v) || instant(v).slice(0,10) !== v : !/(Z|[+-]\d{2}:\d{2})$/i.test(v)))) unsupported()
  }
  if (action === 'end') {
    const first = google ? Date.parse(occurrence.original) === Date.parse(master.start) :
      occurrence.slot === JSON.parse(master.recurrence[0]).range.startDate
    if (first) throw new OperationError('CALENDAR_FIRST_SLOT','STALE_SOURCE',409,
      {choice: role === 'independent' ? 'calendar_remove_copy' : 'calendar_cancel'})
  }
  const targets = scope === 'series' ? [master,...exceptions] : [target]
  const minutes = targets.flatMap(m => popups(m).map(a => a.minutes))
  if (action === 'silence' && (!minutes.length || targets.some(m => !m.alarmsKnown))) unsupported()
  const notifications = action === 'edit' ? 'possible' : action === 'decline' ? (sendResponse ? (google ? 'possible' : 'organizer') : 'none') :
    action === 'inspect' || !participants.length ? 'none' :
    action === 'silence' ? (!google && target.own ? 'possible' : 'none') : 'guests'
  const details = {
    containerId: local.containerId, slot: occurrence.slot,
    accountBinding: hash([local.provider_account_id, local.account_email, local.idType]),
    retained: exceptions.filter(e => scope === 'from' ? e.slot < occurrence.slot :
      scope === 'occurrence' && e.id !== occurrence.id).map(e => hash([protectedState(e),e.alarms])).sort(),
    cancelled: cancelled.filter(v => scope !== 'from' || v.slice(0,10) < occurrence.slot),
    reminderControls: targets.map(protectedState).sort(),
    recurrence: action === 'end' ? recurrenceUntil(local, master, occurrence) : undefined,
    defaults: hash(state.defaults),
  }
  return {
    ...(action === 'edit' && input.edit ? { changes: guestChanges(target, input.edit) } : {}),
    provider: local.provider, accountId: local.accountId, calendarId: local.calendarId,
    masterId: local.masterId, eventId: local.occurrenceId, role, organizer: target.organizer,
    participants, notifications, reminders: minutes.length, reminderMinutes: minutes,
    inheritsDefaults: targets.some(m => m.inherited), response: target.response, masterStart: master.start,
    original: occurrence.original, actual: occurrence.start, ends: occurrence.end,
    zone: visibleZone(master.zone || state.zone),
    recurrence: google ? master.recurrence : master.recurrence.map(graphRule), title: target.title,
    exceptions: [...exceptions.map(e => ({ original:e.original,start:e.start,end:e.end })),
      ...cancelled.map(original => ({ original,start:null,end:null }))],
    account: local.account_label || local.account_email || '', calendar: effectiveCalendarSettings(local).display_name,
    revision: hash([input.tenantId,input.userId,input.eventId,action,scope,start,end,sendResponse,
      local.members,local.calendarId,local.accountId,state,details]), details,
  }
}

export async function prepareProviderDecision(input: Input, batch?: CalendarPreparationReads): Promise<Evidence> {
  try {
    const local = await resolve(input, false)
    return prepare(input, local, await snapshot(input,local,false,batch))
  } catch (error) {
    if (error instanceof OperationError) throw error
    throw new OperationError('CALENDAR_READ_INCOMPLETE', 'STALE_SOURCE', 409)
  }
}

async function send(input: Write, local: Local, target: Member) {
  const { action, start, end, sendResponse, evidence } = input
  const { token, calendarId } = local
  if (!['remove_copy','cancel','decline','end','move','edit','silence'].includes(action)) unsupported()
  if (evidence.notifications !== 'none') {
    if (!await presentPersonMaySendMail()) unsupported()
    const { evaluateOutboundGateForSender } = await import('./outbound/delivery/OutboundHardGateSettingService')
    const decision = await evaluateOutboundGateForSender(input.db, {
      tenantId: input.tenantId, userId: input.userId, initiatedBy:'human_click', approvalMatches:true, sessionClick:true,
      recipients:{ to: action === 'decline'
        ? [target.organizer,...(local.provider === 'google' ? evidence.participants : [])]
        : evidence.participants },
    })
    if (!decision.allowed) unsupported()
  }
  const allDay = dateOnly(target.start)
  if (local.provider === 'google') {
    const when = (v: string) => allDay ? {date:v} : {dateTime:v,timeZone:target.zone ?? undefined}
    const patch = action === 'edit' ? (input.edit === null ? null : guestPatch(evidence.changes!, target.zone)) :
      action === 'silence' ? { reminders: { useDefault:false,overrides:otherAlarms(target) } } :
      action === 'decline' ? { attendeesOmitted:true, attendees:[{ email:target.self,responseStatus:'declined' }] } :
      action === 'move' ? { start:when(start!),end:when(end!) } :
      action === 'end' ? { recurrence:evidence.details.recurrence as string[] } :
      action === 'cancel' || action === 'remove_copy' ? null : unsupported()
    await googleCalendarService.applyDecision(token,calendarId,target.id,target.etag,
      action === 'edit' || evidence.notifications === 'none' ? 'none' : 'all',patch)
  } else {
    const when = (v: string) => allDay ? { dateTime:v+'T00:00:00',timeZone:target.zone || 'UTC' } :
      { dateTime:instant(v).slice(0,-1),timeZone:'UTC' }
    const body = action === 'decline' ? {sendResponse} : action === 'cancel' ? {comment:''} :
      action === 'silence' ? {isReminderOn:false} : action === 'move' ? {start:when(start!),end:when(end!)} :
      action === 'end' ? {recurrence:evidence.details.recurrence} : {}
    await getMicrosoftCalendarService().applyDecision(token,local.idType,calendarId,target.id,target.etag,
      action === 'remove_copy' ? 'delete' : action === 'decline' || action === 'cancel' ? action : 'patch',body)
  }
}

/** Called only after the executor verifies the stored winning grant and dispatch marker. */
export async function executeProviderDecision(input: Write): Promise<void> {
  if (!input.idempotencyKey || !presentLogin(input.userId) || input.action === 'inspect') unsupported()
  let dispatched = false, acknowledged = false
  try {
    const local = await resolve(input,false)
    const state = await snapshot(input,local)
    if (hash(prepare(input,local,state)) !== hash(input.evidence)) changed()
    const target = input.scope === 'occurrence' ? state.occurrence! : state.master!
    if (input.action !== 'silence' || popups(target).length) {
      dispatched = true
      await send(input,local,target)
      acknowledged = true
    }
    if (input.action === 'silence' && input.scope === 'series') {
      for (const before of state.exceptions.filter(m => popups(m).length)) {
        const current = await snapshot(input,await resolve(input,false))
        const exception = current.exceptions.find(e => e.id === before.id)
        if (!exception || protectedState(exception) !== protectedState(before) ||
            hash(current.defaults) !== hash(state.defaults)) changed()
        if (!popups(exception).length) continue
        if (hash(exception) !== hash(before)) changed()
        dispatched = true
        await send(input,local,exception)
        acknowledged = true
      }
    }
  } catch (error: any) {
    // After any successful write a later refusal is a partial outcome. Read back the entire selection.
    if (acknowledged) return
    const status = Number(error?.statusCode ?? error?.response?.status ?? error?.code)
    if (error instanceof OperationError && (!dispatched || error.code === 'FORBIDDEN')) throw error
    if (status === 412) changed()
    if (status >= 400 && status < 500 && status !== 408)
      throw new OperationError('CALENDAR_REJECTED', 'PROVIDER_REJECTED', 409)
    if (!dispatched) changed()
    // A lost response is reconciled by the same independent read as a normal acknowledgement.
  }
}

function remoteVerified(input: Write, local: Local, state: Snapshot) {
  const { action, scope, evidence } = input
  const { master, occurrence, exceptions, cancelled } = state
  const { details } = evidence
  const target = scope === 'occurrence' ? occurrence : master
  const removed = action === 'cancel' || action === 'remove_copy' || input.edit === null
  if (removed && (scope === 'series' || !local.seriesId))
    return !master && !occurrence && !exceptions.length
  if (!master || master.organizer !== evidence.organizer) return false
  const retained = exceptions.filter(e => scope === 'from' ? e.slot < String(details.slot) :
    scope === 'occurrence' && e.id !== evidence.eventId)
  if (hash(retained.map(e => hash([protectedState(e),e.alarms])).sort()) !== hash(details.retained)) return false
  if (removed) {
    if (occurrence || !cancelled.some(v => v === evidence.original || v === details.slot)) return false
    return hash(cancelled.filter(v => v !== evidence.original && v !== details.slot)) === hash(details.cancelled)
  }
  if (action === 'end') {
    if (occurrence || exceptions.some(e => e.slot >= String(details.slot)) ||
        hash(cancelled.filter(v => v.slice(0,10) < String(details.slot))) !== hash(details.cancelled)) return false
    if (local.provider === 'google') return hash(master.recurrence) === hash(details.recurrence)
    const actual = JSON.parse(master.recurrence[0])
    const expected = details.recurrence as typeof actual
    return hash(actual.pattern) === hash(expected.pattern) && actual.range.type === 'endDate' &&
      actual.range.endDate === expected.range.endDate && actual.range.startDate === expected.range.startDate &&
      actual.range.recurrenceTimeZone === expected.range.recurrenceTimeZone
  }
  if (!target || hash(cancelled) !== hash(details.cancelled)) return false
  if (action === 'edit') return !!evidence.changes?.length && evidence.changes.every(({ field, after }) => {
    if (field === 'all_day') return String(dateOnly(target.start)) === after
    if (field === 'start_time' || field === 'end_time') {
      const actual = field === 'start_time' ? target.start : target.end
      return dateOnly(actual) === dateOnly(after!) && instant(actual) === instant(after!)
    }
    return (target[field] ?? '') === (after ?? '')
  }) && (!local.seriesId || target.original === evidence.original)
  if (action === 'move') return instant(target.start) === instant(input.start!) &&
    instant(target.end) === instant(input.end!) && (!local.seriesId || target.original === evidence.original)
  if (action === 'decline') return target.response === 'declined' && !target.own
  if (action !== 'silence') return false
  const targets = scope === 'series' ? [master,...exceptions] : [target]
  return !targets.some(e => !e.alarmsKnown || popups(e).length) && hash(state.defaults) === details.defaults &&
    hash(targets.map(protectedState).sort()) === hash(details.reminderControls)
}

async function project(input: Write, local: Local) {
  const { tenantId, userId } = input
  const { provider, accountId } = local
  if (provider === 'microsoft' && local.seriesId) {
    const { externalSyncService } = await import('./ExternalSyncService')
    const dates = local.members.flatMap(m => [m.start_time,m.original_start_time,m.start_date,m.end_time,m.end_date])
      .filter(v => v != null).map(v => new Date(v!).getTime()).filter(Number.isFinite)
    dates.push(Date.parse(input.evidence.original), Date.parse(input.evidence.actual))
    if (input.start && input.end) dates.push(Date.parse(input.start),Date.parse(input.end))
    const start = dates.reduce((a,b) => Math.min(a,b)), end = dates.reduce((a,b) => Math.max(a,b))
    await externalSyncService.reconcileMicrosoftCalendarSeries({ tenantId,userId,account:local.account,
      containerId:local.containerId,calendarId:local.calendarId,seriesId:local.seriesId,
      idType:local.idType,accessToken:local.token,windowStart:new Date(start).toISOString(),
      windowEnd:new Date(end+86400000).toISOString() })
    return true
  }
  const { integrationSyncService } = await import('./IntegrationSyncService')
  const request = await integrationSyncService.getProfileBackedRequest(tenantId,userId,provider,{
    account_scope:'connected_account',selected_account_id:accountId,products:['calendar'],dry_run:false,
  })
  const result = await integrationSyncService.runProviderSync({tenantId,userId,provider,request,
    trigger:'manual',connectedAccountId:accountId})
  return result.success && result.results.calendar?.success === true
}

/** A response alone never proves a completed decision. Replay only reads and projects. */
export async function verifyProviderDecision(input: Write): Promise<boolean> {
  try {
    const { evidence, action, scope } = input
    const local = await resolve(input,true)
    if (local.provider !== evidence.provider || local.accountId !== evidence.accountId ||
        local.calendarId !== evidence.calendarId || local.masterId !== evidence.masterId ||
        local.occurrenceId !== evidence.eventId || local.containerId !== evidence.details.containerId ||
        hash([local.provider_account_id,local.account_email,local.idType]) !== evidence.details.accountBinding) return false
    const state = await snapshot(input,local,true)
    const confirmed = remoteVerified(input,local,state)
    if (!confirmed && action !== 'silence' && action !== 'decline') return false
    // A series may now contain a confirmed master change and an unresolved override.
    // Reconcile these changes even when the complete request is still uncertain.
    if (!await project(input,local) || !confirmed) return false
    const current = await resolve(input,true)
    const active = current.members.filter(m => !m.deleted_at && m.status !== 'cancelled')
    const occurrence = active.find(m => m.id === input.eventId)
    if (action === 'remove_copy' || action === 'cancel' || input.edit === null) return scope === 'series' ? !active.length : !occurrence
    if (action === 'end') return !occurrence && !active.some(m => {
      const original = m.original_start_time || m.recurrence_id || m.start_time || m.start_date
      return !original || new Date(original).getTime() >= Date.parse(evidence.original)
    })
    return !!occurrence && !!occurrence.source_etag && !!state.occurrence &&
      [state.occurrence.version,state.occurrence.etag].includes(occurrence.source_etag)
  } catch { return false }
}
