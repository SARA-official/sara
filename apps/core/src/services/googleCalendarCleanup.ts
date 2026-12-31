import { createHash, randomUUID } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { calendar_v3 } from 'googleapis'
import type { Database } from '../config/database'
import { OperationError } from '../utils/errors'
import { calendarActiveSql, calendarItemVisibleSql, effectiveCalendarSettings } from './CalendarOwnerSettings'
import { googleCalendarService } from './GoogleCalendarService'
import { integrationAccountService } from './IntegrationAccountService'

type Scope = { db: Kysely<Database>; tenantId: string; userId: string }
type SeriesKey = { accountId: string; containerId: string; seriesId: string }
type Event = calendar_v3.Schema$Event

function changed(): never {
  throw new OperationError('CALENDAR_CHANGED', 'STALE_SOURCE', 409)
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function localMembers({ db, tenantId, userId }: Scope, key: SeriesKey) {
  return db.selectFrom('calendar_event')
    .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
    .where('source_provider', '=', 'google').where('source_account_id', '=', key.accountId)
    .where('calendar_container_id', '=', key.containerId)
    .where(eb => eb.or([
      eb('series_master_source_object_id', '=', key.seriesId),
      eb('source_object_id', '=', key.seriesId),
    ]))
    .where('deleted_at', 'is', null)
    .select(['id', 'source_object_id', 'source_etag', 'start_time', 'end_time', 'start_date',
      'end_date', 'original_start_time', 'recurrence_id', 'status', 'is_cancelled_instance'])
    .orderBy('source_object_id').execute()
}

async function resolveSeries(scope: Scope, eventId: string, receipt = false) {
  const { db, tenantId, userId } = scope
  const row = await db.selectFrom('calendar_event as e')
    .innerJoin('external_container as c', join => join.onRef('c.id', '=', 'e.calendar_container_id')
      .onRef('c.tenant_id', '=', 'e.tenant_id').onRef('c.user_id', '=', 'e.user_id')
      .onRef('c.source_account_id', '=', 'e.source_account_id'))
    .innerJoin('integration_account as a', join => join.onRef('a.id', '=', 'e.source_account_id')
      .onRef('a.tenant_id', '=', 'e.tenant_id').onRef('a.user_id', '=', 'e.user_id'))
    .where('e.tenant_id', '=', tenantId).where('e.user_id', '=', userId).where('e.id', '=', eventId)
    .$if(!receipt, q => q.where('e.deleted_at', 'is', null).where('e.status', '!=', 'cancelled'))
    .where(calendarActiveSql('c'))
    .$if(!receipt, q => q.where(calendarItemVisibleSql('e','c')))
    .where('e.visibility','not in',['private','confidential'])
    .where('c.container_type', '=', 'calendar').where('c.sync_state', '!=', 'tombstoned')
    .where(eb => eb.not(eb.exists(eb.selectFrom('calendar_event as member')
      .innerJoin('object_ref as r', join => join.onRef('r.tenant_id', '=', 'member.tenant_id')
        .onRef('r.object_id', '=', 'member.id').on('r.object_type', '=', 'calendar_event'))
      .select('member.id').whereRef('member.tenant_id', '=', 'e.tenant_id').whereRef('member.user_id', '=', 'e.user_id')
      .whereRef('member.source_account_id', '=', 'e.source_account_id')
      .whereRef('member.calendar_container_id', '=', 'e.calendar_container_id').where('member.source_provider', '=', 'google')
      .where(eb => eb.or([
        eb('member.series_master_source_object_id', '=', eb.ref('e.series_master_source_object_id')),
        eb('member.source_object_id', '=', eb.ref('e.series_master_source_object_id')),
      ]))
      .where('r.no_ai_usage', '=', true))))
    .where('c.deleted_at', 'is', null).where('c.product', '=', 'calendar')
    .where('e.source_provider', '=', 'google').where('c.source_provider', '=', 'google')
    .where('a.provider', '=', 'google').where('a.status', '=', 'active')
    .select(['a.id as accountId', 'a.enabled_products', 'a.account_label', 'a.provider_account_id',
      'c.id as containerId', 'c.name', 'c.owner_settings', 'c.source_container_id as calendarId', 'e.ical_uid',
      'e.source_object_id as occurrenceId', 'e.series_master_source_object_id as seriesId', 'e.source_etag'])
    .executeTakeFirst()
  if (!row?.enabled_products.calendar || !row.calendarId || !row.seriesId ||
      !row.occurrenceId || row.occurrenceId === row.seriesId || !row.ical_uid || !row.source_etag) changed()
  const key = { accountId: row.accountId, containerId: row.containerId, seriesId: row.seriesId }
  const members = receipt ? [] : await localMembers(scope, key)
  const calendar = effectiveCalendarSettings(row).display_name
  if (!receipt && !members.some(m => m.id === eventId && m.source_etag === row.source_etag)) changed()
  return { ...key, eventId, calendarId: row.calendarId, occurrenceId: row.occurrenceId,
    uid: row.ical_uid, etag: row.source_etag, calendar, account: row.account_label,
    localRevision: digest([tenantId, userId, row.provider_account_id, key, row.calendarId,
      row.account_label, calendar, row.ical_uid, members]) }
}

function when(value?: calendar_v3.Schema$EventDateTime) {
  return value?.dateTime || value?.date
}

function memberRevision(event: Event) {
  return [event.id, event.etag, event.status, event.iCalUID, event.recurringEventId,
    event.originalStartTime && when(event.originalStartTime), when(event.start), when(event.end),
    event.recurrence, event.start?.timeZone, event.organizer?.email, event.organizer?.self,
    event.privateCopy, event.locked, event.reminders, event.attendeesOmitted, event.attendees?.map(a => [a.email, a.self, a.responseStatus])]
}

/** One authorized inventory per account/calendar in this phase only. Never reuse it across a write. */
function readers() {
  const phase = new Map<string, Awaited<ReturnType<typeof googleCalendarService.seriesReader>>>()
  return async (token: string, key: { accountId: string; calendarId: string }) => {
    const id = JSON.stringify([key.accountId, key.calendarId])
    let read = phase.get(id)
    if (!read) {
      read = await googleCalendarService.seriesReader(token, key.calendarId)
      phase.set(id, read)
    }
    return read
  }
}

async function inspect(scope: Scope, eventId: string, removing: boolean, reader: ReturnType<typeof readers>) {
  const local = await resolveSeries(scope, eventId)
  const account = (await integrationAccountService.getActiveAccounts(scope.tenantId, scope.userId))
    .find(a => a.id === local.accountId && a.tenant_id === scope.tenantId && a.user_id === scope.userId &&
      a.provider === 'google' && a.status === 'active' && a.enabled_products.calendar)
  if (!account) changed()
  const token = await integrationAccountService.getValidAccessToken(account)
  const { master, role, occurrence, exceptions, defaults } = await (await reader(token, local))(local.seriesId, local.occurrenceId)
  if (!master || master.id !== local.seriesId || master.recurringEventId || !master.etag ||
      master.iCalUID !== local.uid || !master.recurrence?.length || !when(master.start) ||
      !occurrence || occurrence.id !== local.occurrenceId || occurrence.recurringEventId !== local.seriesId ||
      occurrence.iCalUID !== local.uid || occurrence.etag !== local.etag || !when(occurrence.originalStartTime) ||
      !['confirmed', 'tentative'].includes(master.status ?? '') ||
      !['confirmed', 'tentative'].includes(occurrence.status ?? '')) changed()
  exceptions.sort((a,b) => a.id!.localeCompare(b.id!))
  for (const e of exceptions) {
    if (!when(e.originalStartTime) || (e.status !== 'cancelled' &&
        (!e.etag || !when(e.start) || e.iCalUID !== local.uid || !['confirmed','tentative'].includes(e.status ?? '')))) changed()
  }
  if (removing) {
    const grant = await scope.db.selectFrom('integration_secret').select('scopes')
      .where('integration_account_id', '=', account.id).where('secret_kind', '=', 'oauth2')
      .orderBy('updated_at', 'desc').executeTakeFirst()
    if (!['owner', 'writer'].includes(role) || !grant?.scopes?.some(s =>
        ['https://www.googleapis.com/auth/calendar', 'https://www.googleapis.com/auth/calendar.events'].includes(s)))
      throw new OperationError('CALENDAR_WRITE_ACCESS', 'FORBIDDEN', 403)
    // An invitee deleting their copy can change the RSVP. sendUpdates=none alone is
    // insufficient proof of no guest effects, including on an individual exception.
    for (const e of [master, occurrence, ...exceptions]) {
      if (e.status === 'cancelled') continue
      if (e.locked || e.organizer?.self !== true || e.attendeesOmitted ||
          e.attendees?.some(a => !a.self || !a.organizer || a.additionalGuests))
        throw new OperationError('CALENDAR_PARTICIPANTS',
          'CONFIRMATION_REQUIRED', 403)
    }
  }
  const revision = digest([local.localRevision, role, defaults, memberRevision(master), memberRevision(occurrence),
    exceptions.map(memberRevision)])
  const summary = {
    title: master.summary || '', account: local.account, calendar: local.calendar, date: when(master.start)!,
    timeZone: master.start?.timeZone ?? null, recurrence: master.recurrence,
    exceptions: exceptions.map(e => ({ original: when(e.originalStartTime)!,
      start: e.status === 'cancelled' ? null : when(e.start)!, end: when(e.end) ?? null })),
  }
  return { token, value: { ...local, revision, masterEtag: master.etag, summary } }
}

type Series = Awaited<ReturnType<typeof inspect>>['value']
export interface PreparedGoogleSeriesCleanup {
  name: string
  before: string
  after: string
  consequences: string[]
  cost: string
  calendar: { target: Series['summary']; retained: Series['summary'][] }
  target: Series
  retained: Series[]
}

export async function prepareGoogleSeriesCleanup(input: Scope & {
  eventId: string; retainedEventIds: string[]; reason: string
}): Promise<PreparedGoogleSeriesCleanup> {
  const reader = readers()
  const { value: target } = await inspect(input, input.eventId, true, reader)
  const retained: Series[] = []
  for (const eventId of input.retainedEventIds) {
    const { value } = await inspect(input, eventId, false, reader)
    if (value.accountId === target.accountId && value.containerId === target.containerId &&
        value.seriesId === target.seriesId) changed()
    if (!retained.some(s => s.revision === value.revision)) retained.push(value)
  }
  return {
    name: 'calendar_remove', before: target.summary.title, after: 'whole_series',
    consequences: ['whole_series', 'organizer_no_guests'], cost: 'calendar_provider',
    calendar: { target: target.summary, retained: retained.map(s => s.summary) }, target, retained,
  }
}

type Approval = Scope & { prepared: PreparedGoogleSeriesCleanup }

export async function canReadGoogleSeriesReceipt(input: Approval) {
  try {
    for (const series of [input.prepared.target, ...input.prepared.retained]) {
      const current = await resolveSeries(input, series.eventId, true)
      if (current.accountId !== series.accountId || current.containerId !== series.containerId ||
          current.calendarId !== series.calendarId || current.seriesId !== series.seriesId ||
          current.occurrenceId !== series.occurrenceId) return false
    }
    return true
  } catch { return false }
}

export async function reconcileGoogleSeriesCleanup(input: Approval) {
  if (!await canReadGoogleSeriesReceipt(input)) return false
  const account = (await integrationAccountService.getActiveAccounts(input.tenantId, input.userId))
    .find(a => a.id === input.prepared.target.accountId && a.provider === 'google' &&
      a.tenant_id === input.tenantId && a.user_id === input.userId && a.enabled_products.calendar)
  if (!account) return false
  return verifyGoogleSeriesCleanup(input, await integrationAccountService.getValidAccessToken(account))
}

export async function isGoogleSeriesCleanupCurrent(input: Approval) {
  try {
    for (const series of [input.prepared.target, ...input.prepared.retained]) {
      if ((await resolveSeries(input, series.eventId)).localRevision !== series.localRevision) return false
    }
    return true
  } catch { return false }
}

export async function revalidateGoogleSeriesCleanup(input: Approval) {
  const reader = readers()
  const { target, retained } = input.prepared
  for (const series of retained) {
    if ((await inspect(input, series.eventId, false, reader)).value.revision !== series.revision) changed()
  }
  const current = await inspect(input, target.eventId, true, reader)
  if (current.value.revision !== target.revision || current.value.seriesId !== target.seriesId) changed()
  return current
}

export async function verifyGoogleSeriesCleanup(input: Approval, token: string, remoteOnly = false) {
  const reader = readers()
  const { target, retained } = input.prepared
  const remote = await (await reader(token, target))(target.seriesId)
  if (!['owner', 'writer'].includes(remote.role) ||
      (remote.master && remote.master.status !== 'cancelled') ||
      remote.exceptions.some(e => e.status !== 'cancelled')) return false
  if (remoteOnly) return true
  if ((await localMembers(input, target)).length) return false
  for (const series of retained) {
    if ((await inspect(input, series.eventId, false, reader)).value.revision !== series.revision) return false
  }
  return true
}

/** The approval service passes only the stored winning selection and the durable effect key. */
export async function executeGoogleSeriesCleanup(input: Approval & { idempotencyKey: string }): Promise<{
  state: 'verified' | 'failed' | 'uncertain' | 'unattempted'; reason: string | null
}> {
  const { tenantId, userId, prepared, idempotencyKey } = input
  const { target } = prepared
  const { coreEngine } = await import('../coreengine/coreEngine')
  const traceId = randomUUID()
  const result = await coreEngine.execute({
    source: 'ui', lane: 'execution', tenant_id: tenantId, actor: { type: 'user', id: userId },
    principal_type: 'human', principal_id: userId, idempotency_key: idempotencyKey,
    raw_intent: { intent: 'calendar.event.cancel', payload: {
      event_id: target.eventId, whole_series: { master_id: target.seriesId, revision: target.revision },
    } },
  }, {
    traceId, authenticatedTenantId: tenantId, authenticatedUserId: userId, approvedCalendarCleanup: prepared,
    actorContext: { traceId, actorId: userId, tenantId, actorType: 'user', source: 'prepared-action-approval' },
  })
  const output = result.data?.find((row: any) => row?.type === 'calendar.event.cancel.result' &&
    row.provider === 'google' && row.provider_event_id === target.seriesId) as { projection_sync: { success: boolean } } | undefined
  if (result.status === 'success' && output?.projection_sync.success) return { state: 'verified', reason: null }
  const error = result.errors[0]
  const code = (error?.details as {code?: string})?.code
  if (code === 'STALE_SOURCE' || code === 'FORBIDDEN' || code === 'CONFIRMATION_REQUIRED' || result.status === 'denied')
    return { state: 'unattempted', reason: 'CALENDAR_CHANGED' }
  if (code === 'PROVIDER_REJECTED') return { state: 'failed', reason: 'CALENDAR_REJECTED' }
  return { state: 'uncertain', reason: 'CALENDAR_UNCERTAIN' }
}
