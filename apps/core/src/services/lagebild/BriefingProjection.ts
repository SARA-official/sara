import { collapseTests, isTestMarker, projectCalendarItems } from './semantics'
import { isTestLeadSender } from './testLeadSender'
import type { LagebildPayload, LagebildSection } from './types'
import {localizeBriefingLimitations} from './BriefingScopeLabels'

type Item = Record<string, any>
/** Visibility only; the stored payload and debug access retain the complete test group. */
export function projectBriefingTestData(payload: LagebildPayload, mode: string): LagebildPayload {
  return {...payload,test_data_mode:mode,
    ...(mode==='hidden' ? {test_items:[],hidden_test_count:payload.collapsed_test_count,
      limitations:[...payload.limitations,...(payload.collapsed_test_count ? ['Testdaten sind gemäß Briefing-Einstellung ausgeblendet; sie bleiben in der Briefing-Prüfansicht erhalten.'] : [])]} : {})}
}
/** One canonical saved hint-type/test selection for Briefing and Today. */
export function projectSavedBriefingHints(saved: LagebildPayload, hintTypes: Readonly<Partial<Record<string, boolean>>> = {}): LagebildPayload {
  return {...saved, ...collapseTests([...(saved.items ?? []), ...(saved.test_items ?? [])]
    .filter(item => hintTypes[String(item.type)] !== false), [...saved.limitations])}
}
const refs = (item: Item): string[] => item.source_refs ?? [item.ref]
const title = (value: unknown) => String(value ?? '').normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase()
const marker = (item: Item) => ['holiday','information','calendar_marker'].includes(String(item.hint_meaning))
const instant = (value: unknown) => {
  if (!value) return null
  const date = new Date(String(value))
  return Number.isFinite(date.getTime()) ? date.toISOString() : String(value)
}

/** Presentation grouping only. Every distinct record and its conflicting dates remain available.
 * Neither this key nor the resulting group is an identity verdict for hints or source writes. */
function groupDisplay(items: Item[], kind: 'calendar' | 'task'): Item[] {
  const groups = new Map<string, Item[]>()
  for (const item of items) {
    const key = kind === 'calendar' && item.occurrences ? item.ref : kind === 'calendar'
      ? marker(item) || item.identity_uncertain === true && item.hint_meaning === 'appointment'
        ? JSON.stringify([title(item.title), !!item.is_test, !!item.is_all_day,
            item.is_all_day ? item.start_date : instant(item.start_at), item.is_all_day ? item.end_date : instant(item.end_at)])
        : item.ref
      : JSON.stringify([title(item.title), !!item.is_test, item.status, item.assignee,
          item.person_ref, item.project_ref, item.company_ref, item.hat_ref, item.board_ref, item.initiative_ref])
    const group = groups.get(key) ?? []
    group.push(item)
    groups.set(key, group)
  }
  return [...groups.values()].map(group => group.length === 1 ? group[0] : {
    ...group[0], display_group_kind: `${kind}_records`, display_count: group.length,
    source_refs: [...new Set(group.flatMap(refs))],
    source_variants: group,
    ...(kind === 'calendar'
      ? {calendar_names: [...new Set(group.flatMap(item => item.calendar_names ?? [item.calendar_name]).filter(Boolean))]}
      : {due_dates: [...new Set(group.map(item => item.due_date ?? null))], overdue: group.some(item => item.overdue === true)}),
  })
}

/** Only saved provider/iMIP evidence. Subject language is never a response classifier. */
export function calendarResponseMarker(input: {odata_type?: unknown; meeting_message_type?: unknown; raw_headers?: unknown}): boolean {
  if (input.odata_type === '#microsoft.graph.eventMessageResponse') return true
  if (['meetingAccepted', 'meetingTentativelyAccepted', 'meetingDeclined'].includes(String(input.meeting_message_type))) return true
  return Array.isArray(input.raw_headers) && input.raw_headers.some(header => header && typeof header === 'object' &&
    String(header.name).toLowerCase() === 'content-type' && /text\/calendar\b/i.test(String(header.value)) &&
    /\bmethod\s*=\s*"?REPLY\b/i.test(String(header.value)))
}

/** Gate decisions are exclusions, never an invented needs_reply verdict. */
export function waitingExclusions(lane: Item | null | undefined, calendarResponse = false, semantic?:Item|null, inReplyTo?:unknown): string[] {
  const excluded = new Set<string>()
  if (['drop', 'quarantine'].includes(lane?.gate_decision)) excluded.add(`gate_${lane!.gate_decision}`)
  if (lane?.bulk_band === 'bulk') excluded.add('bulk_band')
  for (const reason of Array.isArray(lane?.reasons) ? lane.reasons : []) {
    if (!reason || reason.value === false) continue
    if (reason.code === 'bulk_band' && reason.value?.band === 'bulk') excluded.add('bulk_band')
    if (['auto_generated', 'transactional_context', 'sender_policy_deny', 'sender_policy_deny_decisive'].includes(reason.code)) excluded.add(reason.code)
  }
  if (calendarResponse) excluded.add('calendar_response')
  // Reuse the persisted Lane-B newsletter marker of THIS message. It already excludes
  // provider-operational mail and replies; a later reply header also vetoes this selection.
  const components=semantic?.components?.route_components
  if(semantic?.semantic_status==='complete' && semantic.semantic_tags?.is_reply!==true && !inReplyTo &&
    Array.isArray(components) && components.some(component=>component?.code==='newsletter_marker'))excluded.add('newsletter_marker')
  return [...excluded]
}

/** Message-ID OR the stored qualification fingerprint establishes copy identity. */
export function deduplicateBriefingMail(items: Item[]): Item[] {
  const groups: Item[][] = []
  for (const item of items) {
    const keys = new Set<string>(item.mail_identity_keys ?? [])
    const matches = groups.filter(group => group.some(other => other.ref === item.ref ||
      (other.mail_identity_keys ?? []).some((key: string) => keys.has(key))))
    if (!matches.length) groups.push([item])
    else {
      const merged = [...matches.flat(), item]
      for (const group of matches) groups.splice(groups.indexOf(group), 1)
      groups.push(merged)
    }
  }
  return groups.map(group => ({...group[0],
    source_refs: [...new Set(group.flatMap(refs))],
    mail_identity_keys: [...new Set(group.flatMap(item => item.mail_identity_keys ?? []))],
    waiting_exclusion_reasons: [...new Set(group.flatMap(item => item.waiting_exclusion_reasons ?? []))],
    is_test: group.some(item => item.is_test === true),
    ...(group.length > 1 ? {source_variants: group} : {}),
  }))
}

/** A canonical thread is an explicitly allowed display unit; unlike subject equality it
 * carries conversation identity. Counts refer to the selected important messages only. */
function groupMailThreads(items: Item[]): Item[] {
  const groups = new Map<string, Item[]>()
  for (const item of items) {
    const key = JSON.stringify([item.thread_ref || item.ref, !!item.is_test])
    const group = groups.get(key) ?? []
    group.push(item)
    groups.set(key, group)
  }
  return [...groups.values()].map(group => {
    if (group.length === 1) return group[0]
    const newest = [...group].sort((a,b) => (Date.parse(String(b.received_at)) || 0) - (Date.parse(String(a.received_at)) || 0))[0]
    return {...newest,display_group_kind:'mail_thread',message_count:group.length,
      message_count_scope:'selected_important_messages',source_variants:group,
      mail_identity_keys:[...new Set(group.flatMap(item => item.mail_identity_keys ?? []))],
      source_refs:[...new Set(group.flatMap(refs))]}
  })
}

/** Cache-first read projection; no database, provider or model work on page reads.
 * Stored raw sections remain intact for existing hint composition and complete source access. */
export function projectBriefingSection(section: LagebildSection, payload: LagebildPayload | null): LagebildPayload | null {
  if (!payload) return null
  const retained = section === 'important_mail' && Array.isArray(payload.excluded_items) ? payload.excluded_items : []
  let items: Item[] = [...payload.items, ...payload.test_items, ...retained].map(item => ({...item,
    is_test: item.is_test === true || isTestMarker(item.title ?? item.subject, item.calendar_name) ||
      isTestLeadSender(String(item.from ?? '')),
  }))
  const extra: Item = {}
  const mode = (payload.briefing_scope as {test_data?:string}|undefined)?.test_data ?? 'collapsed'
  if(payload.saved_hints && typeof payload.saved_hints==='object') {
    const saved=payload.saved_hints as LagebildPayload
    extra.saved_hints=projectBriefingTestData({...saved,limitations:localizeBriefingLimitations(saved.limitations ?? [])},mode)
  }
  if (section === 'calendar') {
    const tests = items.filter(item => item.is_test)
    const projected = projectCalendarItems(items.filter(item => !item.is_test))
    items = [...groupDisplay(projected.items, 'calendar'), ...tests]
    extra.marker_items = groupDisplay(projected.marker_items, 'calendar')
  } else if (section === 'tasks' || section === 'completed') items = groupDisplay(items, 'task')
  else if (section === 'important_mail') {
    items = deduplicateBriefingMail(items)
    // Test fixtures remain reachable in Testdaten even when their stored gate excludes them.
    extra.excluded_items = items.filter(item => !item.is_test && item.waiting_exclusion_reasons?.length)
    items = groupMailThreads(items.filter(item => item.is_test || !item.waiting_exclusion_reasons?.length))
  }
  const projected = collapseTests(items, localizeBriefingLimitations(payload.limitations))
  return projectBriefingTestData({...payload, ...projected, ...extra,
    source_refs: [...new Set([...payload.source_refs, ...items.flatMap(refs)])]},mode)
}
