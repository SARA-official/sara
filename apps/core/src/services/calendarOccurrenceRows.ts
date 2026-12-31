import { sql, type Kysely, type RawBuilder, type Selectable } from 'kysely'
import type { Database } from '../config/database'
import { OperationError } from '../utils/errors'
import type { CalendarImport } from './CalendarExportService'
import { calendarActiveSql, calendarItemVisibleSql } from './CalendarOwnerSettings'

type Scope = { tenantId: string; userId: string }
type Row = Selectable<Database['calendar_event']>
type Selection = { start: Date; end: Date; after?: Date; seriesId?: string } | { ids: readonly string[] }

export interface CalendarRunTemplate {
  title: string | null
  description: string | null
  location: string | null
  status: 'tentative' | 'confirmed'
  visibility: 'default' | 'private' | 'public' | 'confidential'
  organizer: string | null
}

export interface CalendarRun {
  first: number
  original?: number
  step: number
  duration: number
  count: number
  template?: CalendarRunTemplate
}

// The UUID namespace belongs to the immutable source row. The last 48 bits encode
// seconds since an offset before the first JS date. Decoding selects candidates
// only. The scoped source, recurrence membership and exact identity are rechecked.
const epochOffset = 2 ** 47
export function calendarOccurrenceId(anchorId: string, originalMs: number) {
  return anchorId.slice(0, 14) + '5' + anchorId.slice(15, 24) +
    (epochOffset + originalMs / 1000).toString(16).padStart(12, '0')
}

export function calendarOccurrenceTime(id: string) {
  if (id.length !== 36 || id[14] !== '5' || !/^[0-9a-f]{12}$/i.test(id.slice(24))) return null
  const ms = (parseInt(id.slice(24), 16) - epochOffset) * 1000
  return Number.isFinite(new Date(ms).getTime()) ? ms : null
}

function sources(scope: Scope, occupancy: boolean) {
  return sql<Row>`(select src.* from public.calendar_event src
    join public.integration_account a on a.tenant_id=src.tenant_id and a.user_id=src.user_id
      and a.id=src.source_account_id and a.provider='sara' and a.status='active' and a.deleted_at is null
    join public.external_container c on c.id=src.calendar_container_id and c.tenant_id=src.tenant_id
      and c.user_id=src.user_id and c.source_account_id=a.id and c.deleted_at is null
    where src.tenant_id=${scope.tenantId}::uuid and src.user_id=${scope.userId}::uuid
      and src.source_provider='sara' and src.raw#>>'{ics_import,source}' is not null
      and src.raw#>'{ics_import,runs,0}' is not null
      and src.raw#>>'{ics_import,removed_series}' is distinct from 'true'
      and not exists(select from public.object_ref r where r.tenant_id=src.tenant_id and r.object_id in (a.id,c.id,src.id)
        and (${occupancy ? sql`false` : sql`r.no_ai_usage`} or (r.deleted_at is not null and (r.object_id<>src.id or src.deleted_at is null))
          or (r.visibility_scope<>'tenant' and r.owner_user_id is distinct from src.user_id)))
      and not exists(select from public.calendar_event hidden where hidden.tenant_id=src.tenant_id
        and hidden.user_id=src.user_id and hidden.source_account_id=a.id and hidden.source_provider='sara'
        and hidden.series_master_source_object_id=coalesce(src.series_master_source_object_id,src.source_object_id)
        and hidden.raw#>>'{ics_import,removed_series}'='true'))`
}

/** Repeating imported series the owner still has, with the file they came from. */
export function repeatingImports(scope: Scope, which: RawBuilder<boolean>) {
  return sql<CalendarImport>`
  select e.ical_uid as uid, coalesce(e.series_master_source_object_id,e.source_object_id) as "masterId",
    e.raw#>>'{ics_import,source}' as source
  from public.integration_account a join public.calendar_event e on e.source_account_id=a.id
    and e.tenant_id=a.tenant_id and e.user_id=a.user_id and e.source_provider='sara'
  join public.external_container c on c.id=e.calendar_container_id and c.tenant_id=e.tenant_id and c.user_id=e.user_id
    and c.source_account_id=a.id and c.deleted_at is null and ${calendarActiveSql('c')}
  where a.tenant_id=${scope.tenantId}::uuid and a.user_id=${scope.userId}::uuid and a.provider='sara' and a.status='active'
    and a.deleted_at is null and e.raw#>>'{ics_import,source}' is not null
    and ${which}
    and e.raw#>>'{ics_import,recurring}'='true'
    and (e.raw#>>'{ics_import,removed_series}') is distinct from 'true'
    and not exists(select from public.calendar_event removed where removed.tenant_id=e.tenant_id and removed.user_id=e.user_id
      and removed.source_account_id=a.id and removed.source_provider='sara' and removed.deleted_at is not null
      and removed.series_master_source_object_id=coalesce(e.series_master_source_object_id,e.source_object_id)
      and removed.raw#>>'{ics_import,removed_series}'='true')
    and not exists(select from public.object_ref r where r.tenant_id=e.tenant_id and r.object_id in (a.id,c.id,e.id)
      and (r.no_ai_usage or (r.visibility_scope<>'tenant' and r.owner_user_id is distinct from e.user_id)))
  `
}

/** A repeating import is stored up to one date. This selects those that end before the requested one. */
export const importEndsBefore = (end: Date) => sql<boolean>`e.raw#>>'{ics_import,through}' <= ${end.toISOString()}`

export function calendarOccurrenceSources(scope: Scope) {
  return sources(scope,false)
}

// Free/busy already includes protected physical slots. Return only the matching
// time geometry, never the description, organizer, imported file or other content.
export function calendarOccupancySources(scope: Scope) {
  return sql`(select s.id,s.tenant_id,s.user_id,s.source_account_id,s.calendar_container_id,
    coalesce(s.series_master_source_object_id,s.source_object_id) as master,
    (select jsonb_agg(jsonb_strip_nulls(to_jsonb(r))) from jsonb_to_recordset(s.raw#>'{ics_import,runs}')
      as r(first bigint,original bigint,step bigint,count bigint,duration bigint)) as runs
    from ${sources(scope,true)} s)`
}

export function seriesSlots(scope: Scope, selection: Selection) {
  const ids = 'ids' in selection ? [...new Set(selection.ids.filter(id => calendarOccurrenceTime(id) !== null))] : []
  const offsets = 'ids' in selection
    ? sql`select (requested.ms - coalesce(r.original,r.first))/r.step as n from
        unnest(${[...new Set(ids.map(id => calendarOccurrenceTime(id)))]}::bigint[]) requested(ms)
        where (requested.ms - coalesce(r.original,r.first)) % r.step = 0`
    : sql`select generate_series(
        greatest(0,ceil((${selection.start.getTime()}::numeric-r.duration-r.first)/r.step)::bigint,
          ceil((${selection.after?.getTime() ?? null}::numeric-r.first)/r.step)::bigint),
        least(r.count-1,floor((${selection.end.getTime()}::numeric-r.first)/r.step)::bigint)) as n`
  return sql<Row>`select projected.*
    from ${calendarOccurrenceSources(scope)} s
    cross join lateral jsonb_to_recordset(s.raw#>'{ics_import,runs}') as r(first bigint,original bigint,step bigint,count bigint,duration bigint,template jsonb)
    cross join lateral (${offsets}) i
    cross join lateral (select coalesce(s.series_master_source_object_id,s.source_object_id) as master,
      coalesce(r.template,s.raw#>'{ics_import,template}') as fields,coalesce(r.original,r.first)+i.n*r.step as ms) origin
    cross join lateral (select to_char(to_timestamp(origin.ms::numeric/1000) at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as rid) times
    cross join lateral (select (left(s.id::text,14)||'5'||substr(s.id::text,16,9)||
        lpad(to_hex(${epochOffset}::bigint+origin.ms/1000),12,'0'))::uuid as id,
      origin.master||'#'||replace(times.rid,':','%3A') as source_id) slot
    cross join lateral jsonb_populate_record(null::public.calendar_event,
    jsonb_build_object('id',slot.id, 'tenant_id',s.tenant_id, 'user_id',s.user_id, 'source_provider','sara',
      'source_account_id',s.source_account_id, 'source_object_id',slot.source_id,
      'series_master_source_object_id',origin.master,'calendar_container_id',s.calendar_container_id,
      'ical_uid',s.ical_uid,'recurrence_id',times.rid,'original_start_time',times.rid,
      'title',origin.fields->>'title','description',origin.fields->>'description','location',origin.fields->>'location',
      'status',origin.fields->>'status','visibility',origin.fields->>'visibility',
      'is_all_day',false,'is_cancelled_instance',false,'sync_state','active','ai_processing_state','pending',
      'start_time',to_timestamp((r.first+i.n*r.step)::numeric/1000),
      'end_time',to_timestamp((r.first+i.n*r.step+r.duration)::numeric/1000),
      'raw',jsonb_build_object('ics_import',jsonb_build_object('recurrence',s.raw#>>'{ics_import,recurrence}',
        'organizer',origin.fields->>'organizer','anchor',s.id)),
      'created_at',s.created_at,'ingested_at',s.ingested_at,'updated_at',s.updated_at)) projected
    where i.n>=0 and i.n<r.count
      ${'ids' in selection ? sql`and slot.id=any(${ids}::uuid[])` :
        selection.seriesId ? sql`and s.id=${selection.seriesId}::uuid` : sql``}
      and not exists(select from public.calendar_event pinned where pinned.tenant_id=s.tenant_id
        and pinned.user_id=s.user_id and pinned.source_provider='sara' and pinned.source_account_id=s.source_account_id
        and pinned.source_object_id=slot.source_id)
      and not exists(select from public.object_ref policy where policy.tenant_id=s.tenant_id
        and policy.object_type='calendar_event' and policy.object_id=slot.id and
        (policy.no_ai_usage or policy.deleted_at is not null or
          (policy.visibility_scope<>'tenant' and policy.owner_user_id is distinct from s.user_id)))`
}

// A pin must keep the same source policy as the virtual occurrence it replaced.
// A deleted first occurrence does not by itself withdraw its surviving siblings.
export function calendarOccurrenceVisibleSql(alias: string) {
  const e = sql.ref(alias)
  return sql<boolean>`(${e}.source_provider <> 'sara' or ${e}.raw#>>'{ics_import,anchor}' is null or exists (
    select from public.calendar_event authority where authority.tenant_id=${e}.tenant_id
      and authority.user_id=${e}.user_id and authority.source_provider='sara'
      and authority.source_account_id=${e}.source_account_id
      and authority.id=(${e}.raw#>>'{ics_import,anchor}')::uuid
      and not exists(select from public.object_ref r where r.tenant_id=authority.tenant_id
        and r.object_id in (authority.id,authority.calendar_container_id,authority.source_account_id,${e}.id,${e}.calendar_container_id)
        and (r.no_ai_usage or (r.deleted_at is not null and (r.object_id<>authority.id or authority.deleted_at is null))
          or (r.visibility_scope<>'tenant' and r.owner_user_id is distinct from authority.user_id)))
  ))`
}

export function calendarOccurrenceRows(scope: Scope, selection: Selection | { virtualIds: string[] }) {
  const stored = sql<Row>`select e.* from public.calendar_event e where e.tenant_id=${scope.tenantId}::uuid
    and e.user_id=${scope.userId}::uuid and ${calendarOccurrenceVisibleSql('e')}
    ${'ids' in selection ? sql`and e.id=any(${[...selection.ids]}::uuid[])` : sql``}`
  if ('virtualIds' in selection) return selection.virtualIds.length
    ? sql<Row>`(${stored} union all ${seriesSlots(scope,{ids:selection.virtualIds})})` : sql<Row>`(${stored})`
  if ('ids' in selection && !selection.ids.some(id => calendarOccurrenceTime(id) !== null)) return sql<Row>`(${stored})`
  return sql<Row>`(${stored} union all ${seriesSlots(scope, selection)})`
}

export async function materializeCalendarOccurrence(db: Kysely<Database>, scope: Scope, id: string) {
  if (calendarOccurrenceTime(id) === null) return
  const apply = async (tx: Kysely<Database>) => {
    const lookup = tx.selectFrom(calendarOccurrenceRows(scope,{ids:[id]}).as('e'))
      .innerJoin('external_container as c', j => j.onRef('c.id','=','e.calendar_container_id')
        .onRef('c.user_id','=','e.user_id').onRef('c.tenant_id','=','e.tenant_id')
        .onRef('c.source_account_id','=','e.source_account_id'))
      .select(['e.source_account_id','e.series_master_source_object_id','e.calendar_container_id',
        'e.source_object_id','e.source_provider','e.raw'])
      .where('e.id','=',id).where('e.deleted_at','is',null)
    const row = await lookup.executeTakeFirst()
    if (!row) throw new OperationError('Event not found','NOT_FOUND',404)
    if (row.source_provider!=='sara' || !row.raw?.ics_import?.anchor || !row.series_master_source_object_id) return
    await sql`select pg_advisory_xact_lock(hashtextextended(${row.source_account_id + ':' + row.series_master_source_object_id},0))`.execute(tx)
    // An owner may have withdrawn access while we waited behind an import.
    // Re-read and lock the current binding before inserting or accepting a pin.
    const current = await lookup.where('e.source_object_id','=',row.source_object_id)
      .where('e.source_account_id','=',row.source_account_id)
      .where('c.id','=',row.calendar_container_id!).where('c.deleted_at','is',null)
      .where(calendarActiveSql('c')).where(calendarItemVisibleSql('e','c')).forShare('c').executeTakeFirst()
    if (!current) throw new OperationError('Event not found','NOT_FOUND',404)
    await sql`insert into public.calendar_event (id,tenant_id,user_id,source_provider,source_account_id,source_object_id,
      ical_uid,calendar_container_id,title,description,location,is_all_day,start_time,end_time,status,visibility,
      series_master_source_object_id,recurrence_id,original_start_time,sync_state,raw)
      select e.id,e.tenant_id,e.user_id,e.source_provider,e.source_account_id,e.source_object_id,e.ical_uid,
        e.calendar_container_id,e.title,e.description,e.location,e.is_all_day,e.start_time,e.end_time,e.status,e.visibility,
        e.series_master_source_object_id,e.recurrence_id,e.original_start_time,e.sync_state,e.raw
      from (${seriesSlots(scope,{ids:[id]})}) e join public.external_container c on c.id=e.calendar_container_id
        and c.tenant_id=e.tenant_id and c.user_id=e.user_id and c.source_account_id=e.source_account_id
      where e.id=${id}::uuid and ${calendarActiveSql('c')} and ${calendarItemVisibleSql('e','c')}
      on conflict do nothing`.execute(tx)
    const confirmed = await tx.selectFrom('calendar_event as e').select('e.id')
      .where('e.tenant_id','=',scope.tenantId).where('e.user_id','=',scope.userId)
      .where('e.id','=',id).where('e.source_provider','=','sara')
      .where('e.source_account_id','=',row.source_account_id).where('e.source_object_id','=',row.source_object_id)
      .where('e.deleted_at','is',null).where(calendarOccurrenceVisibleSql('e')).executeTakeFirst()
    if (!confirmed) throw new OperationError('Event not found','NOT_FOUND',404)
  }
  if (db.isTransaction) await apply(db)
  else await db.transaction().execute(apply)
}

export async function calendarMarkerRefs(db: Kysely<Database>, scope: Scope, ids: readonly string[]) {
  const refs = new Map(ids.map(id => [id, ['calendar_event:' + id]]))
  if (!ids.length) return refs
  const result = await sql<{id:string;anchor:string}>`
    select e.id,e.raw#>>'{ics_import,anchor}' as anchor from ${calendarOccurrenceRows(scope,{ids})} e
    where e.source_provider='sara' and e.raw#>>'{ics_import,anchor}' is not null`.execute(db)
  for (const {id,anchor} of result.rows) if (id!==anchor) refs.get(id)?.push('calendar_event:'+anchor)
  return refs
}
