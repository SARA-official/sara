import {todayDecisionOptionsSchema} from '@sara/contracts'
import type { TodayBriefItem, TodayBriefMark, TodayBriefSourceKind } from '@sara/contracts'
import type { UserNotificationDTO } from '../NotificationService'
import type { OpenTaskHumanQuestion } from '../TaskWaitRecipient'
import { earliestTodayCardDate } from './TodayCardDate'
import { distinctSystemCOptions } from './SystemCGuards'

/** Missing source scalars stay absent; GET owns locale-dependent display times. */
export type TodayEntryShell = Omit<TodayBriefItem, 'kicker' | 'chip' | 'basis' | 'gap'> & {
  kicker?: string
  chip?: TodayBriefItem['chip']
  time_at?: string
  gap?: [question: string, explanation?: string]
  basis: { kind: TodayBriefItem['basis']['kind']; source?: string }
}
export type TodayEntryInput =
  | { kind: 'task_question'; notification: UserNotificationDTO; question?: OpenTaskHumanQuestion }
  | { kind: 'sara_info'; notification: UserNotificationDTO }
  | { kind: 'mail'; source: Record<string, unknown> }
  | { kind: 'overlap'; source: Record<string, unknown> }

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined
const refs = (value: unknown): string[] => Array.isArray(value) ? value.filter((ref): ref is string => typeof ref === 'string') : []
const stamp = (value: unknown): string | undefined => {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : undefined
  return typeof value === 'string' && value && Number.isFinite(Date.parse(value)) ? value : undefined
}
function required(value: unknown, code: string): string {
  if (typeof value !== 'string') throw new Error(code)
  return value
}
/** Split only stored paragraph boundaries; retain every original paragraph and its inner whitespace. */
function paragraphs(value: unknown): string[] {
  if (typeof value !== 'string') return []
  return value.split(/\r?\n[ \t]*\r?\n/).filter(value => value.trim().length > 0)
}
function header(source: Record<string, unknown>, title: string, icon: TodayBriefSourceKind): { mark: TodayBriefMark; kicker?: string } {
  const person = text(source.from_display_name) ?? text(source.person_name) ?? text(source.agent_name)
  const labels = [...new Set([person, text(source.company_name), text(source.calendar_name)].filter((label): label is string => label !== undefined))]
  // A bare mailbox is not a stored person name and cannot establish person initials.
  const words = person && !/^[^\s@]+@[^\s@]+$/.test(person.trim()) ? person.trim().split(/\s+/u) : []
  const initials = words.length ? [words[0], ...(words.length > 1 ? [words.at(-1)!] : [])]
    .map(word => Array.from(word!)[0]).join('').toUpperCase() : null
  const mark: TodayBriefMark = initials && person
    ? { kind: 'initials', text: initials, name: person }
    : { kind: 'icon', source: icon, name: title }
  return { mark, ...(labels.length ? { kicker: labels.join(' · ') } : {}) }
}
function base(input: {
  kind:TodayEntryInput['kind'];ref: string; title: string; section: TodayBriefItem['section']; icon: TodayBriefSourceKind
  source: Record<string, unknown>; sourceRefs: string[]; href?: string; prose: unknown
  basis: TodayEntryShell['basis']; at?: string; cardDateAt?: string | null; question?: string; proposal?: string
}): TodayEntryShell {
  return {entry_kind:input.kind, id: input.ref, ref: input.ref, title: input.title, section: input.section,
    ...header(input.source, input.title, input.icon), source_refs: [...new Set(input.sourceRefs)],
    ...(input.href ? { href: input.href } : {}), paragraphs: paragraphs(input.prose),
    basis: input.basis, actions: [], sources: [], decision_question: null,
    ...(input.at ? { time_at: input.at } : {}), card_date_at: input.cardDateAt ?? null,
    ...(input.question ? { gap: [input.question] } : {}),
    ...(input.proposal ? { proposal: input.proposal } : {}) }
}
function basis(kind: TodayEntryShell['basis']['kind'], source: unknown): TodayEntryShell['basis'] {
  const label = text(source)
  return { kind, ...(label ? { source: label } : {}) }
}

/** Source -> literal prose | basis | identity/time (no new reader, classifier or confirmation stage).
 * task_question: canonical Ask.question, else receipt.body | Ask confirmed, legacy unchecked | receipt + actual task / Ask.created_at
 * sara_info: receipt.body | unchecked (delivery does not verify its claim) | receipt + issued source_ref / receipt.created_at
 * mail: saved preview | classified model judgment is assumption; missing/incomplete qualification unchecked | saved ref / received_at
 * overlap: saved canonical overlap sentence | confirmed when its typed hint carries two source refs | saved hint / actual start_at, if present
 * No source here exposes a documented human-confirmed mail field. Metadata flags named "confirmed"
 * or trust_status="trusted" do not mint human confirmation. Optional proposals copy only a stored
 * source.proposal string; Ask/receipt prose never becomes a synthetic recommendation.
 */
export function projectTodayEntry(input: TodayEntryInput): TodayEntryShell {
  if (input.kind === 'task_question') {
    const { notification, question } = input
    const title = question?.task_title ?? notification.title
    const ref = `notification:${notification.id}`
    const taskId = question?.task_id ?? (notification.entity_type === 'task' ? notification.entity_id : null)
    const agent = question?.agent_name ?? text(notification.metadata.agent_name)
    const prose = question?.question ?? notification.body
    const ask = text(question?.question)
    const distinctQuestion = ask && ask.length <= 300 && ask.trim() !== prose?.trim() ? ask : undefined
    const entry = base({kind:input.kind, ref, title, section: 'know', icon: 'task', source: { agent_name: agent },
      sourceRefs: [ref, ...(taskId ? [`task:${taskId}`] : [])],
      href: taskId ? `/tasks?task=${encodeURIComponent(taskId)}` : notification.href ?? undefined,
      prose,
      basis: basis(question ? 'confirmed' : 'unchecked', question?.task_title ?? notification.title),
      at: stamp(question?.created_at ?? notification.created_at),
      cardDateAt: earliestTodayCardDate(question?.created_at, notification.created_at), question: distinctQuestion })
    return {...entry, item_kinds: ['task']}
  }
  if (input.kind === 'sara_info') {
    const { notification } = input
    const ref = `notification:${notification.id}`, meta = notification.metadata
    const sourceRef = text(meta.source_ref)
    const options = saraInfoOptions(notification)
    const section = todaySaraInfoSection(notification, options)
    const decision = section === 'call'
    const mailboxIssue = notification.entity_type === 'integration_sync_episode' &&
      (notification.severity === 'warning' || notification.severity === 'error') &&
      Array.isArray(meta.item_kinds) && meta.item_kinds.includes('warning') && meta.item_kinds.includes('task')
    return {...base({kind:input.kind, ref, title: notification.title, section, icon: 'receipt',
      source: { from_display_name: meta.from_display_name, person_name: meta.person_name,
        company_name: meta.company_name, calendar_name: meta.calendar_name },
      sourceRefs: [ref, ...(sourceRef ? [sourceRef] : [])], href: notification.href ?? undefined,
      prose: notification.body, basis: basis(mailboxIssue ? 'confirmed' : 'unchecked', meta.source_label), at: stamp(notification.created_at),
      cardDateAt: earliestTodayCardDate(notification.created_at),
      question: meta.needs_decision === true && !decision ? text(meta.decision_question) : undefined }),
      item_kinds: mailboxIssue ? ['warning', 'task'] : [decision ? 'decision' : 'information'],
      decision_question: decision ? text(meta.decision_question) ?? null : null,
      decision_options: decision ? options : []}
  }
  const source = input.source, ref = required(source.ref, 'TODAY_ENTRY_SOURCE_REF_REQUIRED')
  if (input.kind === 'mail') {
    const title = required(source.subject ?? source.title, 'TODAY_ENTRY_TITLE_REQUIRED'), qualification = object(source.qualification)
    const extraction = qualification.extraction_status, error = qualification.error_json
    const hasError = error !== undefined && error !== null
    const incomplete = extraction !== 'complete'
    return base({kind:input.kind, ref, title, section: 'call', icon: 'email', source,
      sourceRefs: [ref, ...refs(source.source_refs)], href: text(source.href), prose: source.preview,
      basis: basis(source.classification_state === 'classified' && !incomplete && !hasError ? 'assumption' : 'unchecked', title),
      at: stamp(source.received_at), cardDateAt: earliestTodayCardDate(source.received_at, source.created_at),
      proposal: text(source.proposal) })
  }
  const title = required(source.title ?? source.sentence, 'TODAY_ENTRY_TITLE_REQUIRED')
  const sourceRefs = refs(source.source_refs)
  return base({kind:input.kind, ref, title, section: 'call', icon: 'event', source, sourceRefs: [ref, ...sourceRefs],
    href: text(source.href), prose: source.sentence,
    basis: basis(source.type === 'overlap' && new Set(sourceRefs).size >= 2 ? 'confirmed' : 'unchecked', title),
    at: stamp(source.start_at), cardDateAt: earliestTodayCardDate(source.created_at), proposal: text(source.proposal) })
}

/** N4: a primary source mail identifies a matter; broad mail lineage is only provenance.
 * Never bridge unrelated entries through overlapping provenance. Every component remains verbatim. */
export function groupTodayMailEntries(items: TodayBriefItem[]): TodayBriefItem[] {
  const mailRefs=(item:TodayBriefItem)=>[...new Set([...(item.source_mail_refs??[]),...(item.source_refs??[])]
    .filter(ref=>/^email_message:[0-9a-f-]{36}$/i.test(ref)).map(ref=>ref.toLowerCase()))]
  const groups:Array<{ref:string|undefined;refs:Set<string>;items:TodayBriefItem[]}>=[],byPrimary=new Map<string,typeof groups[number]>()
  for(const item of items){
    const refs=mailRefs(item)
    const primaryMail=/^email_message:[0-9a-f-]{36}$/i.test(item.ref??'')?item.ref!.toLowerCase():refs.length===1?refs[0]:undefined
    // Multiple cited mails do not establish one topic. Only an identical native object may dedupe.
    const key=primaryMail??(refs.length>1?item.ref:undefined),existing=key?byPrimary.get(key):undefined
    if(existing){existing.items.push(item);for(const ref of refs)existing.refs.add(ref);continue}
    const group={ref:primaryMail??item.ref,refs:new Set(refs),items:[item]}
    groups.push(group);if(key)byPrimary.set(key,group)
  }
  return groups.map(group=>{
    if(group.items.length===1)return group.items[0]!
    const components=group.items.flatMap(item=>item.source_entries??[item]).map(item=>{
      const {source_entries:_entries,display_count:_count,source_mail_refs:_mails,...component}=item as TodayBriefItem
      return component
    })
    const first=group.items[0]!, ref=group.ref??first.id
    const waiting=[...new Set(components.map(item=>item.waiting_since).filter((at):at is string=>typeof at==='string'))]
    const basis:TodayBriefItem['basis']['kind']=components.some(item=>item.basis.kind==='unchecked')?'unchecked':components.some(item=>item.basis.kind==='assumption')?'assumption':'confirmed'
    return {...first,id:ref,ref,source_mail_refs:[...group.refs].sort(),display_count:components.length,source_entries:components,
      source_refs:[...new Set(components.flatMap(item=>[...(item.source_refs??[]),...(item.ref?[item.ref]:[])]))],
      paragraphs:[...new Set(components.flatMap(item=>item.paragraphs))],basis:{kind:basis},...(waiting.length===1?{waiting_since:waiting[0]}:{})}
  })
}

function saraInfoOptions({metadata}: Pick<UserNotificationDTO, 'metadata'>) {
  const parsed = metadata?.needs_decision === true ? todayDecisionOptionsSchema.safeParse(metadata.options) : null
  return parsed?.success && parsed.data ? distinctSystemCOptions(parsed.data) : []
}

/** The call section represents an open choice backed by distinct stored actions. */
export function todaySaraInfoSection(notification: Pick<UserNotificationDTO,'metadata'>, options = saraInfoOptions(notification)):'call'|'know' {
  return options.length >= 2 ? 'call' : 'know'
}

/** Apply the same placement rules to saved inventories created before item_kinds was stored. */
export function projectCurrentTodayEntry(item: TodayBriefItem): TodayBriefItem {
  if (item.item_kinds) return item
  if (item.entry_kind === 'task_question' || item.entry_kind === 'mail' && item.source_refs?.some(ref => ref.startsWith('email_reply_judgment:'))) {
    return {...item, section: 'know', item_kinds: ['task'], decision_question: null, decision_options: []}
  }
  if (item.entry_kind !== 'sara_info') return item
  const options = distinctSystemCOptions(item.decision_options ?? [])
  const decision = options.length >= 2
  return {...item, section: decision ? 'call' : 'know', item_kinds: [decision ? 'decision' : 'information'],
    ...(!decision && item.decision_question && !item.gap ? {gap: [item.decision_question]} : {}),
    decision_question: decision ? item.decision_question : null, decision_options: decision ? options : []}
}
/** A typed mailbox notice identifies its account and the same recipient's bell receipt. */
export function todayMailboxSubject(item: Pick<TodayBriefItem, 'entry_kind' | 'item_kinds' | 'source_refs'>): string | undefined {
  if (item.entry_kind !== 'sara_info' || !item.item_kinds?.includes('warning') || !item.item_kinds.includes('task')) return undefined
  return item.source_refs?.find(ref => ref.startsWith('integration_account:'))
}

export function projectTodaySaraInfo(notification:UserNotificationDTO):TodayBriefItem|null {
  if(notification.metadata?.provenance?.actor==='proactive_scheduler')return null
  const entry=projectTodayEntry({kind:'sara_info',notification})
  if(todayMailboxSubject(entry))return entry
  const metadata=notification.metadata
  const resultId=text(metadata.b_result_id)
  const status=metadata.fact_check==='nicht_belegt'?'unbelegt':metadata.fact_check==='noch_nicht_geprueft'?'nicht_geprueft':undefined
  return {...entry,source_refs:[...new Set([...(entry.source_refs??[]),...(resultId?[`b_result:${resultId}`]:[])])],
    ...(status?{fact_check:{status,source_certainty:null,claim_certainty:null,quotes:[],checked_at:null,server_assignment_not_evidenced:false}}:{}),
    chip:{tone:entry.section==='call'?'you':'info',text:'Info von SARA'}}
}

/** An observed missing reply is not a positive answer requirement. Only a saved judgment is. */
export function projectTodayWaitingMail(source:Record<string,any>):TodayBriefItem|null {
  if(source.reply_judgment?.state!=='required' || typeof source.reply_judgment?.ref!=='string' ||
    !source.reply_judgment.ref.startsWith('email_reply_judgment:') || source.reply_state==='replied_after_confirmed' ||
    (Array.isArray(source.waiting_exclusion_reasons) && source.waiting_exclusion_reasons.length))return null
  const waiting=stamp(source.received_at)
  return {...projectTodayEntry({kind:'mail',source}),section:'know',item_kinds:['task'],chip:{tone:'you',text:'Antwort nötig'},
    source_refs:[...new Set([source.ref,...refs(source.source_refs),source.reply_judgment.ref])],
    ...(waiting?{waiting_since:waiting}:{})}
}
