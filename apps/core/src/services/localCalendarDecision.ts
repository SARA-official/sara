import { calendarOccurrenceRows } from './calendarOccurrenceRows'
import { createHash } from 'node:crypto'
import { sql } from 'kysely'
import { OperationError } from '../utils/errors'
import { calendarOwnerSettingsSchema, effectiveCalendarSettings } from './CalendarOwnerSettings'
import type { CalendarDecisionInput, CalendarDecisionEvidence, CalendarDecisionWrite } from './calendarDecisionTypes'

function changed(): never {
  throw new OperationError('CALENDAR_CHANGED', 'STALE_SOURCE', 409)
}

type Member = {
  id: string; provider: CalendarDecisionEvidence['provider']; account: string; label: string; container: string
  name: string; owner_settings: unknown; title: string; occurrence: string; master: string; rule: string | null; imported_rule: string | null
  original: string; actual: string; ends: string; version: string; cancelled: boolean; organizer: string | null
}

async function members({ db, tenantId, userId, eventId, scope }: CalendarDecisionInput) {
  const { rows } = await sql<Member>`select e.id, e.source_provider as provider, e.source_account_id as account,
    a.account_label as label, c.id as container, c.name, c.owner_settings, coalesce(e.title,'') as title,
    coalesce(e.raw#>>'{organizer,email}',e.raw#>>'{organizer,emailAddress,address}') as organizer,
    e.source_object_id as occurrence, coalesce(e.series_master_source_object_id,e.source_object_id) as master,
    e.recurrence_rule as rule, e.raw#>>'{ics_import,recurrence}' as imported_rule, e.updated_at::text as version, e.status='cancelled' or e.is_cancelled_instance as cancelled,
    coalesce(to_jsonb(e.original_start_time)#>>'{}', case when e.recurrence_id ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then e.recurrence_id end,
      to_jsonb(e.start_time)#>>'{}',e.start_date::text) as original,
    coalesce(to_jsonb(e.start_time)#>>'{}',e.start_date::text) as actual,
    coalesce(to_jsonb(e.end_time)#>>'{}',(e.end_date+1)::text) as ends
    from ${calendarOccurrenceRows({ tenantId, userId }, { ids: [eventId] })} seed
    cross join lateral (
      select seed.*
      union all
      select sibling.* from public.calendar_event sibling
      where ${scope !== 'occurrence'} and sibling.id<>seed.id
        and sibling.tenant_id=seed.tenant_id and sibling.user_id=seed.user_id
        and sibling.source_account_id=seed.source_account_id and sibling.calendar_container_id=seed.calendar_container_id
        and sibling.source_provider=seed.source_provider
        and (sibling.series_master_source_object_id=coalesce(seed.series_master_source_object_id,seed.source_object_id)
          or sibling.source_object_id=seed.series_master_source_object_id)
    ) e
    join public.external_container c on c.id=e.calendar_container_id and c.tenant_id=e.tenant_id and c.user_id=e.user_id
    join public.integration_account a on a.id=e.source_account_id and a.tenant_id=e.tenant_id and a.user_id=e.user_id
    where seed.tenant_id=${tenantId}::uuid and seed.user_id=${userId}::uuid and seed.id=${eventId}::uuid
      and e.deleted_at is null and e.sync_state<>'tombstoned' order by e.id`.execute(db)
  const target = rows.find(row => row.id === eventId)
  if (!target?.original || !target.actual || !target.ends) changed()
  return { target, rows: scope === 'from' ? rows.filter(row => Date.parse(row.original) >= Date.parse(target.original)) : rows }
}

export async function prepareLocalCalendarDecision(input: CalendarDecisionInput): Promise<CalendarDecisionEvidence> {
  const { db, tenantId, userId, action, scope } = input
  const { target, rows } = await members(input)
  if (action !== 'hide' && action !== 'stop_reminders' && (target.provider !== 'sara' ||
      !['inspect', 'remove_copy','move'].includes(action))) changed()
  if (scope === 'occurrence' && target.provider === 'sara' && target.rule && ['move','remove_copy'].includes(action)) changed()
  if (action === 'move' && (input.start?.length === 10) !== (target.actual.length === 10)) changed()
  const preferences = calendarOwnerSettingsSchema.parse(target.owner_settings)
  if (action === 'hide' && preferences.hidden_series?.some(h => h.master === target.master &&
      (h.scope === 'series' || h.scope === scope && h.occurrence === target.occurrence))) changed()
  const reminders = action === 'stop_reminders' ? await db.selectFrom('calendar_event_reminders')
    .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
    .where('calendar_event_id','in',rows.map(row => row.id)).where('status','=','pending').where('sent_at','is',null)
    .select(['id','calendar_event_id','minutes_before']).orderBy('id').execute() : []
  if (action === 'stop_reminders' && !reminders.length) changed()
  const details = { reminders: reminders.map(r => r.id), members: rows.map(row => row.id) }
  const master = rows.find(row => row.occurrence === target.master)
  return {
    provider: target.provider, accountId: target.account, calendarId: target.container,
    masterId: target.master, eventId: target.occurrence, role: 'local', organizer: target.organizer, participants: [],
    notifications: 'none', reminders: reminders.length, reminderMinutes: reminders.map(r => r.minutes_before),
    original: target.original, actual: target.actual, ends: target.ends, masterStart: master?.actual,
    zone: null, recurrence: master?.rule ? [master.rule] : target.imported_rule ? [target.imported_rule] : [],
    exceptions: rows.filter(m => m.cancelled || m.original !== m.actual).map(m => ({
      original: m.original, start: m.cancelled ? null : m.actual, end: m.cancelled ? null : m.ends,
    })),
    details, account: target.label, calendar: effectiveCalendarSettings(target).display_name, title: target.title,
    revision: createHash('sha256').update(JSON.stringify([rows.map(r => [r.id, r.version]), reminders, details])).digest('hex'),
  }
}

export async function executeLocalCalendarDecision(input: CalendarDecisionWrite) {
  const { db, tenantId, userId, eventId, action, scope, evidence, idempotencyKey } = input
  if (action === 'hide') {
    const preference = { id: eventId, master: evidence.masterId, occurrence: evidence.eventId, scope, original: evidence.original }
    const { rows } = await sql`update public.external_container c set owner_settings=jsonb_set(c.owner_settings,
      '{hidden_series}', coalesce(c.owner_settings->'hidden_series','[]'::jsonb) || ${JSON.stringify([preference])}::jsonb),
      updated_at=clock_timestamp()
      where c.id=${evidence.calendarId}::uuid and c.tenant_id=${tenantId}::uuid and c.user_id=${userId}::uuid
        and c.source_account_id=${evidence.accountId}::uuid and c.source_provider=${evidence.provider}
        and not exists (select from jsonb_array_elements(c.owner_settings->'hidden_series') h where h->>'id'=${eventId})
      returning c.id`.execute(db)
    if (!rows.length) changed()
  } else if (action === 'stop_reminders') {
    const ids = evidence.details.reminders as string[]
    if (!ids.length) changed()
    await db.transaction().execute(async trx => {
      const updated = await trx.updateTable('calendar_event_reminders').set({ status: 'dismissed' })
        .where('tenant_id','=',tenantId).where('user_id','=',userId).where('status','=','pending').where('sent_at','is',null)
        .where('calendar_event_id','in',evidence.details.members as string[]).where('id','in',ids).returning('id').execute()
      if (updated.length !== ids.length) changed()
    })
  } else {
    if (evidence.provider !== 'sara') changed()
    const { calendarService } = await import('./CalendarService')
    if (action === 'move') {
      const end = new Date(input.end!)
      if (input.end!.length === 10) end.setUTCDate(end.getUTCDate() - 1)
      await calendarService.update(tenantId, userId, eventId, { start_time: new Date(input.start!), end_time: end })
    } else if (action === 'remove_copy') {
      const ids = evidence.details.members as string[]
      for (const id of ids) await calendarService.delete(tenantId, userId, id)
      if (scope === 'series') await sql`update public.calendar_event set raw=jsonb_set(raw,'{ics_import,removed_series}','true')
        where tenant_id=${tenantId}::uuid and user_id=${userId}::uuid and id=any(${ids}::uuid[])
          and source_provider='sara' and deleted_at is not null and jsonb_typeof(raw->'ics_import')='object'`.execute(db)
    } else changed()
  }
  if (action !== 'stop_reminders') {
    const { BriefingInspectionService } = await import('./lagebild/BriefingInspectionService')
    await new BriefingInspectionService(db).rebuild({ tenantId, userId }, {
      sections: ['calendar'], request_id: idempotencyKey, trigger: 'settings',
    })
  }
}

export async function verifyLocalCalendarDecision(input: CalendarDecisionWrite) {
  const { db, tenantId, userId, eventId, action, scope, evidence } = input
  if (action === 'hide') {
    const row = await db.selectFrom('external_container').select('owner_settings').where('id','=',evidence.calendarId)
      .where('tenant_id','=',tenantId).where('user_id','=',userId).executeTakeFirst()
    return !!row && !!calendarOwnerSettingsSchema.parse(row.owner_settings).hidden_series?.some(h =>
      h.id === eventId && h.scope === scope && h.master === evidence.masterId && h.occurrence === evidence.eventId)
  }
  const ids = evidence.details.members as string[]
  if (action === 'stop_reminders') {
    const reminders = evidence.details.reminders as string[]
    const dismissed = await db.selectFrom('calendar_event_reminders').select('id').where('tenant_id','=',tenantId)
      .where('user_id','=',userId).where('calendar_event_id','in',ids).where('id','in',reminders)
      .where('status','=','dismissed').where('sent_at','is',null).execute()
    return dismissed.length === reminders.length
  }
  if (action === 'move') {
    const { target } = await members(input)
    return Date.parse(target.actual) === Date.parse(input.start!) && Date.parse(target.ends) === Date.parse(input.end!)
  }
  const removed = await db.selectFrom('calendar_event').select('id').where('tenant_id','=',tenantId)
    .where('user_id','=',userId).where('id','in',ids).where('source_provider','=','sara')
    .where('deleted_at','is not',null).where('sync_state','=','tombstoned').execute()
  return action === 'remove_copy' && removed.length === ids.length
}
