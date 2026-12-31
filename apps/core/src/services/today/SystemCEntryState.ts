import type { SystemCResolvedMatter } from './SystemCResolve'
import { createHash } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { TodayBriefPage } from '@sara/contracts'
import type { Database } from '../../config/database'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import type { LagebildScope } from '../lagebild/types'
import { todayPageCounts } from './TodayCounters'

export const SYSTEM_C_ENTRY_STATE_EVENT = 'today.editorial_state'
type Source = { ref: string; kind?: string; title?: string; source_refs?: readonly string[]; original?: Record<string, any> }
export interface SystemCSourceBinding { ref: string; revision: string }
export interface SystemCEntryState {
  entry_ref: string; entry_revision: string; editorial_run_id: string; title: string
  action: 'done' | 'defer' | 'hide'; defer_until: string | null; source_bindings: SystemCSourceBinding[]
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_key, v) =>
  v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v)).digest('hex')

/** Source facts, not edition prose, whole-packet hashes, clocks or elapsed deadlines. */
export function systemCEntryIdentity(sources: readonly Source[]) {
  const source_bindings = sources.map(source => {
    const row = source.original ?? {}
    const facts = Object.fromEntries(['revision', 'revision_ref', 'revision_number', 'version', 'status',
      'summary', 'text', 'paragraphs', 'original_sentence', 'needs_decision', 'decision_question', 'options',
      'decision_options', 'start_at', 'end_at', 'start_date', 'end_date', 'is_all_day', 'participants', 'due_date', 'deadline', 'own_response_status']
      .filter(key => row[key] !== undefined).map(key => [key, row[key]]))
    return { ref: source.ref, revision: digest({ ref: source.ref, kind: source.kind, title: source.title,
      refs: [...new Set(source.source_refs ?? [])].sort(), facts,
      source_status: row.current_state?.source_status ?? null, own_response_status: row.owner_context?.own_response_status ?? null }) }
  }).sort((a, b) => a.ref.localeCompare(b.ref, 'en'))
  return { entry_revision: digest(source_bindings), source_bindings }
}

export function systemCEntryStateActive(state: SystemCEntryState, now: Date) {
  return state.action === 'done' || state.action === 'hide' || state.action === 'defer' && Date.parse(state.defer_until ?? '') > now.getTime()
}

/** No age cutoff: state lasts until its revision changes or the chosen deferral elapses. */
export async function readSystemCEntryStates(db: Kysely<Database>, scope: LagebildScope): Promise<SystemCEntryState[]> {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== scope.tenantId || actor.userId !== scope.userId) throw new Error('TODAY_USER_CONTEXT_REQUIRED')
  const rows = await db.selectFrom('learning_event').select(['id', 'target_id', 'label_json', 'created_at'])
    .where('tenant_id', '=', scope.tenantId).where('actor_user_id', '=', scope.userId)
    .where('event_family', '=', 'decision_feedback').where('event_type', '=', SYSTEM_C_ENTRY_STATE_EVENT)
    .where('target_type', '=', 'today_editorial_run').orderBy('created_at', 'desc').orderBy('id', 'desc').execute()
  const latest = new Map<string, SystemCEntryState>()
  const reopened = new Set<string>()
  for (const row of rows) {
    const value = row.label_json as (Omit<Partial<SystemCEntryState>, 'action'> & {action?:'done'|'defer'|'hide'|'reopen';origin?:unknown}) | null
    if (!value || value.origin !== 'today.system_c' || typeof row.target_id !== 'string' ||
      typeof value.entry_ref !== 'string' || typeof value.entry_revision !== 'string' ||
      !['done', 'defer', 'hide', 'reopen'].includes(value.action ?? '') || !Array.isArray(value.source_bindings) ||
      !value.source_bindings.every(binding => binding && typeof binding.ref === 'string' && /^[a-f0-9]{64}$/.test(binding.revision)) ||
      value.action === 'defer' && !Number.isFinite(Date.parse(value.defer_until ?? ''))) continue
    const key = `${value.entry_ref}:${value.entry_revision}`
    // Newest first: reopen cuts off only older states for this exact matter/revision.
    // A later action survives; done/hide dominate defer until an explicit reopen.
    if (reopened.has(key)) continue
    if (value.action === 'reopen') { reopened.add(key); continue }
    if (!latest.has(key) || (value.action === 'done' || value.action === 'hide') && latest.get(key)!.action === 'defer') latest.set(key, { entry_ref: value.entry_ref, entry_revision: value.entry_revision,
      editorial_run_id: row.target_id, title: typeof value.title === 'string' ? value.title : '',
      action: value.action as SystemCEntryState['action'], defer_until: value.defer_until ?? null,
      source_bindings: value.source_bindings })
  }
  return [...latest.values()]
}

/** Applied after the shared stored read, so actions and time boundaries never wait for its TTL. */
export function projectSystemCEntryStates(page: TodayBriefPage, states: readonly SystemCEntryState[], now: Date) {
  const items = page.items.filter(item => !item.entry_ref || !states.some(state =>
    state.entry_ref === item.entry_ref && systemCEntryStateActive(state, now) &&
    (item.entry_revision ? state.entry_revision === item.entry_revision : state.editorial_run_id === item.editorial_run_id)))
  if (items.length === page.items.length) return page
  const result = { ...page, items }
  result.counts = todayPageCounts(result)
  return result
}

/** Local handles are the only identities sent to C; source rows stay available for other matters. */
export function systemCEntryStateInput(states: readonly SystemCEntryState[], handles: Record<number, Source>, now: Date) {
  const counts = { done: 0, hidden: 0, deferred: 0, elapsed: 0, changed_or_unavailable: 0 }
  const limitations: string[] = [], protected_handles = new Set<number>()
  for (const state of states) {
    if (!systemCEntryStateActive(state, now)) { counts.elapsed++; continue }
    const matched = state.source_bindings.map(binding => Object.entries(handles).find(([, source]) =>
      source.ref === binding.ref && systemCEntryIdentity([source]).source_bindings[0]?.revision === binding.revision))
    if (!matched.length || matched.some(value => !value)) { counts.changed_or_unavailable++; continue }
    if (state.action === 'done') counts.done++; else if (state.action === 'hide') counts.hidden++; else counts.deferred++
    const local = matched.map(value => Number(value![0])); local.forEach(handle => protected_handles.add(handle))
    const sources = local.join(', ')
    // Stored editorial titles were already admitted, but never send an old title after its sources disappear.
    const title = state.title.replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b[0-9a-f]{40,64}\b|\bart_[a-z0-9]+\b/gi, '[internal reference]')
    limitations.push(`Owner ${state.action === 'done' ? 'completed' : state.action === 'hide' ? 'hid' : 'deferred'} the matter “${title}” using local source handles ${sources}. Do not re-propose that matter at this unchanged source revision${state.action === 'defer' ? ' before the chosen return time' : ''}. Renaming the same primary-source fact bundle does not reopen it. These source rows remain available for different matters; original editions and owner states remain stored.`)
  }
  limitations.unshift(`Owner entry states: ${counts.done} completed, ${counts.hidden} hidden, ${counts.deferred} currently deferred, ${counts.elapsed} elapsed deferrals, ${counts.changed_or_unavailable} with changed or unavailable source revisions. No owner state is dropped by age; no source row is silently removed.`)
  return { counts, limitations, protected_handles: [...protected_handles] }
}

/** Keep state-controlled cards in the stored layer even when C omits them; expiry must need no model call. */
export function retainSystemCEntryMatters(states: readonly SystemCEntryState[], layer: unknown, handles: Record<number, Source>): SystemCResolvedMatter[] {
  if (!states.length) return []
  const sections = layer && typeof layer === 'object' ? (layer as {sections?:Record<string,{matters?:SystemCResolvedMatter[]}>}).sections : undefined
  const matters = Object.values(sections ?? {}).flatMap(bucket => Array.isArray(bucket?.matters) ? bucket.matters : [])
  return matters.flatMap(matter => {
    const state = states.find(value => value.entry_ref === matter.matter_key &&
      (matter.entry_revision ? value.entry_revision === matter.entry_revision : value.editorial_run_id === matter.editorial_run_id))
    if (!state || !state.source_bindings.length || !state.source_bindings.every(binding =>
      Object.values(handles).some(source => source.ref === binding.ref && systemCEntryIdentity([source]).source_bindings[0]?.revision === binding.revision))) return []
    const primary=JSON.stringify(state.source_bindings.map(binding=>binding.ref).sort())
    const owner_peer_keys=matters.filter(peer=>peer.matter_key!==matter.matter_key&&JSON.stringify([...(peer.primary_refs??peer.items.map(item=>item.ref))].sort())===primary).map(peer=>peer.matter_key)
    return [{...matter,entry_revision:state.entry_revision,source_bindings:state.source_bindings,owner_peer_keys}]
  })
}
