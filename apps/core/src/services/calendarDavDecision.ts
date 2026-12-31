import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import ICAL from 'ical.js'
import { sql } from 'kysely'
import type { CalendarProviderWriteResult } from '../coreengine/executor/calendarProviderWrites'
import { OperationError } from '../utils/errors'
import { calendarActiveSql, effectiveCalendarSettings } from './CalendarOwnerSettings'
import { CalDavClient, CalDavError } from './CalDavClient'
import { ownCalendarAddress, prepareTimeZones } from './calendarRecurrence'
import { PAGE_SIZE, withOccurrences } from './calendarOccurrenceStore'
import { integrationAccountService } from './IntegrationAccountService'
import { evaluateOutboundGateForSender } from './outbound/delivery/OutboundHardGateSettingService'
import { presentLogin, presentPersonMaySendMail } from './GuestAccessService'
import type { CalendarDecisionInput as Input, CalendarDecisionEvidence as Evidence, CalendarDecisionWrite as Write } from './calendarDecisionTypes'

type Component = InstanceType<typeof ICAL.Component>
type Time = InstanceType<typeof ICAL.Time>
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const slot = (t: Time) => t.isDate ? t.toString() : t.toJSDate().toISOString()
const recurrenceFields = ['rrule', 'exrule', 'rdate', 'exdate']
const address = (value: unknown) => typeof value === 'string' && /^mailto:[^\s@]+@[^\s@]+$/i.test(value)
  ? value.slice(7).toLowerCase() : null
function stale(): never { throw new OperationError('CALENDAR_CHANGED', 'STALE_SOURCE', 409) }
function unavailable(): never { throw new OperationError('CALENDAR_ACTION_UNAVAILABLE', 'FORBIDDEN', 403) }

async function resolve(input: Input, after = false) {
  const { db, tenantId, userId, eventId } = input
  const binding = db.selectFrom('calendar_event as e')
    .innerJoin('external_container as c', j => j.onRef('e.calendar_container_id', '=', 'c.id')
      .onRef('c.source_account_id', '=', 'e.source_account_id').onRef('c.user_id', '=', 'e.user_id')
      .onRef('c.tenant_id', '=', 'e.tenant_id'))
    .innerJoin('integration_account as a', j => j.onRef('a.id','=','e.source_account_id')
      .onRef('a.tenant_id','=','e.tenant_id').onRef('a.user_id','=','e.user_id'))
    .where('a.provider','=','caldav').where('a.status','=','active').where('a.deleted_at','is',null)
    .where(sql<boolean>`a.enabled_products->>'calendar'='true'`)
    .select(['e.source_object_id', 'e.source_account_id', 'e.ical_uid', 'e.recurrence_id', 'e.source_etag',
      'e.is_all_day', 'e.start_time', 'e.start_date', 'c.id as containerId', 'c.source_container_id', 'c.name', 'c.owner_settings'])
    .where('e.id', '=', eventId).where('e.tenant_id', '=', tenantId).where('e.user_id', '=', userId)
    .where('e.source_provider', '=', 'caldav').where('c.source_provider', '=', 'caldav')
    .where('c.product', '=', 'calendar').where('c.container_type', '=', 'calendar')
    .where('c.deleted_at', 'is', null).where(calendarActiveSql('c'))
    .$if(!after, q => q.where('e.deleted_at', 'is', null).where('e.status', '!=', 'cancelled'))
  const row = await binding.executeTakeFirst()
  if (!row?.ical_uid || !row.source_object_id) stale()
  const account = (await integrationAccountService.getActiveAccounts(tenantId, userId))
    .find(a => a.id === row.source_account_id && a.tenant_id === tenantId && a.user_id === userId &&
      a.enabled_products.calendar && a.provider === 'caldav' && a.status === 'active')
  if (!account) stale()
  const client = new CalDavClient(await integrationAccountService.getCalendarCredentials(account))
  const calendar = (await client.discoverCalendars()).find(item => item.url === row.source_container_id)
  if (!calendar) stale()
  const href = client.member(calendar.url, row.source_object_id.split('#')[0]!)
  const masterId = href + '#' + encodeURIComponent(row.ical_uid)
  if (row.source_object_id !== masterId + (row.recurrence_id ? '#' + encodeURIComponent(row.recurrence_id) : '')) stale()
  return { row, client, calendar, account, href, masterId, binding }
}

function resourceState(data: string, timeZone?: string) {
  const root = new ICAL.Component(ICAL.parse(data))
  prepareTimeZones(root, timeZone)
  const overrides: Record<string, string> = {}
  const exclusions: string[] = []
  for (const component of [...root.getAllSubcomponents('vevent')]) {
    component.removeAllProperties('last-modified')
    component.removeAllProperties('dtstamp')
    const rid = component.getFirstPropertyValue('recurrence-id')
    if (rid instanceof ICAL.Time) {
      const original = slot(rid)
      if (Object.hasOwn(overrides, original)) stale()
      overrides[original] = hash(component.toJSON())
      root.removeSubcomponent(component)
    } else {
      for (const exclusion of component.getAllProperties('exdate')) exclusions.push(hash(exclusion.toJSON()))
      component.removeAllProperties('exdate')
    }
  }
  return { resource: hash(root.toJSON()), exclusions, overrides }
}

type State = ReturnType<typeof resourceState>
function orderedGroup(inputs: Write[]) {
  const [first] = inputs
  if (!first || inputs.length < 2) unavailable()
  const slots = new Set<string>()
  for (const item of inputs) {
    const e = item.evidence
    if (item.scope !== 'occurrence' || item.action === 'inspect' || !item.idempotencyKey ||
        item.tenantId !== first.tenantId || item.userId !== first.userId || e.provider !== 'caldav' ||
        e.accountId !== first.evidence.accountId || e.calendarId !== first.evidence.calendarId ||
        e.masterId !== first.evidence.masterId || e.revision !== first.evidence.revision ||
        !e.recurrence.length || slots.has(e.original) || !e.details.expected) stale()
    slots.add(e.original)
  }
  // An exclusion increments the organizer sequence on the master. Use that
  // master once regardless of how many original slots the owner excluded.
  const removes = (item: Write) => ['remove_copy', 'cancel'].includes(item.action)
  return [...inputs].sort((a,b) => Number(removes(b)) - Number(removes(a)) ||
    a.evidence.original.localeCompare(b.evidence.original))
}

function combinedExpected(inputs: Write[]) {
  const ordered = orderedGroup(inputs)
  const expected = structuredClone(ordered[0]!.evidence.details.expected as State)
  for (const item of ordered.slice(1)) {
    const part = item.evidence.details.expected as State
    const original = item.evidence.original
    if (item.action === 'remove_copy' || item.action === 'cancel') {
      delete expected.overrides[original]
      const exclusion = part.exclusions.at(-1)
      if (!exclusion) stale()
      expected.exclusions.push(exclusion)
    } else {
      if (!part.overrides[original]) stale()
      expected.overrides[original] = part.overrides[original]!
    }
  }
  return expected
}

function trimFuture(root: Component, head: Component, original: Time, counts: (number | null)[]) {
  if (original.compare(new ICAL.Event(head).startDate) <= 0) unavailable()
  const until = original.isDate ? original.clone() : original.convertToZone(ICAL.Timezone.utcTimezone)
  until.adjust(original.isDate ? -1 : 0, 0, 0, original.isDate ? 0 : -1)
  for (const [index, rule] of head.getAllProperties('rrule').entries()) {
    const value = rule.getFirstValue()
    if (!(value instanceof ICAL.Recur)) unavailable()
    // Never extend a COUNT-limited rule when the selected slot came from RDATE.
    if (value.count) {
      const count = counts[index]
      if (count == null) unavailable()
      if (!count) { head.removeProperty(rule); continue }
      value.count = count
    } else if (!value.until || value.until.compare(until) > 0) value.until = until
    rule.setValue(value)
  }
  for (const field of ['rdate', 'exdate']) for (const prop of head.getAllProperties(field)) {
    const kept = prop.getValues().filter(value => (value instanceof ICAL.Period ? value.start : value).compare(original) < 0)
    if (kept.length) prop.setValues(kept)
    else head.removeProperty(prop)
  }
  for (const item of [...root.getAllSubcomponents('vevent')]) {
    const rid = item.getFirstPropertyValue('recurrence-id')
    if (rid instanceof ICAL.Time && rid.compare(original) >= 0) root.removeSubcomponent(item)
  }
}

async function prepare(input: Input) {
  const { row, client, calendar, account, href, masterId, binding } = await resolve(input)
  const object = await client.getObject(href)
  if (object.url !== href || !object.etag || object.etag !== row.source_etag) stale()
  const root = new ICAL.Component(ICAL.parse(object.data))
  if (root.name !== 'vcalendar' || root.getAllSubcomponents().some(c => !['vevent','vtimezone'].includes(c.name))) unavailable()
  prepareTimeZones(root, calendar.timeZone)
  const items = root.getAllSubcomponents('vevent')
  const heads = items.filter(item => !item.hasProperty('recurrence-id'))
  if (heads.length !== 1 || items.some(item => item.getFirstPropertyValue('uid') !== row.ical_uid ||
      ['PRIVATE','CONFIDENTIAL'].includes(String(item.getFirstPropertyValue('class')).toUpperCase()))) unavailable()
  const head = heads[0]!
  const master = new ICAL.Event(head, { exceptions: [] })
  const original = row.recurrence_id || slot(master.startDate)
  const actualTime = row.is_all_day ? new Date(row.start_date!).getTime() : new Date(row.start_time!).getTime()
  const { projected, counts } = await withOccurrences(async store => {
    await store.call('project', object, calendar, new Date(actualTime - 86400000), new Date(actualTime + 86400000),
      ownCalendarAddress(account.account_email, calendar.addresses, object.data), 'window')
    const [projected] = await store.call('find', [row.source_object_id])
    const counts = input.action === 'end' ? await store.call('counts', object, calendar, original) : []
    return { projected, counts }
  })
  if (!projected || !isDeepStrictEqual(row, await binding.executeTakeFirst())) stale()
  const actual = projected.startDateTime || projected.startDate!
  const ends = projected.endDateTime || new Date(Date.parse(projected.endDate!) + 86400000).toISOString().slice(0, 10)
  const organizer = address(head.getFirstPropertyValue('organizer'))
  const login = account.account_email?.toLowerCase()
  const participants = new Set<string>()
  const overrides = items.filter(item => item !== head)
  const exceptions = overrides.map(item => {
    const event = new ICAL.Event(item)
    const cancelled = String(item.getFirstPropertyValue('status')).toUpperCase() === 'CANCELLED'
    return { original: slot(event.recurrenceId), start: cancelled ? null : slot(event.startDate),
      end: cancelled ? null : slot(event.endDate) }
  })
  const bySlot = new Map(overrides.map((item, index) => [exceptions[index]!.original, item]))
  if (bySlot.size !== overrides.length) unavailable()
  for (const item of items) {
    if (item.hasProperty('organizer') && (!organizer || address(item.getFirstPropertyValue('organizer')) !== organizer)) unavailable()
    for (const prop of item.getAllProperties('attendee')) {
      const email = address(prop.getFirstValue())
      if (!email || !organizer) unavailable()
      participants.add(email)
    }
  }
  // The login need not be the calendar address (an Apple ID can be any address).
  const self = login && calendar.addresses?.includes(login) ? login
    : calendar.addresses?.find(own => own === organizer || participants.has(own)) ?? login
  const role = !organizer && !participants.size ? 'independent' : self && calendar.addresses?.includes(self) &&
    self === organizer ? 'organizer' : self && calendar.addresses?.includes(self) && participants.has(self) ? 'invitee' : null
  if (!role) unavailable()
  const { action, scope } = input
  const recurring = master.isRecurring()
  const series = scope === 'series' || !recurring
  const selected = bySlot.get(original) ?? head
  const alarms = (item: Component) => item.getAllSubcomponents('valarm').filter(alarm =>
    String(alarm.getFirstPropertyValue('action')).toUpperCase() === 'DISPLAY')
  const reminders = (series ? items : [selected]).flatMap(alarms)
  const recurrence = recurrenceFields.flatMap(name => head.getAllProperties(name).map(p => p.toICALString()))
  const notifications = role === 'independent' || action === 'inspect' ? 'none' : role === 'invitee' ? 'organizer' : 'guests'
  if (action !== 'inspect' && !['remove_copy','cancel','decline','end','silence','move'].includes(action)) unavailable()
  const evidence: Evidence = {
    provider: 'caldav', accountId: account.id, account: account.account_label,
    calendar: effectiveCalendarSettings(row).display_name, calendarId: calendar.url, title: projected.title || '',
    masterId, eventId: row.source_object_id, revision: hash([account.config_revision, calendar.owner, calendar.canEdit,
      calendar.canDelete, calendar.outbox, calendar.addresses, calendar.timeZone, object.etag, object.scheduleTag, object.data]),
    role, organizer, participants: [...participants], notifications, reminders: reminders.length,
    reminderMinutes: reminders.flatMap(alarm => {
      const trigger = alarm.getFirstPropertyValue('trigger')
      return trigger instanceof ICAL.Duration ? [-trigger.toSeconds() / 60] : []
    }),
    response: projected.attendees.find(a => a.isSelf)?.responseStatus ?? undefined,
    original, actual, ends, zone: master.startDate.isDate ? null : master.startDate.zone.tzid,
    masterStart: slot(master.startDate), recurrence, exceptions, details: { uid: row.ical_uid },
  }
  if (action === 'inspect') return { evidence, client, calendar, object, data: null }
  if (!calendar.owner || !/^"[^"\r\n]+"$/.test(object.etag)) unavailable()
  if (role !== 'independent') {
    if (!object.scheduleTag || !await client.supportsScheduling(calendar, role) ||
        (role === 'invitee' && (action !== 'decline' || !input.sendResponse)) ||
        (role === 'organizer' && !['cancel', 'move', 'end'].includes(action))) unavailable()
    for (const item of items) for (const prop of [...item.getAllProperties('organizer'), ...item.getAllProperties('attendee')]) {
      if (prop.getParameter('sent-by') || prop.getParameter('delegated-to') || prop.getParameter('delegated-from') ||
          String(prop.getParameter('schedule-agent') || 'SERVER').toUpperCase() !== 'SERVER') unavailable()
    }
  } else if (action === 'cancel' || action === 'decline' || object.scheduleTag) unavailable()
  const remove = action === 'remove_copy' || action === 'cancel'
  const deleting = remove && series
  if (deleting ? !calendar.canDelete : !calendar.canEdit) unavailable()
  if (!series && selected.getFirstProperty('recurrence-id')?.getParameter('range') && scope !== 'from') unavailable()
  const rid = master.startDate.isDate ? ICAL.Time.fromDateString(original)
    : ICAL.Time.fromJSDate(new Date(original), true).convertToZone(master.startDate.zone)
  const stamp = (item: Component) => {
    if (role === 'organizer') item.updatePropertyWithValue('sequence', Number(item.getFirstPropertyValue('sequence') || 0) + 1)
    item.updatePropertyWithValue('dtstamp', ICAL.Time.fromJSDate(new Date(), true))
  }
  if (action === 'end') {
    if (!recurring || scope !== 'from') unavailable()
    if (rid.compare(master.startDate) === 0) throw new OperationError('CALENDAR_FIRST_SLOT', 'STALE_SOURCE', 409,
      { choice: role === 'independent' ? 'calendar_remove_copy' : 'calendar_cancel' })
    trimFuture(root, head, rid, counts)
    stamp(head)
  } else if (scope === 'from') unavailable()
  else if (remove && !deleting) {
    if (selected !== head) root.removeSubcomponent(selected)
    const exclusion = head.addPropertyWithValue('exdate', rid)
    const zone = head.getFirstProperty('dtstart')?.getParameter('tzid')
    if (zone) exclusion.setParameter('tzid', zone)
    stamp(head)
  } else if (!deleting) {
    let target = selected
    if (!series && target === head) {
      if (overrides.some(item => item.getFirstProperty('recurrence-id')?.getParameter('range'))) unavailable()
      target = new ICAL.Component(structuredClone(head.toJSON()))
      root.addSubcomponent(target)
      for (const key of recurrenceFields) target.removeAllProperties(key)
      const event = new ICAL.Event(target)
      event.recurrenceId = rid
      event.startDate = rid.clone()
      const end = rid.clone()
      end.addDuration(master.duration)
      event.endDate = end
    }
    const affected = series ? items : [target]
    if (action === 'move') {
      if (!input.start || !input.end || (series && recurring) || !(Date.parse(input.end) > Date.parse(input.start)) ||
          [input.start,input.end].some(value => rid.isDate ? !/^\d{4}-\d{2}-\d{2}$/.test(value) :
            !/(Z|[+-]\d{2}:\d{2})$/i.test(value))) unavailable()
      const event = new ICAL.Event(target)
      const parse = (value: string) => rid.isDate ? ICAL.Time.fromDateString(value)
        : ICAL.Time.fromJSDate(new Date(value), true).convertToZone(master.startDate.zone)
      event.startDate = parse(input.start)
      event.endDate = parse(input.end)
      stamp(target)
    } else if (action === 'silence') {
      if (!reminders.length) unavailable()
      for (const item of affected) {
        const removeAlarms = alarms(item)
        for (const alarm of removeAlarms) item.removeSubcomponent(alarm)
        if (removeAlarms.length) stamp(item)
      }
    } else if (action === 'decline') {
      for (const item of affected) {
        const mine = item.getAllProperties('attendee').filter(p => address(p.getFirstValue()) === self)
        if (mine.length !== 1) unavailable()
        mine[0]!.setParameter('partstat', 'DECLINED')
        stamp(item)
      }
    } else unavailable()
  }
  const data = deleting ? null : root.toString() + '\r\n'
  evidence.details.expected = data === null ? null : resourceState(data, calendar.timeZone)
  return { evidence, client, calendar, object, data }
}

export async function prepareDavDecision(input: Input): Promise<Evidence> {
  try { return (await prepare(input)).evidence }
  catch (error) {
    if (error instanceof OperationError) throw error
    stale()
  }
}

async function checkedWrite(input: Write) {
  if (!input.idempotencyKey || !presentLogin(input.userId) || input.action === 'inspect') unavailable()
  const { evidence, client, calendar, object, data } = await prepare(input)
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(evidence)), JSON.parse(JSON.stringify(input.evidence)))) stale()
  if (evidence.notifications !== 'none') {
    if (!await presentPersonMaySendMail()) unavailable()
    const to = evidence.notifications === 'organizer' ? [evidence.organizer] : evidence.participants
    const gate = await evaluateOutboundGateForSender(input.db, { tenantId: input.tenantId, userId: input.userId,
      recipients: { to }, initiatedBy: 'human_click', approvalMatches: true, sessionClick: true })
    if (!gate.allowed) unavailable()
  }
  return { client, calendar, object, data }
}

async function commitResource({ client, calendar, object, data }: Awaited<ReturnType<typeof checkedWrite>>) {
  try { await client.writeObject(calendar, object, data) }
  catch (error) {
    if (error instanceof CalDavError && error.status === 412) stale()
    if (error instanceof CalDavError && error.status && error.status >= 400 && error.status < 500)
      throw new OperationError('CALDAV_WRITE_FAILED', 'PROVIDER_REJECTED', 409)
    throw error
  }
}

export async function executeDavDecision(input: Write): Promise<void> {
  await commitResource(await checkedWrite(input))
}

/** All selected slots share the same original resource, revision and conditional PUT. */
export async function executeDavDecisions(inputs: Write[]): Promise<void> {
  const ordered = orderedGroup(inputs)
  if (new Set(ordered.map(item => item.idempotencyKey)).size !== ordered.length) stale()
  const first = await checkedWrite(ordered[0]!)
  if (!first.data) stale()
  const root = new ICAL.Component(ICAL.parse(first.data))
  prepareTimeZones(root, first.calendar.timeZone)
  const head = root.getAllSubcomponents('vevent').find(item => !item.hasProperty('recurrence-id'))
  if (!head) stale()
  const override = (parent: Component, key: string) => parent.getAllSubcomponents('vevent').find(component => {
    const rid = component.getFirstPropertyValue('recurrence-id')
    return rid instanceof ICAL.Time && slot(rid) === key
  })
  for (const input of ordered.slice(1)) {
    const part = await checkedWrite(input)
    if (!part.data || part.object.etag !== first.object.etag || part.object.url !== first.object.url) stale()
    const edited = new ICAL.Component(ICAL.parse(part.data))
    prepareTimeZones(edited, first.calendar.timeZone)
    const original = input.evidence.original
    const prior = override(root, original)
    if (prior) root.removeSubcomponent(prior)
    if (input.action === 'remove_copy' || input.action === 'cancel') {
      const exclusion = edited.getAllSubcomponents('vevent').find(item => !item.hasProperty('recurrence-id'))
        ?.getAllProperties('exdate').at(-1)
      if (!exclusion) stale()
      head.addProperty(new ICAL.Property(structuredClone(exclusion.toJSON())))
    } else {
      const replacement = override(edited, original)
      if (!replacement) stale()
      root.addSubcomponent(new ICAL.Component(structuredClone(replacement.toJSON())))
    }
  }
  const data = root.toString() + '\r\n'
  if (!isDeepStrictEqual(resourceState(data, first.calendar.timeZone), combinedExpected(ordered))) stale()
  await commitResource({ ...first, data })
}

export async function verifyDavDecisions(inputs: Write[]): Promise<boolean> {
  const expected = combinedExpected(inputs)
  const first = inputs[0]!
  return verifyDavDecision({ ...first, evidence: { ...first.evidence, details: { ...first.evidence.details, expected } } })
}

export async function verifyDavDecision(input: Write): Promise<boolean> {
  const { client, calendar, href, masterId, account, row } = await resolve(input, true)
  const e = input.evidence
  if (calendar.url !== e.calendarId || masterId !== e.masterId || account.id !== e.accountId) return false
  let remote: Awaited<ReturnType<CalDavClient['getObject']>> | null = null
  if (e.details.expected === null) {
    try { await client.getObject(href); return false }
    catch (error) { if (!(error instanceof CalDavError) || error.status !== 404) throw error }
    const objects = await client.queryCalendar(calendar.url)
    if (!objects.every(object => object.url !== href && !new ICAL.Component(ICAL.parse(object.data))
      .getAllSubcomponents('vevent').some(item => item.getFirstPropertyValue('uid') === e.details.uid))) return false
  } else {
    remote = await client.getObject(href)
    if (remote.url !== href || !remote.etag || !isDeepStrictEqual(resourceState(remote.data, calendar.timeZone), e.details.expected)) return false
  }
  const { externalSyncService } = await import('./ExternalSyncService')
  const sync = await externalSyncService.syncCalDav(input.tenantId, input.userId, account)
  if (!sync.success) return false
  const local = input.db.selectFrom('calendar_event').select(['id','source_object_id','source_etag','start_time',
    'end_time','start_date','end_date','is_all_day'])
    .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
    .where('source_provider', '=', 'caldav').where('source_account_id', '=', account.id)
    .where('calendar_container_id', '=', row.containerId).where('ical_uid', '=', String(e.details.uid))
    .where('deleted_at', 'is', null).orderBy('id').limit(PAGE_SIZE)
  if (!remote) return !(await local.executeTakeFirst())
  const window = (sync.calendar as any)?.windows?.find((w: { calendar_id: string }) => w.calendar_id === calendar.url)
  if (!window?.complete || !window.enabled) return false
  const { calendarDay } = await import('./externalSyncChanges')
  const resource = remote
  return withOccurrences(async store => {
    await store.call('project', resource, calendar, new Date(window.window_start), new Date(window.window_end),
      account.account_email, 'window')
    let after: string | undefined, checked = 0
    for (;;) {
      const rows: Awaited<ReturnType<typeof local.execute>> = await (after ? local.where('id','>',after) : local).execute()
      if (!rows.length) return checked === await store.call('count')
      after = rows[rows.length - 1]!.id
      const events = await store.call('find', rows.map(item => item.source_object_id))
      for (const [index, item] of rows.entries()) {
        const event = events[index]
        if (!event || event.sourceEtag !== item.source_etag || (item.is_all_day
          ? calendarDay(item.start_date) !== event.startDate || calendarDay(item.end_date) !== event.endDate
          : item.start_time?.toISOString() !== event.startDateTime || item.end_time?.toISOString() !== event.endDateTime)) return false
        checked++
      }
    }
  })
}

/** Reached only through CoreEngine's guest-free create intent and an explicit owner-selected calendar. */
export async function createDavEvent(input: Pick<Input, 'db' | 'tenantId' | 'userId'> & {
  containerId: string; idempotencyKey: string
}, payload: {
  title: string; description?: string | null; location?: string | null; start_time: string; end_time: string
  attendees?: unknown[]; all_day?: boolean; recurrence_rule?: string; time_zone?: string
}): Promise<CalendarProviderWriteResult> {
  const { db, tenantId, userId, containerId, idempotencyKey } = input
  if (payload.attendees?.length || !idempotencyKey || !(Date.parse(payload.start_time) < Date.parse(payload.end_time))) unavailable()
  const binding = db.selectFrom('external_container as c')
    .innerJoin('integration_account as a', join => join.onRef('a.id','=','c.source_account_id')
      .onRef('a.tenant_id','=','c.tenant_id').onRef('a.user_id','=','c.user_id'))
    .select(['c.source_account_id','c.source_container_id'])
    .where('c.id','=',containerId).where('c.tenant_id','=',tenantId).where('c.user_id','=',userId)
    .where('c.product','=','calendar').where('c.container_type','=','calendar').where('c.source_provider','=','caldav')
    .where('c.deleted_at','is',null).where(calendarActiveSql('c'))
    .where('a.provider','=','caldav').where('a.status','=','active')
    .where(sql<boolean>`a.scope_type='user' and a.deleted_at is null and a.enabled_products->>'calendar'='true'
      and not exists(select from public.object_ref r where r.tenant_id=c.tenant_id and r.object_id in (c.id,a.id)
        and (r.deleted_at is not null or r.no_ai_usage or (r.visibility_scope<>'tenant' and r.owner_user_id is distinct from c.user_id)))`)
  const container = await binding.executeTakeFirst()
  if (!container) unavailable()
  const account = (await integrationAccountService.getActiveAccounts(tenantId, userId, 'caldav'))
    .find(a => a.id === container.source_account_id && a.enabled_products.calendar)
  if (!account) unavailable()
  const client = new CalDavClient(await integrationAccountService.getCalendarCredentials(account))
  const calendar = (await client.discoverCalendars()).find(c => c.url === container.source_container_id)
  if (!calendar?.owner || !calendar.canCreate) unavailable()
  const uid = 'sara-' + hash([tenantId, userId, account.id, containerId, idempotencyKey])
  const url = client.member(calendar.url, calendar.url.replace(/\/$/, '') + '/' + uid + '.ics')
  const root = new ICAL.Component('vcalendar')
  root.addPropertyWithValue('version', '2.0')
  root.addPropertyWithValue('prodid', '-//SARA//Calendar//EN')
  const item = new ICAL.Component('vevent')
  root.addSubcomponent(item)
  item.addPropertyWithValue('uid', uid)
  item.addPropertyWithValue('dtstamp', ICAL.Time.fromJSDate(new Date(), true))
  item.addPropertyWithValue('summary', payload.title)
  if (payload.description) item.addPropertyWithValue('description', payload.description)
  if (payload.location) item.addPropertyWithValue('location', payload.location)
  for (const [field, instant] of [['dtstart',payload.start_time],['dtend',payload.end_time]] as const) {
    if (payload.all_day) item.addPropertyWithValue(field, ICAL.Time.fromDateString(instant.slice(0,10)))
    else if (payload.time_zone) {
      const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone: payload.time_zone, hourCycle: 'h23',
        year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit' })
      const parts = Object.fromEntries(formatter.formatToParts(new Date(instant)).map(p => [p.type, p.value]))
      const local = ICAL.Time.fromDateTimeString(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`)
      item.addPropertyWithValue(field, local).setParameter('tzid', payload.time_zone)
    } else item.addPropertyWithValue(field, ICAL.Time.fromJSDate(new Date(instant), true))
  }
  if (payload.recurrence_rule) {
    if (!/^RRULE:[^\r\n]+$/.test(payload.recurrence_rule)) unavailable()
    const rule = ICAL.Property.fromString(payload.recurrence_rule)
    if (!(rule.getFirstValue() instanceof ICAL.Recur)) unavailable()
    item.addProperty(rule)
  }
  const data = root.toString() + '\r\n'
  const object = { url, data, etag: null }
  // Serialize and resolve dates before egress. A malformed recurrence must not create an unreadable object.
  await withOccurrences(async store => {
    await store.call('project', object, calendar, new Date(payload.start_time), new Date(payload.end_time),
      account.account_email, 'window')
    if (!await store.call('count')) unavailable()
  })
  if (!isDeepStrictEqual(container, await binding.executeTakeFirst())) stale()
  try { await client.writeObject(calendar, object, data, true) }
  catch (error) {
    if (!(error instanceof CalDavError) || error.status !== 412) throw error
    // A replay can only acknowledge this exact resource. Never overwrite the occupant.
  }
  const created = await client.getObject(url)
  if (created.url !== url || !created.etag || !isDeepStrictEqual(resourceState(created.data), resourceState(data))) stale()
  const { externalSyncService } = await import('./ExternalSyncService')
  const sync = await externalSyncService.syncCalDav(tenantId, userId, account).catch(() => null)
  const local = sync?.success && await db.selectFrom('calendar_event').select('id')
    .where('tenant_id','=',tenantId).where('user_id','=',userId).where('calendar_container_id','=',containerId)
    .where('source_provider','=','caldav').where('source_account_id','=',account.id).where('ical_uid','=',uid)
    .where('source_etag','=',created.etag).where('deleted_at','is',null).executeTakeFirst()
  return { type: 'calendar.event.create.result', provider: 'caldav', provider_event_id: url+'#'+uid,
    selection_source: 'explicit_calendar', status: 'confirmed',
    projection_sync: { success: !!local, synced_count: local ? 1 : 0, errors: local ? [] : ['CALDAV_PROJECTION_UNVERIFIED'] } }
}
