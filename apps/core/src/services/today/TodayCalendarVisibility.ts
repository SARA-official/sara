import { calendarOccurrenceRows, calendarOccurrenceTime } from '../calendarOccurrenceRows'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { readInDatabaseTransaction } from '../../config/database-query-access'
import { calendarActiveSql, calendarItemVisibleSql } from '../CalendarOwnerSettings'
import type { LagebildScope } from '../lagebild/types'

type Item = Record<string, any>
type HiddenSlot = { start_at: Date | null; end_at: Date | null; start_date: string | null; end_date: string | null; busy: boolean }
const object = (value: unknown): value is Item => !!value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)
const eventRef = (value: unknown): value is string => typeof value === 'string' && /^calendar_event:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((ref): ref is string => typeof ref === 'string') : []
function calendarRefs(value: unknown, found = new Set<string>()): Set<string> {
  if (eventRef(value)) found.add(value)
  else if (Array.isArray(value)) value.forEach(child => calendarRefs(child, found))
  else if (object(value)) Object.values(value).forEach(child => calendarRefs(child, found))
  return found
}

/** Current owner policy over already-selected saved identities, never a live event selection.
 * Keep the saved JSON intact; overloaded rebuild workers cannot delay the off switch. */
export async function projectCurrentCalendarVisibility<T>(db: Kysely<Database>, scope: LagebildScope, saved: T): Promise<{ value: T; disabledRefs: string[]; hiddenSlots?: HiddenSlot[] }> {
  const refs = [...calendarRefs(saved)]
  if (!refs.length) return { value: saved, disabledRefs: [] }
  const ids = refs.map(ref => ref.slice('calendar_event:'.length))
  const virtual = ids.filter(id => calendarOccurrenceTime(id) !== null)
  const result = await readInDatabaseTransaction(db, async (trx, owned) => {
    if (owned) await sql`SELECT set_config('statement_timeout', '30000', true)`.execute(trx)
    return sql<HiddenSlot & { id: string; hidden: boolean }>`SELECT event.id,
      (${calendarActiveSql('c')} and event.deleted_at is null and event.status<>'cancelled' and event.sync_state<>'tombstoned'
        and not event.is_cancelled_instance and not exists (select from public.object_ref r where r.tenant_id=event.tenant_id
          and r.object_type='calendar_event' and r.object_id=event.id and (r.no_ai_usage or r.deleted_at is not null
            or (r.visibility_scope<>'tenant' and r.owner_user_id is distinct from event.user_id)))) as hidden,
      event.start_time as start_at,event.end_time as end_at,event.start_date::text,event.end_date::text,
      (event.raw->>'showAs' is distinct from 'free' and event.raw->>'transparency' is distinct from 'transparent') as busy
      FROM ${calendarOccurrenceRows(scope, { ids })} event join public.external_container c on c.id=event.calendar_container_id
        and c.tenant_id=event.tenant_id and c.user_id=event.user_id
      WHERE event.tenant_id=${scope.tenantId}::uuid AND event.user_id=${scope.userId}::uuid
        AND event.id=ANY(${ids}::uuid[])
        AND (NOT ${calendarActiveSql('c')} OR NOT ${calendarItemVisibleSql('event','c')})
      ${virtual.length ? sql`UNION ALL SELECT wanted.id,false,null,null,null,null,false FROM unnest(${virtual}::uuid[]) wanted(id)
        WHERE NOT EXISTS (SELECT 1 FROM ${calendarOccurrenceRows(scope, { ids: virtual })} e WHERE e.id=wanted.id
          AND e.deleted_at IS NULL AND e.status<>'cancelled' AND e.sync_state<>'tombstoned' AND NOT e.is_cancelled_instance
          AND NOT EXISTS (SELECT 1 FROM public.object_ref r WHERE r.tenant_id=e.tenant_id AND r.object_type='calendar_event'
            AND r.object_id=e.id AND (r.no_ai_usage OR r.deleted_at IS NOT NULL OR (r.visibility_scope<>'tenant' AND r.owner_user_id IS DISTINCT FROM e.user_id))))` : sql``}`.execute(trx)
  }, 'read committed')
  const disabled = new Set(result.rows.map(row => `calendar_event:${row.id}`))
  if (!disabled.size) return { value: saved, disabledRefs: [] }
  const isDisabled = (ref: unknown) => typeof ref === 'string' && disabled.has(ref.toLowerCase())
  const visit = (node: any, key = ''): any => {
    if (Array.isArray(node)) return node.flatMap(child => {
      if (isDisabled(child)) return []
      const next = visit(child, key)
      if (next === undefined) return []
      // A next-day shell must not keep the removed event's title or claim an empty day.
      if (key === 'nextDays' && object(next) && Array.isArray(next.events)) {
        if (!next.events.length) return []
        if (next.events.length !== child.events?.length) {
          next.title = next.events[0].label ?? next.events[0].title ?? ''
          delete next.overlap
        }
      }
      return Array.isArray(next) ? next : [next]
    })
    if (!object(node)) return node
    // System C already has an explicit excluded-ref projection; keep its original provenance.
    if (key === 'system_c') return node
    const direct = [node.ref, node.object_ref, node.source_ref, node.id].filter(eventRef)
    const dependencies = strings(node.source_refs).filter(eventRef)
    const nativePrimary = [node.ref, node.object_ref, node.source_ref, node.id].some(ref =>
      typeof ref === 'string' && !eventRef(ref) && /^[a-z][a-z0-9_]*:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref))
    const variantsRefs = Array.isArray(node.source_variants) ? [...calendarRefs(node.source_variants)] : []
    const aliases = [...new Set([...direct, ...dependencies, ...variantsRefs])]
    const affected = aliases.some(isDisabled)
    const projected: Item = Object.fromEntries(Object.entries(node).flatMap(([field, value]) => {
      const next = visit(value, field)
      return next === undefined ? [] : [[field, next]]
    }))
    const variants = Array.isArray(projected.source_variants) ? projected.source_variants : []
    const surviving = aliases.filter(ref => !isDisabled(ref))
    const carrier = !!node.today || !!node.page || !!node.parts || !!node.atHand ||
      ['items', 'entries', 'rows', 'groups', 'days', 'events', 'nextDays'].some(field => Array.isArray(node[field]))
    if (key === 'conflicts' && [...calendarRefs(node)].some(isDisabled)) return undefined
    if (direct.some(isDisabled)) {
      if (!surviving.length) return undefined
      const ref = surviving[0]!
      const variant = variants.find((item: Item) => (item.ref ?? item.id) === ref)
      Object.assign(projected, variant ?? {}, { ref })
      // The surviving copy supplies origin metadata; never retain the disabled calendar's label.
      for (const field of ['calendar_container_id', 'calendar_name', 'calendar_description', 'calendar_weight', 'provider_calendar_id', 'source_account_id', 'source']) {
        if (variant?.[field] !== undefined) projected[field] = variant[field]
        else delete projected[field]
      }
      if (eventRef(node.id)) projected.id = ref
      if (eventRef(node.object_ref)) projected.object_ref = ref
      if (eventRef(node.source_ref)) projected.source_ref = ref
    } else if (affected && !direct.length && !nativePrimary && !carrier) {
      // Derived prose/conflicts cannot stay valid after one of their cited events is excluded.
      // Retain complete surviving native entries of mixed cards instead of dropping their work.
      return Array.isArray(projected.source_entries) ? projected.source_entries : undefined
    }
    if (affected && Array.isArray(node.source_variants)) {
      projected.source_variants = variants
      projected.display_count = surviving.length
      projected.source_refs = [...new Set([...strings(projected.source_refs), ...surviving])]
      projected.calendar_names = [...new Set(variants.flatMap((item: Item) =>
        [item.calendar_name, item.source?.calendar_name].filter((name): name is string => typeof name === 'string')))]
    }
    if (Array.isArray(node.test_items) && Array.isArray(projected.test_items)) {
      const removed = node.test_items.length - projected.test_items.length
      if (typeof projected.collapsed_test_count === 'number') projected.collapsed_test_count = Math.max(0, projected.collapsed_test_count - removed)
      if (object(projected.today?.test_counts)) {
        for (const section of new Set(node.test_items.map((item: Item) => item.section).filter((section: unknown) => typeof section === 'string'))) {
          const before = node.test_items.filter((item: Item) => item.section === section).length
          const after = projected.test_items.filter((item: Item) => item.section === section).length
          if (typeof projected.today.test_counts[section as string] === 'number') projected.today.test_counts[section as string] = Math.max(0, projected.today.test_counts[section as string] - before + after)
        }
      }
    }
    if (node.atHand?.tasks && projected.atHand?.tasks && typeof node.atHand.tasks.total === 'number') {
      projected.atHand.tasks.total = Math.max(0, node.atHand.tasks.total - (node.atHand.tasks.items?.length ?? 0) + (projected.atHand.tasks.items?.length ?? 0))
    }
    return projected
  }
  const hiddenSlots = result.rows.filter(row => row.hidden)
  return { value: visit(saved) as T, ...(hiddenSlots.length ? { hiddenSlots } : {}), disabledRefs: [...new Set([...disabled, ...refs.filter(isDisabled)])] }
}
