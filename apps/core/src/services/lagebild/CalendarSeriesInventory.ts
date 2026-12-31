import { isPrivateCalendarEvent } from '../../db/repositories/privateCalendarEvents'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { calendarActiveSql, calendarAccessibleSql } from '../CalendarOwnerSettings'
import { calendarOccurrenceId, calendarOccurrenceSources, calendarOccupancySources, calendarOccurrenceVisibleSql, calendarOccurrenceTime, importEndsBefore, repeatingImports, type CalendarRun, type CalendarRunTemplate } from '../calendarOccurrenceRows'
import type { LagebildScope } from './types'

type Source = {
  id: string; master: string; calendar_container_id: string; source_account_id: string; ical_uid: string; calendar_enabled: boolean
  template: CalendarRunTemplate; runs: CalendarRun[]; updated_at: Date; through: string
  calendar_name: string; calendar_owner_settings: { hidden_series?: Array<{ master: string; scope: string; occurrence: string; original: string }> } | null
  calendar_attributes: unknown; provider_calendar_id: string; pinned: string[]; denied: string[]; tests: string[]; anchor_test: boolean
}

/** Split on exact exceptions and local day boundaries. A run's first real slot
 * identifies the group. Every other slot remains addressable by its original instant. */
type RunGeometry = Pick<Source, 'id' | 'master' | 'runs' | 'pinned' | 'denied' | 'calendar_owner_settings'> & { boundariesById: string[] }
function calendarRunSpans(source: RunGeometry, boundaries: number[]) {
  const hidden = (source.calendar_owner_settings?.hidden_series ?? []).filter(rule => rule.master === source.master)
  const hiddenFrom = hidden.reduce((from, rule) => rule.scope === 'series' ? -Infinity :
    rule.scope === 'from' ? Math.min(from, Date.parse(rule.original)) : from, Infinity)
  const hiddenIds = new Set(hidden.filter(rule => rule.scope === 'occurrence').map(rule => rule.occurrence))
  const pinned = new Set(source.pinned)
  const excluded = new Set<number>()
  const marked = new Set<number>()
  const times = new Set<number>()
  for (const [ids, set] of [[source.denied, excluded], [source.boundariesById, marked]] as const) {
    for (const id of ids) {
      const ms = calendarOccurrenceTime(id)
      if (ms !== null && calendarOccurrenceId(source.id, ms) === id) { set.add(ms); times.add(ms) }
    }
  }
  for (const id of [...source.pinned, ...hiddenIds]) {
    // Canonical UTC recurrence keys encode only the two colons. A malformed
    // stored preference cannot be a membership proof or break the inventory.
    const ms = Date.parse(id.slice(source.master.length + 1).replaceAll('%3A', ':'))
    if (!Number.isFinite(ms) || source.master + '#' + encodeURIComponent(new Date(ms).toISOString()) !== id) continue
    if (pinned.has(id)) excluded.add(ms)
    times.add(ms)
  }
  return source.runs.flatMap(run => {
    const { first, step, count, duration } = run
    const original = run.original ?? first
    const cuts = new Set([0, count])
    function cut(index: number) { if (index > 0 && index < count) cuts.add(index) }
    for (const boundary of boundaries) {
      cut(Math.ceil((boundary - first) / step))
      cut(Math.floor((boundary - first - duration) / step) + 1)
    }
    cut(Math.ceil((hiddenFrom - original) / step))
    for (const instant of times) {
      const index = (instant - original) / step
      if (Number.isInteger(index)) { cut(index); cut(index + 1) }
    }
    const sorted = [...cuts].sort((a,b) => a - b)
    return sorted.slice(1).flatMap((to, i) => {
      const start = first + sorted[i] * step, rid = original + sorted[i] * step
      if (excluded.has(rid)) return []
      const recurrence = new Date(rid).toISOString()
      const sourceId = source.master + '#' + encodeURIComponent(recurrence)
      return [{ start, rid, recurrence, sourceId, visible: rid < hiddenFrom && !hiddenIds.has(sourceId),
        marked: marked.has(rid), template: run.template, count: to - sorted[i], step, duration }]
    })
  })
}

export function calendarRunRows(source: Source, boundaries: number[]) {
  return calendarRunSpans({ ...source, boundariesById: source.tests }, boundaries).map(({ start, rid, recurrence, sourceId, visible, marked,
    template = source.template, count, step, duration }) => {
    return {
      id: calendarOccurrenceId(source.id, rid), source_object_id: sourceId,
      source_provider: 'sara', source_account_id: source.source_account_id, calendar_container_id: source.calendar_container_id,
      calendar_enabled: source.calendar_enabled, calendar_name: source.calendar_name, calendar_owner_settings: source.calendar_owner_settings,
      calendar_attributes: source.calendar_attributes, provider_calendar_id: source.provider_calendar_id,
      ical_uid: source.ical_uid, series_master_source_object_id: source.master, recurrence_id: recurrence,
      original_start_time: new Date(rid), start_time: new Date(start), end_time: new Date(start + duration),
      updated_at: source.updated_at, is_all_day: false, item_visible: visible,
      is_test: source.anchor_test || marked, ...template, raw: { ics_import: { organizer: template.organizer } },
      occurrences: { anchor: source.id, count, step_ms: step, duration_ms: duration,
        first: new Date(start).toISOString(), last: new Date(start + (count - 1) * step).toISOString(),
        original: recurrence, through: source.through },
    }
  })
}

/** Free/busy retains occupied time even when event details are withdrawn from AI.
 * The occupancy source exposes only time geometry. Do not send event keys or
 * calendar fields to the availability result, or use these intervals in searches. */
export type CalendarBusySpan = { start: number; end: number; count: number; step: number }

export async function protectedCalendarBusyTimes(db: Kysely<Database>, scope: LagebildScope,
  start: number, end: number, calendars: string[]): Promise<CalendarBusySpan[]> {
  const { rows } = await sql<Pick<RunGeometry, 'id'|'master'|'runs'|'pinned'|'denied'> & {
    protected_source: boolean; protected_ids: string[]; busy_pins: [number, number][]
  }>`
    select s.id, s.master, s.runs,
      exists(select from public.object_ref r where r.tenant_id=s.tenant_id
        and r.object_id in (s.id,s.source_account_id,s.calendar_container_id) and r.no_ai_usage) as protected_source,
      array(select r.object_id::text from public.object_ref r where r.tenant_id=s.tenant_id and r.object_type='calendar_event'
        and r.no_ai_usage and r.object_id between (key.prefix||'000000000000')::uuid and (key.prefix||'ffffffffffff')::uuid) as protected_ids,
      array(select r.object_id::text from public.object_ref r where r.tenant_id=s.tenant_id and r.object_type='calendar_event'
        and (r.deleted_at is not null or (r.visibility_scope<>'tenant' and r.owner_user_id is distinct from s.user_id))
        and r.object_id between (key.prefix||'000000000000')::uuid and (key.prefix||'ffffffffffff')::uuid) as denied,
      pins.pinned, pins.busy_pins
    from ${calendarOccupancySources(scope)} s
    join public.external_container c on c.id=s.calendar_container_id and c.tenant_id=s.tenant_id
      and c.user_id=s.user_id and c.source_account_id=s.source_account_id
    cross join lateral (select left(s.id::text,14)||'5'||substr(s.id::text,16,9) as prefix) key
    cross join lateral (
      select coalesce(array_agg(p.source_object_id),'{}') as pinned,
        coalesce(jsonb_agg(jsonb_build_array(extract(epoch from p.start_time)*1000,extract(epoch from p.end_time)*1000))
          filter(where p.deleted_at is null and p.status<>'cancelled' and p.start_time<=${new Date(end)} and p.end_time>=${new Date(start)}
            and not ${calendarOccurrenceVisibleSql('p')} and not exists(select from public.object_ref policy
              where policy.tenant_id=p.tenant_id and policy.object_id=p.id and
                (policy.deleted_at is not null or (policy.visibility_scope<>'tenant' and policy.owner_user_id is distinct from p.user_id)))), '[]') as busy_pins
      from public.calendar_event p where p.tenant_id=s.tenant_id and p.user_id=s.user_id
        and p.source_account_id=s.source_account_id and p.source_provider='sara'
        and p.series_master_source_object_id=s.master and p.calendar_container_id=c.id
    ) pins
    where c.sync_state<>'tombstoned' and ${calendarActiveSql('c')}
      and (${!calendars.length} or c.id=any(${calendars}::uuid[]))
  `.execute(db)
  return rows.flatMap(row => {
    const times = row.busy_pins.map(([start, end]) => ({ start, end, count: 1, step: 0 }))
    if (row.protected_source || row.protected_ids.length) {
      const spans = calendarRunSpans({ ...row, boundariesById: row.protected_ids, calendar_owner_settings: null }, [start - 1, end + 1])
      for (const span of spans) {
        if (span.start > end || span.start + span.duration < start) continue
        if (row.protected_source || span.marked) {
          times.push({ start: span.start, end: span.start + span.duration, step: span.step, count: span.count })
        }
      }
    }
    return times
  })
}

async function sources(db: Kysely<Database>, scope: LagebildScope, calendars: string[] | null, anchor?: string, includeDisabled = false, until?: Date) {
  const stored = sql<Source>`
    select s.id, s.calendar_container_id, s.source_account_id, s.ical_uid, s.updated_at,
      ${calendarActiveSql('c')} as calendar_enabled, c.name as calendar_name, c.owner_settings as calendar_owner_settings, c.attributes as calendar_attributes,
      c.source_container_id as provider_calendar_id, key.master,
      s.raw#>'{ics_import,template}' as template, s.raw#>'{ics_import,runs}' as runs, s.raw#>>'{ics_import,through}' as through,
      array(select p.source_object_id from public.calendar_event p where p.tenant_id=s.tenant_id and p.user_id=s.user_id
        and p.source_account_id=s.source_account_id and p.source_provider='sara' and p.series_master_source_object_id=key.master) as pinned,
      array(select r.object_id::text from public.object_ref r where r.tenant_id=s.tenant_id and r.object_type='calendar_event'
        and (r.deleted_at is not null or r.no_ai_usage or (r.visibility_scope<>'tenant' and r.owner_user_id is distinct from s.user_id))
        and r.object_id between (key.prefix||'000000000000')::uuid and (key.prefix||'ffffffffffff')::uuid order by r.object_id) as denied,
      exists(select 1 from public.test_object_marker m where m.tenant_id=s.tenant_id
        and m.object_ref='calendar_event:'||s.id::text) as anchor_test,
      array(select split_part(m.object_ref,':',2) from public.test_object_marker m where m.tenant_id=s.tenant_id
        and m.object_ref between 'calendar_event:'||key.prefix||'000000000000'
          and 'calendar_event:'||key.prefix||'ffffffffffff') as tests
    from ${calendarOccurrenceSources(scope)} s
    join public.external_container c on c.id=s.calendar_container_id and c.tenant_id=s.tenant_id and c.user_id=s.user_id
    cross join lateral (select coalesce(s.series_master_source_object_id,s.source_object_id) as master,
      left(s.id::text,14)||'5'||substr(s.id::text,16,9) as prefix) key
    where c.sync_state<>'tombstoned' and ${includeDisabled ? calendarAccessibleSql('c') : calendarActiveSql('c')} ${anchor ? sql`and s.id=${anchor}::uuid` : sql``} and (${calendars === null} or c.id=any(${calendars ?? []}::uuid[]))
  `
  if (!until) return (await stored.execute(db)).rows
  const { rows } = await sql<Source & { ends_early: boolean }>`select missing.ends_early, stored.*
    from (select exists(${repeatingImports(scope, importEndsBefore(until))}) as ends_early) missing
    left join (${stored}) stored on true`.execute(db)
  if (rows[0]?.ends_early) throw new ImportedSeriesEndsEarly()
  return rows.filter(row => row.id)
}

class ImportedSeriesEndsEarly extends Error {}

/**
 * Read stored calendar data. The inventory query of the read also answers whether a repeating import
 * is stored up to `end`. Only if one is not, the read stops at that first query and gives its
 * connection back. The series is extended then and the read starts again.
 */
export async function readUpTo<T>(end: Date, read: (until?: Date) => Promise<T>, extend: () => Promise<void>): Promise<T> {
  try { return await read(end) }
  catch (error) { if (!(error instanceof ImportedSeriesEndsEarly)) throw error }
  await extend()
  return read()
}

/** Full-series export checks physical exceptions separately. A withheld or
 * personally hidden virtual slot must never reappear through the source rule. */
export async function sourceCovered(db: Kysely<Database>, scope: LagebildScope, anchorId: string, purpose: 'export' | 'decision' = 'export'): Promise<boolean> {
  const [source] = await sources(db, scope, null, anchorId)
  if (!source) return false
  const admitted = calendarRunRows(source, [])
  if (admitted.some(row => purpose === 'export' ? !row.item_visible :
    isPrivateCalendarEvent(row))) return false
  const total = (rows: typeof admitted) => rows.reduce((n, row) => n + row.occurrences.count, 0)
  return !source.denied.length || total(admitted) === total(calendarRunRows({ ...source, denied: [] }, []))
}

/** Retain the complete stored inventory, even outside the briefing window.
 * Physical exceptions already flow through calendar_event, including withdrawals. */
export async function readCompactCalendarInventory(db: Kysely<Database>, scope: LagebildScope, boundaries: number[],
  calendars: string[] | null = null, includeDisabled = false, until?: Date) {
  const rows = await sources(db, scope, calendars, undefined, includeDisabled, until)
  return rows.flatMap(row => calendarRunRows(row, boundaries))
}
