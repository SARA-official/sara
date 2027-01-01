import { calendarWritableSql } from '../calendarWriteAccess'
import {investigateCalendarSeries,type CalendarSeriesEvidence} from '../calendarSeriesInvestigation'
import {DEFAULT_UI_LOCALE, normalizeBrowserLocale, type UiLocale, type PreparedOperationKind} from '@sara/contracts'
import {projectCurrentCalendarVisibility} from './TodayCalendarVisibility'
import { todayMailboxSubject } from './TodayEntryProjection'
import {projectBriefNotificationStates,type TodayDecisionOrigin} from './TodayNotificationState'
import type { SystemCResolvedMatter } from './SystemCResolve'
import { readSystemCEntryStates, systemCEntryStateInput, retainSystemCEntryMatters, systemCEntryIdentity } from './SystemCEntryState'
import {createHash} from 'node:crypto'
import {todayBriefPageSchema, todayDecisionOptionsSchema, todayItemKindSchema, isValidTimeZone, OBJECT_WIKI_CHAT_READ_OBJECT_TYPES, type ObjectWikiChatReadObjectType, type TodayBriefPage, type TodayCalendarOwnResponseStatus, type TodayEditorialFeedback} from '@sara/contracts'
import {estimateTextTokensConservative} from '../../ai-employees/canonical/runtime/contextBudget'
import {sql, type Kysely} from 'kysely'
import type {TodayEditorialRun} from '@sara/contracts'
import type {Database} from '../../config/database'
import type {LagebildScope} from '../lagebild/types'
import { EmailMessageDetailMessage, EmailRetrievalGatewayService, ProcessingEmailRetrievalGatewayService } from '../retrieval/EmailRetrievalGatewayService'
import {withEmailReferenceReadBatch} from '../retrieval/EmailReferenceReadBatch'
import type {SystemCKnowledgeSubject} from '../read-adapters/KnowledgeAtomicReadGateway'
import {redactSensitiveText} from '../logging/SensitiveLogRedaction'
import { mailboxSourcePredicate, type MailboxUse } from '../MailboxReadAccess'
import {getDatabaseTenantContext} from '../DatabaseTenantContext'
import {markSavedTestObjectTree} from './TestObjectRegistryProjection'
import {isTodayTest} from './TodayTestProjection'
import {localDay,addDay} from '../lagebild/semantics'
import {OwnerStatementService} from '../atomic-units/OwnerStatementService'
import type {MailLabel} from '../atomic-units/EmailInboundGateVerdictReader'
import {readSystemCFeedback} from './SystemCFeedback'
import {calendarAccessibleSql,effectiveCalendarSettings} from '../CalendarOwnerSettings'
import {readCalendarEventContexts,strongestCalendarOwnResponse} from '../CalendarEventContext'
import {readTodayFactChecks} from './TodaySourceProjection'
import {proactiveMailAssessment,readProactiveMailAssessments,type ProactiveMailAssessment,type ProactiveMailProcessing} from '../EmailMessageAssessmentRead'

export type SystemCSourceKind = 'Benachrichtigung'|'Vorbereitetes Blatt'|'Kalender'|'Termin'|'Kalenderserie'|'Today-Info'|'Offene Aufgabe'|'Ungeprüfter Hinweiskandidat'|'B-Ergebnis'|'Original-E-Mail'
interface SystemCMailQualification {
  mail_assessment:Pick<ProactiveMailAssessment,'status'|'important'|'urgent'|'reason'|'needs_decision'|'due_at'>
  precheck_priority:string|null
  lane_d:Pick<NonNullable<ProactiveMailProcessing['deterministic']>,'importance_band'|'urgency_band'>|null
  reply_judgment:{state:unknown;reason:unknown}|null
}
interface SystemCMailOriginLabel {origin_position:number;mail_labels:MailLabel[]}
interface SystemCMailOriginPosition extends SystemCMailOriginLabel {qualification:SystemCMailQualification|null}
export interface SystemCSource {
  source:number; kind:SystemCSourceKind; title:string; at:string|null; summary:string
  summary_truncated?:boolean; decision_only?:true; needs_decision?:boolean; decision_question?:string; options?:Array<{label:string;action_kind:string}>
  urgency?:'normal'|'time_critical'; source_label?:string; subject_label?:string; producer_kind?:'routine'
  related_series?:number[]; compare_series?:number[]
  primary_subject?:number; deadline_at?:string; deadline_time_zone?:string; deadline_uncertain?:'ambiguous'
  item_kinds?:TodayBriefPage['items'][number]['item_kinds']
  subscription?:{subject:number;search_complete:boolean;evidence?:true}; evidence_text?:string; evidence_direction?:'inbound'|'outbound'; evidence_mail_labels?:MailLabel[]
  mail_origins?:SystemCMailOriginPosition[]
  source_body_excerpts?:Array<SystemCMailOriginLabel & {text:string;excerpt_provenance:string;truncated:boolean}>
  origin_titles?:Array<SystemCMailOriginLabel & {sender:string;subject:string;truncated:boolean}>
  current_state?:unknown; fact_check?:{status:string;source_certainty:string|null;statements:Array<{status:string;source_certainty:string|null}>}; context?:Record<string,unknown>
}
interface OverlapFact {
  start:number; end:number; stale:boolean; event_status:string; own_response_status:TodayCalendarOwnResponseStatus|null
  revision?:string
}
export interface SystemCHandle {
  /** The current producer, never sent to the model. Null means the saved question no longer matched. */
  decision_origin?:TodayDecisionOrigin|null
  /** Server-side evidence for the real occurrences, including collapsed appointments. */
  overlap_origins?:Array<OverlapFact & {ref:string}>
  ref:string; href:string|null; kind:SystemCSourceKind|'Wissen'; title:string; at:string|null
  source_refs:string[]; original:Record<string,any>; subject_key?:string; subscription_key?:string
}
export interface SystemCKnowledge {source:number;kind:string;value:unknown;label:string;observed_at:string|null;assessment:unknown;authority_class?:string;
  about_sources:number[];about?:'owner'}
// Model-window fallback for stored/offline inputs without a resolved runtime profile.
export const SYSTEM_C_DEFAULT_PACKET_TOKENS=393216
export interface SystemCPacketBudget {configured:number;model_window:number;effective:number;limitations:string[]}
export interface SystemCInput {
  /** Server-side locale for unsent drafts, outside the model packet. */
  draft_locale?:string;
  /** The self-hosted reader's language for both generation and publication checks. */
  editorial_locale?:UiLocale;
  /** Server-only retained owner-state entries; never serialized into the model packet. */
  owner_retained_matters?:SystemCResolvedMatter[];
  /** Server-side only: the mails this input showed something of. Publishing its answer may still read them. */
  mail_read_refs?:string[];
  packet_budget?:Omit<SystemCPacketBudget,'limitations'>;
  /** Owner configuration frozen with this prompt input, never copied into source data. */
  editorial_settings?:{system_prompt:string;include_sara_persona:boolean;config_revision:number};
  packet:{date:string;snapshot_at:string;time_zone:string;owner_importance_text:string;feedback:unknown[];today_calendar?:{date:string;state:'ready'|'unavailable';events:unknown[]};owner_state_counts?:{done:number;hidden?:number;deferred:number;elapsed:number;changed_or_unavailable:number};
    /** First number of each later addition (`keepSystemCHandles`); server-side order, never sent. */
    additions?:number[];
    sources:SystemCSource[];knowledge:SystemCKnowledge[];conflict_candidates:Array<{event_sources:number[]}>;limitations:string[]}
  today_dirty_version?:string; owner_prompt_prefix?:string; input_hash:string; handle_map:Record<number,SystemCHandle>; test_count:number; omitted_count:number
  /** The numbers follow the previous run (`keepSystemCHandles`); older snapshots were numbered anew each time. */
  stable_handles?:true;
  /** Older snapshots and runs deferred before reading input have no content fingerprint. */
  content_hash?:string;
  estimated_tokens:number; token_counting_strategy:'conservative_estimate'; over_budget:boolean
  /** Per kind: stored sources that existed before any cap; every cap/cut is announced to the model in packet.limitations and stored in the run row. */
  available_counts?:Record<string,number>; caps?:SystemCCap[]
}
export interface SystemCCap {kind:string;included:number;available:number;criterion:string}
/** Measured offline selection (v6, TEILPLAN-SYSTEM-C 'Groesse v3'): the nearest 20 appointments; bounded to today..+14 days. */
export const SYSTEM_C_APPOINTMENT_HORIZON_DAYS=14
export const SYSTEM_C_APPOINTMENT_CAP=20
/** Calendar-list context measured in the same v6 packet; colours are not model input. */
export const SYSTEM_C_CALENDAR_CAP=20
/** Budget trim never cuts appointments below this many (nearest ones stay). */
const APPOINTMENT_TRIM_FLOOR=10
export interface AppointmentSelection {
  rows:Record<string,any>[];available:number;criterion:string;all_refs:Set<string>
  calendar_state?:string
  overlapFacts?:Map<string,OverlapFact>
}
export interface CalendarSelection {rows:Record<string,any>[];available:number;criterion:string}
export interface BResultSelection {enabled:boolean;rows:Record<string,any>[];available:number;withheld:number;limitations?:string[]}
export const SYSTEM_C_B_RESULT_RETAINED_STATES=['neu','eingeordnet','angezeigt','an_A_uebergeben'] as const
/** The handoff is not completion; a known elapsed deadline is display context, never an age cutoff. */
export function systemCBResultCurrentState(row:Record<string,any>,source:Record<string,any>,now:Date) {
  const due=sourceDeadline(source.due_date), zone=isValidTimeZone(source.deadline_time_zone)?source.deadline_time_zone:'Europe/Vienna'
  const passed=due&&(due.length===10 ? due<localDay(now,zone) : Date.parse(due)<=now.getTime())
  return {b_result_state:row.state,handed_to_a:row.state==='an_A_uebergeben',source_status:source.status??'unknown',
    deadline_status:due?passed?'passed':'upcoming':'unknown',...(due?{due_date:due}:{})}
}

const startMs=(row:Record<string,any>):number=>row.start_at?Date.parse(row.start_at):row.start_date?Date.parse(`${String(row.start_date).slice(0,10)}T00:00:00Z`):NaN
const endMs=(row:Record<string,any>):number=>row.end_at?Date.parse(row.end_at):row.end_date?Date.parse(`${String(row.end_date).slice(0,10)}T00:00:00Z`):NaN
/** True when the appointment overlaps today..today+horizon (events still running from before today stay in). */
export function appointmentInWindow(row:Record<string,any>,day:string,timeZone:string,throughDay=addDay(day,SYSTEM_C_APPOINTMENT_HORIZON_DAYS)):boolean {
  try{
    const first=row.start_date?String(row.start_date).slice(0,10):row.start_at?localDay(row.start_at,timeZone):null
    if(!first)return false
    const timedEnd=row.end_at&&new Date(row.end_at)>new Date(row.start_at)?localDay(new Date(new Date(row.end_at).getTime()-1),timeZone):first
    const last=row.end_date?String(row.end_date).slice(0,10):timedEnd
    return first<=throughDay&&last>=day
  }catch{return false}
}
const selfDeclined=(row:Record<string,any>):boolean=>Array.isArray(row.participants)&&row.participants.some((p:any)=>
  p&&typeof p==='object'&&(p.self===true||p.is_self===true)&&String(p.responseStatus??p.response_status??p.status?.response??'').toLowerCase()==='declined')
const appointmentResponse=(row:Record<string,any>):TodayCalendarOwnResponseStatus|null=>
  row.own_response_status===undefined?(selfDeclined(row)?'declined':null):row.own_response_status
const appointmentRefs=(row:Record<string,any>):string[]=>
  [row.ref??row.id,...strings(row.source_refs)].filter((ref):ref is string=>typeof ref==='string')
const appointmentId=(ref:string):string|null=>
  /^calendar_event:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref)?ref.slice('calendar_event:'.length):null
/** Bound the calendar input and use the canonical owner response across copies. */
export function selectSystemCAppointments(events:Array<Record<string,any>>,day:string,timeZone:string,isTest:(row:Record<string,any>)=>boolean=()=>false):AppointmentSelection {
  const to=addDay(day,SYSTEM_C_APPOINTMENT_HORIZON_DAYS)
  let outside=0,declinedCount=0,duplicates=0,tests=0
  const windowed:Array<Record<string,any>>=[]
  for(const row of events){
    if(isTest(row)){tests++;continue}
    if(!appointmentInWindow(row,day,timeZone)){outside++;continue}
    if(row.status==='cancelled'){declinedCount++;continue}
    windowed.push(row)
  }
  windowed.sort((a,b)=>(startMs(a)||0)-(startMs(b)||0)||(Number(b.calendar_weight)||0)-(Number(a.calendar_weight)||0)||String(a.ref).localeCompare(String(b.ref),'en'))
  const seen=new Map<string,Array<Record<string,any>>>(),groups:Array<Array<Record<string,any>>>=[]
  for(const row of windowed){
    const keys=row.occurrences?[row.ref]:[row.ical_uid?`u:${row.ical_uid}|${startMs(row)}`:null,`t:${String(row.title??'').normalize('NFC').trim().toLowerCase()}|${startMs(row)}|${endMs(row)}`].filter((k):k is string=>!!k)
    const group=keys.map(key=>seen.get(key)).find(Boolean)??[]
    if(!group.length)groups.push(group)
    group.push(row)
    for(const key of keys)seen.set(key,group)
  }
  const kept=groups.flatMap(group=>{
    const own=strongestCalendarOwnResponse(group.map(appointmentResponse))
    if(own==='declined'){declinedCount+=group.length;return []}
    duplicates+=group.length-1
    const active=group.filter(row=>appointmentResponse(row)!=='declined')
    const preferred=own==='needsAction'?active.find(row=>appointmentResponse(row)==='needsAction'):active[0]
    if(!preferred)return []
    const names=[...new Set(active.flatMap(row=>[...strings(row.calendar_names),row.calendar_name]
      .filter((name):name is string=>typeof name==='string'&&!!name)))]
    return [{...preferred,own_response_status:own,...(names.length>1?{calendar_names:names}:{})}]
  })
  const rows=kept.slice(0,SYSTEM_C_APPOINTMENT_CAP),beyond=kept.length-rows.length
  const criterion=`${outside} outside today..+${SYSTEM_C_APPOINTMENT_HORIZON_DAYS} days (${day}..${to}, events still running included), ${declinedCount} declined or cancelled by the owner, ${duplicates} copies of an included appointment merged (same title and time on another calendar or series copy), ${beyond} beyond the nearest ${SYSTEM_C_APPOINTMENT_CAP} (nearest first)${tests?`, ${tests} registered test objects excluded`:''}`
  // Keep the scoped response for an already cited overlap even when the occurrence is
  // declined or collapsed in the display. This never adds it to the appointment inventory.
  const overlapFacts=new Map(windowed.map(row=>[row.ref,{
    start:startMs(row),end:endMs(row),stale:row.overlap_time_stale===true,
    event_status:String(row.status??'unknown'),own_response_status:appointmentResponse(row),
    // Only the two rows used by an actual hint need a revision. The packet
    // receives their status and response only, never this server-side field.
    get revision(){
      return createHash('sha256').update(systemCStableJson([row.source,row.source_account_id,row.calendar_container_id,
        row.series_master_id,row.original_start_time,row.ical_uid,row.participants,row.attendees,row.organizer,
        row.organizer_key,row.source_etag,row.writable,row.visible,row.supported_operations])).digest('hex')
    },
  }] as const))
  return {rows,available:events.length,criterion,all_refs:new Set(events.flatMap(appointmentRefs)),overlapFacts}
}
const object=(v:unknown):Record<string,any>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,any>:{}
const strings=(v:unknown):string[]=>Array.isArray(v)?v.filter((x):x is string=>typeof x==='string'):[]
/** Stable object encoding also preserves every array element. */
export function systemCStableJson(value:unknown):string {
  return JSON.stringify(value,(_key,v)=>v&&typeof v==='object'&&!Array.isArray(v)&&!(v instanceof Date)
    ?Object.fromEntries(Object.keys(v).sort().map(key=>[key,v[key]])):v)
}
const sourceSectionLabels:Record<SystemCSourceKind,string>={
  'Benachrichtigung':'Benachrichtigungen','Vorbereitetes Blatt':'Vorbereitete Blätter',
  'Kalender':'Kalender','Termin':'Termine','Kalenderserie':'Kalenderserien','Today-Info':'Today-Infos','Offene Aufgabe':'Offene Aufgaben',
  'Ungeprüfter Hinweiskandidat':'Ungeprüfte Hinweiskandidaten','B-Ergebnis':'B-Ergebnisse','Original-E-Mail':'Original-E-Mails',
}

/**
 * The provider reuses the part of a request that stands at its front and is the same as last time. So
 * what stays stands in front: these kinds are kept as they were sent, and what came later follows in
 * sections of its own. The few short-lived entries, and the state of this edition, stand behind them.
 */
const lastingKinds=['Vorbereitetes Blatt','Original-E-Mail','Kalender','Wissen','Offene Aufgabe','B-Ergebnis'] as const satisfies ReadonlyArray<SystemCSourceKind|'Wissen'>
const packetOrder:readonly string[]=[...lastingKinds,...['Benachrichtigung','Today-Info','Ungeprüfter Hinweiskandidat','Termin','Kalenderserie'] as const satisfies ReadonlyArray<SystemCSourceKind>]
/** So many later additions are sent as sections of their own before everything is put together anew. */
const MAX_ADDITIONS=100

const markdownInline=(text:string)=>text.replace(/\r/g,'\\r').replace(/\n/g,'\\n')
  .replace(/\u2028/g,'\\u2028').replace(/\u2029/g,'\\u2029')

const systemCTextLine=/\r\n|[\r\n\u2028\u2029]/
const isoTimestamp=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/

function systemCModelTime(date:string,timeZone:string) {
  const clock=new Intl.DateTimeFormat('sv-SE',{
    timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23',
  })
  return (value:string):string=>{
    if(!isoTimestamp.test(value))return value
    const instant=Date.parse(value)
    if(!Number.isFinite(instant))return value
    const local=clock.format(instant)
    const year=local.slice(0,4)
    const dayMonth=`${local.slice(8,10)}.${local.slice(5,7)}.`
    return `${dayMonth}${year===date.slice(0,4)?'':year} ${local.slice(-5)}`
  }
}

const fieldInline=(text:string)=>markdownInline(text.replace(/[\\;()]/g,'\\$&'))

/** Record boundaries keep nested keys and list-item associations readable. */
function markdownValue(value:unknown,modelTime:(value:string)=>string,nested=false):string {
  if(value==null||value==='')return ''
  if(Array.isArray(value)){
    const simple=value.every(item=>item==null||typeof item!=='object')
    return value.flatMap(item=>{
      const text=markdownValue(item,modelTime,true)
      if(!text)return []
      if(Array.isArray(item))return [`(${text})`]
      return [simple&&typeof item==='string'?text.replaceAll(',','\\,'):text]
    }).join(simple?', ':'; ')
  }
  if(typeof value==='object'){
    const fields=Object.entries(value).flatMap(([key,item])=>{
      const text=markdownValue(item,modelTime,true)
      return text?[`${fieldInline(key)}: ${text}`]:[]
    }).join('; ')
    return fields&&nested?`(${fields})`:fields
  }
  if(typeof value==='boolean')return value?'ja':'nein'
  if(typeof value!=='string')return String(value)
  const text=modelTime(value)
  return nested?fieldInline(text):text
}

/** Source prose can contain Markdown, including headings that resemble packet handles. */
function markdownFields(fields:Record<string,unknown>,modelTime:(value:string)=>string):string {
  return Object.entries(fields).flatMap(([key,value])=>{
    const text=markdownValue(value,modelTime)
    if(!text)return []
    if(!systemCTextLine.test(text)&&!/^\s*[\[{]/.test(text))return [`${markdownInline(key)}: ${text}`]
    return [`${markdownInline(key)}:\n> ${text.replace(/\r\n|[\r\n\u2028\u2029]/g,'$&> ')}`]
  }).join('\n')
}

// Match rendered field bodies, including quoted continuations. Source and alias declarations stay in place.
const sourceFieldLine=/^(> |(?!#|Art: |Eigene Quelle )[^:\r\n\u2028\u2029]+: )([^\r\n\u2028\u2029]+)/gm
const sourceFieldReference=/^see \[Baustein ([A-Z](?:\d+-)?\d+)\]$/

/** `scope` names the section: its building blocks depend on nothing outside of it. */
function reuseSystemCSourceFields(section:string,scope:string,firstId:number) {
  const counts=new Map<string,number>()
  const reserved=new Set<string>()
  for(const [,,value] of section.matchAll(sourceFieldLine)){
    const literal=sourceFieldReference.exec(value)
    if(literal)reserved.add(literal[1])
    counts.set(value,(counts.get(value)??0)+1)
  }
  const references=new Map<string,string>()
  const blocks:string[]=[]
  let id=firstId
  for(const [value,count] of counts){
    if(count<2)continue
    while(reserved.has(`${scope}${id}`))id++
    const handle=`[Baustein ${scope}${id}]`
    const reference=`see ${handle}`
    const block=`- ${handle} ${value}`
    // Include the complete definition and every use when deciding whether reuse makes the text smaller.
    if(count*reference.length+block.length+1>=count*value.length)continue
    references.set(value,reference)
    blocks.push(block)
    id++
  }
  return {blocks,section:section.replace(sourceFieldLine,(_line,prefix,value)=>prefix+(references.get(value)??value))}
}

const normalizeSystemCProse=(text:string)=>text.toLowerCase().replace(/\p{P}/gu,'').replace(/\s+/gu,' ').trim()
const normalizeSystemCTextLine=(line:string)=>line.replace(/\s+/gu,' ').trim()

function systemCTextBank(sources:SystemCSource[]) {
  const firstSourceByLine=new Map<string,number>()
  const bank=new Map<string,number>()
  for(const source of sources){
    const texts=[source.summary,source.evidence_text,...(source.source_body_excerpts??[]).map(({text})=>text)]
    for(const text of texts){
      for(const line of text?.split(systemCTextLine)??[]){
        const key=normalizeSystemCTextLine(line)
        if(key.length<40||bank.has(key))continue
        const first=firstSourceByLine.get(key)
        if(first===undefined)firstSourceByLine.set(key,source.source)
        else if(first!==source.source)bank.set(key,bank.size+1)
      }
    }
  }
  return bank
}

/** Which earlier source already says the same. The later one names it, so the earlier text never changes. */
function systemCSharedSources(sources:SystemCSource[]) {
  const preparedByTitle=new Map<string,SystemCSource>()
  for(const source of sources){
    if(source.kind!=='Vorbereitetes Blatt')continue
    const title=normalizeSystemCProse(source.title)
    if(!preparedByTitle.has(title))preparedByTitle.set(title,source)
  }
  const sourceByText=new Map<string,SystemCSource>()
  const shared=new Map<number,SystemCSource>()
  for(const source of sources){
    const title=normalizeSystemCProse(source.title)
    const sheet=source.kind==='Benachrichtigung'?preparedByTitle.get(title):undefined
    if(sheet){
      shared.set(source.source,shared.get(sheet.source)??sheet)
      continue
    }
    const key=systemCStableJson([title,normalizeSystemCProse(source.summary),normalizeSystemCProse(source.evidence_text??'')])
    const earlier=sourceByText.get(key)
    if(earlier)shared.set(source.source,earlier)
    else sourceByText.set(key,source)
  }
  return shared
}

function systemCKnowledgeTextKey(value:unknown):string {
  if(typeof value==='string')return systemCStableJson(['text',normalizeSystemCProse(value)])
  const wrapped=object(value)
  if(wrapped.type==='string'&&typeof wrapped.value==='string')
    return systemCStableJson({...wrapped,value:normalizeSystemCProse(wrapped.value)})
  return systemCStableJson(value)
}

const knowledgeDefaults={authority_class:'source_explicit',confirmation_state:'system_confirmed',support_state:'supported'}

function markdownKnowledgeValue(value:unknown,modelTime:(value:string)=>string):string {
  const typed=object(value)
  if(typed.type==='string'&&typeof typed.value==='string'&&Object.keys(typed).length===2)return fieldInline(modelTime(typed.value))
  const text=markdownValue(value,modelTime,true)
  return text?`value: ${text}`:''
}

function markdownKnowledgeDetails(assertion:SystemCKnowledge,modelTime:(value:string)=>string):string[] {
  const {source:_source,kind:_kind,label:_label,value:_value,authority_class,observed_at,about,about_sources,assessment,...additional}=assertion
  const assessmentFields=assessment&&typeof assessment==='object'&&!Array.isArray(assessment)
    ?Object.fromEntries(Object.entries(assessment).filter(([key,value])=>
      (key!=='confirmation_state'||value!==knowledgeDefaults.confirmation_state)&&
      (key!=='support_state'||value!==knowledgeDefaults.support_state)))
    :assessment
  const fields={authority_class:authority_class===knowledgeDefaults.authority_class?undefined:authority_class,about,...additional}
  const observation=markdownValue(observed_at,modelTime,true)
  const details=Object.entries(fields).flatMap(([key,value])=>{
    const text=markdownValue(value,modelTime,true)
    return text?[`${key}: ${text}`]:[]
  })
  const assessmentText=markdownValue(assessmentFields,modelTime)
  const subjectHandles=about_sources.length?`betrifft ${about_sources.map(handle=>`[${handle}]`).join(', ')}`:''
  return [observation,...details,assessmentText?`(${assessmentText})`:'',subjectHandles].filter(Boolean)
}

/** Markdown over the admitted packet only. Owner priorities are sent in the system message. */
export function systemCPacketForModel({
  owner_importance_text:_ownerImportance,sources:admitted,knowledge,limitations,additions=[],...context
}:SystemCInput['packet']):string {
  const modelTime=systemCModelTime(context.date,context.time_zone)
  const lasting=new Set<string>(lastingKinds)
  const addition=(kind:string,handle:number)=>lasting.has(kind)?additions.filter(start=>start<=handle).length:additions.length+1
  const parts=new Map<string,{kind:string;later:number;sources:SystemCSource[];knowledge:SystemCKnowledge[]}>()
  const part=(kind:string,handle:number)=>{
    const later=addition(kind,handle),key=systemCStableJson([kind,later])
    const found=parts.get(key)??{kind,later,sources:[],knowledge:[]}
    parts.set(key,found);return found
  }
  for(const source of admitted)part(source.kind,source.source).sources.push(source)
  for(const assertion of knowledge)part('Wissen',assertion.source).knowledge.push(assertion)
  if(!knowledge.length)part('Wissen',0)
  const ordered=[...parts.values()].sort((a,b)=>a.later-b.later||packetPlace(a.kind)-packetPlace(b.kind))
  const admittedHandles=new Set(admitted.map(({source})=>source))
  const sharedSources=systemCSharedSources(ordered.flatMap(({sources})=>sources))
  const firstAssertions=new Map<string,{source:number;text:string}>()
  const sections:string[]=[]
  for(const {kind:sectionKind,later,sources,knowledge:assertions} of ordered){
    if(sectionKind==='Wissen'){sections.push(knowledgeSection(assertions,firstAssertions,modelTime));continue}
    const {kind}=sources[0],letter=String.fromCharCode(65+packetPlace(kind))
    const scope=lasting.has(kind)&&later?`${letter}${later}-`:letter
    const bank=systemCTextBank(sources)
    const renderText=(text:string)=>bank.size===0?text:text.replace(/[^\r\n\u2028\u2029]+/g,line=>{
      const id=bank.get(normalizeSystemCTextLine(line))
      return id===undefined?line:`[Baustein ${scope}${id}]`
    })
    const blocks=sources.map(({source,kind:_kind,title,at,summary,evidence_text,source_body_excerpts,...fields})=>{
      const {primary_subject}=fields
      const time=at?markdownInline(modelTime(at)):''
      const label=markdownInline(title)
      const shared=sharedSources.get(source)
      const summaryKey=normalizeSystemCProse(summary)
      const body=markdownFields({...fields,
        ...(shared?{[`Text aus [${source}]`]:normalizeSystemCProse(shared.summary).includes(summaryKey)||summaryKey===normalizeSystemCProse(title)
          ?undefined:renderText(summary)}:{summary:renderText(summary)}),
        evidence_text:evidence_text===undefined||shared&&normalizeSystemCProse(evidence_text)===normalizeSystemCProse(shared.evidence_text??'')
          ?undefined:renderText(evidence_text),
        source_body_excerpts:source_body_excerpts?.map(excerpt=>({...excerpt,text:renderText(excerpt.text)})),
      },modelTime)
      const related=primary_subject!==undefined&&primary_subject!==source&&admittedHandles.has(primary_subject)
      const wordingOnly=kind==='Kalenderserie'||kind==='Termin'||fields.context?.overlap_state
      const head=shared?`Eigene Quelle [${source}] (${wordingOnly?'gleicher Wortlaut':'gleicher Gegenstand'} wie [${shared.source}]): Art: ${kind}${time?`, ${time}`:''}`
        :related?`Eigene Quelle [${source}] (gleicher Gegenstand): Art: ${kind}${time?`, ${time}`:''}\ntitle: ${label}`
        :`### [${source}] ${label}\nArt: ${kind}${time?` · at: ${time}`:''}`
      return body?`${head}\n${body}`:head
    })
    const reused=reuseSystemCSourceFields(`## ${sourceSectionLabels[kind]} (${kind})\n\n${blocks.join('\n\n')}`,scope,bank.size+1)
    const textBlocks=[...[...bank].map(([line,id])=>`- [Baustein ${scope}${id}] ${line}`),...reused.blocks]
    sections.push([reused.section,...(textBlocks.length?[`### Wiederkehrende Textbausteine\n${textBlocks.join('\n')}`]:[])].join('\n\n'))
  }
  sections.push(`# Today input\n${markdownFields(context,modelTime)}`)
  sections.push(['## limitations',...limitations.map(limit=>`- ${markdownInline(limit)}`)].join('\n'))
  return sections.join('\n\n')
}

const packetPlace=(kind:string)=>{const index=packetOrder.indexOf(kind);return index<0?packetOrder.length:index}

/** One line per assertion in the given order; a heading whenever kind or label changes. */
function knowledgeSection(knowledge:SystemCKnowledge[],first:Map<string,{source:number;text:string}>,modelTime:(value:string)=>string):string {
  const lines=['## Wissen',...(first.size?[]:[
    `Ohne Angabe gilt: ${Object.entries(knowledgeDefaults).map(([field,value])=>`${field}: ${value}`).join('; ')}.`])]
  let heading=''
  for(const assertion of knowledge){
    const {source,kind,label,value}=assertion
    const group=`### ${markdownInline(kind)} · ${markdownInline(label)}`
    if(group!==heading)lines.push(heading=group)
    const key=systemCKnowledgeTextKey(value),text=markdownKnowledgeValue(value,modelTime)
    const details=markdownKnowledgeDetails(assertion,modelTime),shared=first.get(key)
    if(!shared)first.set(key,{source,text})
    else if(shared.text!==text)details.push(`wording: ${text}`)
    lines.push([`- [${source}]`,shared?`gleich [${shared.source}]`:text,details.length?`(${details.join('; ')})`:''].filter(Boolean).join(' '))
  }
  return lines.join('\n')
}

/** The numbers a run gave its entries, as its stored input keeps them. */
export interface SystemCKnownHandles {additions:number[];entries:Array<{handle:number;kind:string;ref:string}>}

/**
 * Same entry, same number and same place as in the last run the model saw; what is new gets the next
 * numbers and stands behind what was sent before. Nothing is added or left out. The input
 * hashes are taken before, over the plain order: the same content stays the same whatever its numbers.
 */
export function keepSystemCHandles(input:SystemCInput,previous:SystemCKnownHandles|null):SystemCInput {
  const known=previous&&previous.additions.length<MAX_ADDITIONS?previous.entries:[]
  const identity=(entry:{kind:string;ref:string})=>systemCStableJson([entry.kind,entry.ref])
  const before=new Map(known.map(entry=>[identity(entry),entry.handle]))
  const groups=new Map<string,number>()
  const knowledgeGroup=new Map(input.packet.knowledge.map(({source,kind,label})=>{
    const key=systemCStableJson([kind,label])
    if(!groups.has(key))groups.set(key,groups.size)
    return [source,groups.get(key)!] as const
  }))
  const entries=Object.entries(input.handle_map).map(([handle,entry])=>({handle:Number(handle),entry}))
    // Sources first, as `buildSystemCInput` counts them; knowledge of one kind and label together.
    .sort((a,b)=>Number(a.entry.kind==='Wissen')-Number(b.entry.kind==='Wissen')||(knowledgeGroup.get(a.handle)??0)-(knowledgeGroup.get(b.handle)??0)||a.handle-b.handle)
  const highest=known.reduce((value,entry)=>Math.max(value,entry.handle),0)
  let next=highest
  const numbers=new Map<number,number>()
  for(const {handle,entry} of entries)numbers.set(handle,before.get(identity(entry))??++next)
  const renumber=(handle:number)=>numbers.get(handle)??handle
  const additions=known.length?[...previous!.additions.filter(start=>start<=highest),...(next>highest?[highest+1]:[])]:[]
  // One matter or subscription is named by the lowest number of its members.
  const lowest=(of:(source:SystemCSource)=>number|undefined)=>{
    const result=new Map<number,number>()
    for(const source of input.packet.sources){
      const group=of(source)
      if(group!==undefined)result.set(group,Math.min(result.get(group)??Infinity,renumber(source.source)))
    }
    return result
  }
  const subjects=lowest(source=>source.primary_subject),subscriptions=lowest(source=>source.subscription?.subject)
  const {packet}=input
  return {...input,stable_handles:true,
    handle_map:Object.fromEntries(entries.map(({handle,entry})=>[renumber(handle),entry])),
    packet:{...packet,additions,
      feedback:packet.feedback.map(row=>typeof object(row).handle==='number'?{...object(row),handle:renumber(object(row).handle)}:row),
      sources:packet.sources.map(source=>({...source,source:renumber(source.source),
        ...(source.related_series?{related_series:source.related_series.map(renumber)}:{}),
        ...(source.compare_series?{compare_series:source.compare_series.map(renumber)}:{}),
        ...(source.primary_subject===undefined?{}:{primary_subject:subjects.get(source.primary_subject)}),
        ...(source.subscription?{subscription:{...source.subscription,subject:subscriptions.get(source.subscription.subject)!}}:{}),
      })).sort((a,b)=>packetPlace(a.kind)-packetPlace(b.kind)||a.source-b.source),
      knowledge:packet.knowledge.map(assertion=>({...assertion,source:renumber(assertion.source),
        about_sources:assertion.about_sources.map(renumber).sort((a,b)=>a-b)})).sort((a,b)=>a.source-b.source),
      conflict_candidates:packet.conflict_candidates.map(pair=>({...pair,event_sources:pair.event_sources.map(renumber)})),
      limitations:packet.limitations.map(text=>text.replace(/\bsource (\d+)\b/g,(_match,handle)=>`source ${renumber(Number(handle))}`)),
    }}
}
const machine=/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\bart_[a-z0-9]{10,}\b|\b[0-9a-f]{40,64}\b/gi
/** IDs remain in handle_map; free-text identifiers are explicitly redacted from the model view. */
function modelText(value:unknown):string {return String(value??'').replace(machine,'[internal reference]')}
function modelValue(value:any):any {
  return Array.isArray(value)?value.map(modelValue):value&&typeof value==='object'
    ?Object.fromEntries(Object.entries(value).filter(([key])=>!/(?:^id$|_id$|_ref$|_refs$|hash|cursor|token)/.test(key)).map(([key,v])=>[key,modelValue(v)]))
    :typeof value==='string'?modelText(value):value
}
// A cited target remains one concrete admitted record, even on a report with many sources.
export function systemCOperationTarget(handle:SystemCHandle,kind:PreparedOperationKind):string|undefined {
  const {ref,source_refs,original}=handle
  const exact=(prefixes:readonly string[])=>{
    const matches=(value:string)=>prefixes.includes(value.split(':')[0]!)&&/^[a-z_]+:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)
    if(matches(ref))return ref
    const linked=[...new Set(source_refs.filter(matches))]
    return linked.length===1?linked[0]:undefined
  }
  if(handle.kind==='Wissen')return undefined
  // Creation is anchored to the cited source itself. The canonical source reader
  // checks that anchor on preparation, never a different object's linked ID.
  if(kind==='task_create')return ref
  if(kind==='routine_enabled'||kind==='routine_delete')return exact(['routine','automation_run'])
  if((handle.kind==='Kalenderserie'||handle.kind==='Termin')&&(kind.startsWith('calendar_')||kind==='email_draft'))
    return original.supported_operations?.includes(kind)&&appointmentId(ref)?ref:undefined
  if(kind==='email_draft')return exact(['email_message'])
  if(kind.startsWith('calendar_'))return undefined
  return handle.kind==='Offene Aufgabe'?exact(['task']):undefined
}

interface Candidate {kind:SystemCSourceKind;row:Record<string,any>;ref:string;title:string;at:string|null;summary:string;href:string|null;source_refs:string[]}

export const SYSTEM_C_MAIL_BODY_EXCERPT_CHARS=1500
interface SystemCMailBody {text:string|null;chars:number;source:string;mail_labels:MailLabel[]}
/** Exact stored references only, including the existing sara.info mail provenance. */
export function systemCMailRefs(row:Record<string,any>):string[] {
  return [...new Set([row.ref,row.id,row.source_ref,...strings(row.source_refs),...strings(row.source_mail_refs)]
    .flatMap(ref=>{const match=typeof ref==='string'&&/^(?:sara\.info:)?email_message:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.exec(ref)
      return match?[`email_message:${match[1].toLowerCase()}`]:[]}))]
}

interface SystemCMailOrigin {sender:string;subject:string;mail_labels:MailLabel[];qualification:SystemCMailQualification|null}
export const SYSTEM_C_ORIGIN_SENDER_CHARS=120
export const SYSTEM_C_ORIGIN_SUBJECT_CHARS=240
interface PaymentSource {ref:string;deadline_at:string|null}
const paymentPattern=/^sara\.info:payment:[a-f0-9]{64}$/
function paymentRef(kind:SystemCSourceKind|'Wissen',row:Record<string,any>,refs:readonly string[]) {
  if(typeof row.source_ref==='string'&&paymentPattern.test(row.source_ref))return row.source_ref as string
  if(kind!=='Today-Info')return undefined
  const keys=[...new Set(refs.filter(ref=>paymentPattern.test(ref)))]
  return keys.length===1?keys[0]:undefined
}
interface SubscriptionBinding {key:string;complete:boolean}
interface SubscriptionEvidence {
  bySource:Map<string,SubscriptionBinding>
  originals:Array<Record<string,unknown>>
}
const subscriptionCue=/\b(?:subscriptions?|subscribing|renewals?|renew(?:al|s|ed)?|auto[- ]?renew(?:al)?|opt[- ]out|abonnement\w*|abos?|abo[- ]|verlänger\w*|kuendig\w*|kündig\w*|cancell?ation)\b/iu

function nativeSubject(candidate:Candidate):string {
  const {row,ref,kind}=candidate
  if(row.entry_kind==='task_question'||kind==='Termin')return ref
  const mailbox=todayMailboxSubject(row as TodayBriefPage['items'][number])
  if(mailbox)return mailbox
  if(kind==='B-Ergebnis'){
    const exact=/^(email_message|task|calendar_event|notification):/
    if(typeof row.source_ref==='string'&&exact.test(row.source_ref))return row.source_ref
    const subjects=strings(row.admitted_subject_refs).filter(subject=>exact.test(subject))
    if(subjects.length===1)return subjects[0]
  }
  const report=kind==='Today-Info' ? candidate.source_refs.find(ref=>ref.startsWith('b_result:')) : undefined
  if(report)return report
  const origins=systemCMailRefs(row)
  return origins.length===1 ? origins[0] : ref
}

function sourceDeadline(value:unknown):string|undefined {
  const text=value instanceof Date&&Number.isFinite(value.getTime()) ? value.toISOString() : value
  if(typeof text!=='string')return undefined
  const day=/^\d{4}-\d{2}-\d{2}$/.test(text)
  if(!day&&!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/i.test(text))return undefined
  const parsed=Date.parse(text)
  if(!Number.isFinite(parsed))return undefined
  return day ? new Date(parsed).toISOString().slice(0,10)===text?text:undefined : text
}

interface SubscriptionReference { kind:'contract'|'order'; value:string; predecessor:boolean }
interface SubscriptionOriginal {
  ref:string; message:EmailMessageDetailMessage; text:string; complete:boolean
  anchors:Map<string,SubscriptionReference>; ambiguous:boolean
}
const commerceReference=/\b(?<predecessor>(?:previous|prior|original|replaced|preceding|vorherig\p{L}*|bisherig\p{L}*|ursprünglich\p{L}*|ersetzt\p{L}*)\s+)?(?<label>(?:(?:subscription|contract|order|purchase)\s+(?:id|number|no\.?|reference)|(?:subscription|contract|order)\s*(?=#)|vertrags(?:nummer|[- ]?nr\.?)|abonnement(?:nummer|[- ]?nr\.?)|abo[- ]?(?:nummer|nr\.?|id)|bestell(?:nummer|[- ]?nr\.?)|referenz(?:nummer|[- ]?nr\.?)|reference\s*(?:number|no\.?|(?=#))))\s*[:#]?\s*(?<value>[\p{L}\p{N}]+(?:[-_/.][\p{L}\p{N}]+)*)/giu
const contractLabel=/^(?:subscription|contract|vertrag|abonnement|abo)/i
const exactMailReference=/^email_message:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

function subscriptionAnchors(message:EmailMessageDetailMessage,body:string) {
  const anchors=new Map<string,SubscriptionReference>()
  // A commerce reference is local to its issuing domain. A sender or product name alone grants no relation.
  const domain=(address:unknown)=>typeof address==='string'?/^[^@]+@([^@<> ]+)$/u.exec(address.trim())?.[1]?.toLowerCase():undefined
  const recipients=[...new Set((Array.isArray(message.to_addrs)?message.to_addrs:[])
    .flatMap(recipient=>domain(typeof recipient==='string'?recipient:object(recipient).email)??[]))]
  const issuer=message.direction==='inbound'?domain(message.from_email_norm)
    :message.direction==='outbound'&&recipients.length===1?recipients[0]:undefined
  const add=(authority:string,kind:SubscriptionReference['kind'],value:string,predecessor:boolean)=>{
    if(!/\p{N}/u.test(value))return
    const key=JSON.stringify([authority,kind,value.normalize('NFKC').toLowerCase()])
    const previous=anchors.get(key)
    anchors.set(key,{kind,value,predecessor:previous ? previous.predecessor&&predecessor : predecessor})
  }
  if(issuer)for(const match of (message.subject+'\n'+body).matchAll(commerceReference)){
    const {label,value,predecessor}=match.groups!
    add(issuer,contractLabel.test(label)?'contract':'order',value,Boolean(predecessor))
  }
  for(const link of message.source_links??[]){
    const url=new URL(link.url)
    for(const [name,value] of url.searchParams){
      if(/^(?:subscription(?:id|number|itemrunningno)|contract(?:id|number))$/i.test(name.replace(/[_-]/g,'')))
        add(url.hostname,'contract',value,false)
    }
  }
  // An aggregate with multiple unrelated references of the same kind cannot bridge their evidence sets.
  let ambiguous=false
  for(const kind of ['order','contract'] as const){
    const sameKind=[...anchors].filter(([,reference])=>reference.kind===kind&&!reference.predecessor)
    if(sameKind.length>1)ambiguous=true
  }
  return {anchors:ambiguous?new Map<string,SubscriptionReference>():anchors,ambiguous}
}

function subscriptionModelText(value:string) {
  return modelText(redactSensitiveText(value))
    .replace(/https?:\/\/[^\s<>"']+/giu,'[link in original]')
    .replace(/(\b(?:activation (?:key|code)|licen[cs]e key|aktivierungs(?:schlüssel|code)|lizenzschlüssel|password|passwort)\s*[:=]\s*)(?:[^\s<>"']+)/giu,'$1[redacted]')
}

async function readSubscriptionOriginal(gateway:EmailRetrievalGatewayService,scope:LagebildScope,ref:string):Promise<SubscriptionOriginal|null> {
  let message:EmailMessageDetailMessage|null=null, cursor:string|undefined
  const pages:string[]=[]
  try{
    do{
      const detail=await gateway.messageDetail({...scope,messageRef:ref,continuationToken:cursor})
      const next=detail.message
      if(!next)return null
      message??=next
      if(next.body_source==='none'||next.body_source==='snippet')break
      if(next.body_preview)pages.push(next.body_preview)
      if(!next.has_more_body&&!next.body_truncated){
        const body=pages.join('')
        const text=subscriptionModelText(message.subject+'\n'+body)
        return {ref,message,text,complete:true,...subscriptionAnchors(message,body)}
      }
      if(!detail.continuation_token||detail.continuation_token===cursor)break
      cursor=detail.continuation_token
    }while(cursor)
  }catch{ /* Partial message generations are never combined into a proof. */ }
  return message ? {ref,message,text:subscriptionModelText(message.subject),complete:false,...subscriptionAnchors(message,'')} : null
}

export async function searchSubscriptionReference(gateway:Pick<EmailRetrievalGatewayService,'questionRanking'>,scope:LagebildScope,term:string) {
  try{
    const found=await gateway.questionRanking({tenantId:scope.tenantId,userId:scope.userId,question:term,queryTerms:[term]})
    // Without a searchable term the mail search orders by closeness. Such mails are no hits of a reference.
    if(found.text_search)return {refs:new Set(found.records.map(row=>String(row.ref))),complete:found.readable}
  }catch{ /* Keep the admitted originals and disclose that the related search did not finish. */ }
  return {refs:new Set<string>(),complete:false}
}

async function readSubscriptionPredecessors(gateway:EmailRetrievalGatewayService,scope:LagebildScope,threadRef:string) {
  try{
    const thread=await gateway.threadConversation({...scope,threadRef})
    if(thread.selected_thread_ref!==threadRef)return null
    return new Map(thread.records.map(row=>{
      const headers=Array.isArray(row.headers)?row.headers:[]
      const slots=[headers[3],...(Array.isArray(headers[4])?headers[4]:[])]
      return [row.ref,{refs:new Set(slots.flatMap(value=>{
        const predecessor=typeof value==='number'?thread.records[value-1]:undefined
        return predecessor?[predecessor.ref]:[]
      })),complete:!slots.includes('?')}]
    }))
  }catch{return null}
}

function hasMailOriginTitles(handle:SystemCHandle):boolean {
  return handle.kind==='Vorbereitetes Blatt'||(handle.kind==='Benachrichtigung'&&
    [handle.ref,...handle.source_refs,handle.original.artifact_ref].some(ref=>typeof ref==='string'&&/^(artifact|artifact_revision|artifact_instance):/.test(ref)))
}

/**
 * The same pair can be reported by a card and a hint. Count their original references
 * before display grouping. A missing chart never establishes a personal conflict.
 */
function describeSystemCOverlaps(sources:SystemCSource[],catalogue:SystemCInput['handle_map'],selection?:AppointmentSelection) {
  type Interval={start_at:string;end_at:string;occurrences:Map<string,number>;pairs:Set<string>;messages:Set<number>}
  const intervals=new Map<string,Interval>()
  const reports:Array<{source:SystemCSource;interval:Interval;pair:string[]}>=[]
  for(const source of sources){
    const entry=catalogue[source.source],row=entry.original
    if(row.entry_kind!=='overlap'&&row.type!=='overlap')continue
    const pair=[...new Set(entry.source_refs.filter(ref=>appointmentId(ref)))].sort()
    const facts=pair.flatMap(ref=>{
      const fact=selection?.overlapFacts?.get(ref)
      return fact?[{ref,...fact}]:[]
    })
    if(pair.length===2&&facts.length===2)entry.overlap_origins=facts
    const state=row.overlap_state??'unavailable'
    const context=source.context={...source.context,overlap_state:state,
      calendar_state:selection?.calendar_state??(selection?'ready':'unavailable'),interval_evidence:'missing'}
    if(context.calendar_state!=='ready'||state==='stale'||pair.length!==2||facts.length!==2)continue
    if(facts.some(item=>item.stale)){context.interval_evidence='stale';continue}
    const start=Math.max(...facts.map(item=>item.start)),end=Math.min(...facts.map(item=>item.end))
    if(!Number.isFinite(start)||!Number.isFinite(end))continue
    if(start>=end){context.interval_evidence='no_current_overlap';continue}
    const start_at=new Date(start).toISOString(),end_at=new Date(end).toISOString()
    const key=systemCStableJson([start_at,end_at])
    const interval=intervals.get(key)??{start_at,end_at,occurrences:new Map(),pairs:new Set<string>(),messages:new Set<number>()}
    intervals.set(key,interval)
    for(const ref of pair)if(!interval.occurrences.has(ref))interval.occurrences.set(ref,interval.occurrences.size+1)
    interval.pairs.add(systemCStableJson(pair))
    interval.messages.add(source.source)
    context.interval_evidence='referenced_calendar_rows'
    reports.push({source,interval,pair})
  }
  for(const {source,interval,pair} of reports){
    const {start_at,end_at,occurrences,pairs,messages}=interval
    source.context={...source.context,overlap_interval:{start_at,end_at,distinct_occurrence_rows:occurrences.size,
      distinct_pairs:pairs.size,reporting_sources:messages.size,this_pair:pair.map(ref=>{
        const {event_status,own_response_status}=selection!.overlapFacts!.get(ref)!
        return {interval_row:occurrences.get(ref),event_status,own_response_status}
      })}}
  }
}

/** Pure builder over already admitted/registry-marked stored facts. No live source or provider reads. */
export function buildSystemCInput(input:{page:TodayBriefPage;decision_origins?:ReadonlyMap<string,TodayDecisionOrigin>;knowledge?:Array<Record<string,any>>;
  date:string;snapshot_at:string;time_zone:string;owner_importance_text?:string;limitations?:string[];feedback?:TodayEditorialFeedback[];owner_state_counts?:SystemCInput['packet']['owner_state_counts'];owner_state_handles?:number[];
  isTest:(row:Record<string,any>)=>boolean;max_tokens?:number; additional_sources?:Array<{kind:SystemCSourceKind;row:Record<string,any>}>;
  appointment_selection?:AppointmentSelection;calendar_selection?:CalendarSelection;b_results?:BResultSelection;mail_bodies?:Map<string,SystemCMailBody>;mail_origins?:Map<string,SystemCMailOrigin>;payment_sources?:Map<string,PaymentSource[]>;subscription_evidence?:SubscriptionEvidence}):SystemCInput {
  const candidates:Candidate[]=[],limitations=[...(input.limitations??[])];let test_count=0
  const todayCalendarReady=input.page.day.coverage?.from_day===input.date
  const visibleToday=input.page.day.events.filter(row=>!input.isTest(row))
  const visibleTodayRefs=new Set(visibleToday.flatMap(row=>[row.id,...(row.source_refs??[])]))
  let hiddenTodayAppointments=0
  const add=(kind:SystemCSourceKind,value:unknown)=>{
    const row=object(value)
    if(input.isTest(row)){test_count++;return}
    if(kind==='Termin'){
      const visible=appointmentRefs(row).some(ref=>visibleTodayRefs.has(ref))
      if(todayCalendarReady&&appointmentInWindow(row,input.date,input.time_zone,input.date)&&!visible){hiddenTodayAppointments++;return}
      if(row.status==='cancelled'||appointmentResponse(row)==='declined'&&!visible)return
    }
    const ref=row.ref??row.artifact_ref??row.id
    if(typeof ref!=='string'||!ref){limitations.push(`Source without stored identity excluded (${kind}).`);return}
    const title=String(row.title??row.label??row.sentence??'')
    const rawSummary=String(row.summary??row.text??row.sentence??row.paragraphs?.join('\n')??row.meta??'')
    const refs=strings(row.source_refs), payment=paymentRef(kind,row,refs)
    const linked=payment ? input.payment_sources?.get(payment)??[] : []
    const atValue=row.at??row.time_at??row.created_at??row.start_at??null
    candidates.push({kind,row,ref,title,at:atValue instanceof Date?atValue.toISOString():atValue,
      summary:rawSummary,href:typeof row.href==='string'?row.href:null,source_refs:[...new Set([...refs,...linked.map(source=>source.ref)])]})
  }
  let expandedInfoGroups=0
  for(const row of input.page.items){
    // Display grouping is not notice identity: expiry needs the exact receipt and its own issue time.
    const entries=row.source_entries?.length&&row.source_entries.some(entry=>entry.entry_kind==='sara_info')?row.source_entries:[row]
    if(entries.length===1&&entries[0]===row){add(row.entry_kind==='sara_info'?'Today-Info':'Benachrichtigung',row);continue}
    expandedInfoGroups++
    for(const entry of entries)add(entry.entry_kind==='sara_info'?'Today-Info':'Benachrichtigung',entry)
  }
  if(expandedInfoGroups)limitations.push(`${expandedInfoGroups} display groups expanded into their original notice/source entries for C; every immutable notice keeps its own issue timestamp and exact archive target. No source text omitted.`)
  for(const row of input.page.prepared??[]){add('Vorbereitetes Blatt',row);for(const older of row.older)add('Vorbereitetes Blatt',older)}
  // The canonical Today day view is authoritative, including visible response states. Later inventory copies dedupe by source identity.
  for(const row of input.page.day.events)add('Termin',row)
  for(const row of input.page.atHand.tasks.items)add('Offene Aufgabe',row)
  for(const row of input.page.hints??[])add('Ungeprüfter Hinweiskandidat',row)
  for(const extra of input.additional_sources??[])add(extra.kind,extra.row)
  for(const original of input.subscription_evidence?.originals??[])add('Original-E-Mail',original)
  const bRows=input.b_results?.enabled===true?input.b_results.rows.filter(row=>(SYSTEM_C_B_RESULT_RETAINED_STATES as readonly string[]).includes(row.state)):[]
  for(const row of bRows)add('B-Ergebnis',{
    ...row,ref:`b_result:${row.id}`,summary:row.original_sentence,at:row.created_at,
    decision_options:row.options,source_refs:[...new Set([row.source_ref,...(row.admitted_subject_refs??[`${row.subject_object_type}:${row.subject_object_id}`]),...(row.admitted_source_refs??[])])],
  })
  candidates.sort((a,b)=>a.kind.localeCompare(b.kind,'en')||String(a.at??'').localeCompare(String(b.at??''),'en')||a.ref.localeCompare(b.ref,'en'))
  const unique=[...new Map(candidates.map(c=>[`${c.kind}:${c.ref}`,c])).values()]
  const handle_map:Record<number,SystemCHandle>={},handles=new Map<string,number>()
  const subjectKeys=new Map(unique.map(candidate=>[candidate.ref,paymentRef(candidate.kind,candidate.row,candidate.source_refs)
    ??input.subscription_evidence?.bySource.get(candidate.ref)?.key??nativeSubject(candidate)]))
  const subscriptionKeys=new Map<string,SubscriptionBinding>()
  for(const binding of input.subscription_evidence?.bySource.values()??[]){
    const prior=subscriptionKeys.get(binding.key)
    subscriptionKeys.set(binding.key,{key:binding.key,complete:binding.complete&&(prior?.complete??true)})
  }
  const subjectHandles=new Map<string,number>(),subscriptionHandles=new Map<string,number>()
  for(const [index,candidate] of unique.entries()){
    const key=subjectKeys.get(candidate.ref)!, canonical=subjectKeys.get(key)??key
    subjectKeys.set(candidate.ref,canonical)
    if(!subjectHandles.has(canonical))subjectHandles.set(canonical,index+1)
    const subscription=input.subscription_evidence?.bySource.get(candidate.ref)??subscriptionKeys.get(canonical)
    if(subscription&&!subscriptionHandles.has(subscription.key))subscriptionHandles.set(subscription.key,index+1)
  }
  let summaryCount=0,redactedCount=0
  const sources=unique.map((c,index):SystemCSource=>{
    const source=index+1;handles.set(c.ref,source)
    const subject_key=subjectKeys.get(c.ref)!, primary_subject=subjectHandles.get(subject_key)!
    const subscription=input.subscription_evidence?.bySource.get(c.ref)??subscriptionKeys.get(subject_key)
    const evidence=c.kind==='Original-E-Mail'
    const itemKinds=todayItemKindSchema.array().safeParse(c.row.item_kinds)
    const invitation=c.kind==='Termin'&&appointmentResponse(c.row)==='needsAction'
    const event=c.kind==='Termin'||c.kind==='Kalenderserie'?appointmentId(c.ref):null
    const checkedQuestion=input.decision_origins&&c.kind==='Today-Info'&&c.row.entry_kind==='sara_info'&&c.row.decision_options?.length
    handle_map[source]={...(checkedQuestion?{decision_origin:input.decision_origins!.get(c.ref)??null}:{}),ref:c.ref,href:c.href??(event?`/calendar?event=${encodeURIComponent(event)}`:null),
      kind:c.kind,title:c.title,at:c.at,source_refs:c.source_refs,original:c.row,subject_key,
      ...(subscription?{subscription_key:subscription.key}:{})}
    const summary=modelText(c.summary)
    const summaryTruncated=summary.length>400&&!['B-Ergebnis','Today-Info','Vorbereitetes Blatt','Kalenderserie'].includes(c.kind)
    if(summaryTruncated)summaryCount++
    const title=modelText(c.title);if(title!==c.title||summary!==c.summary||c.kind==='B-Ergebnis'&&(modelText(c.row.source_label)!==c.row.source_label||modelText(c.row.subject_label)!==c.row.subject_label))redactedCount++
    const parsedOptions=todayDecisionOptionsSchema.safeParse(c.row.decision_options)
    const options=!invitation&&handle_map[source].decision_origin!==null&&c.row.needs_decision!==false&&parsedOptions.success ? parsedOptions.data : null
    // Number the stored originals before any unreadable origin or missing excerpt is skipped.
    const mailRefs=systemCMailRefs({...c.row,source_refs:c.source_refs})
    const payment=paymentRef(c.kind,c.row,c.source_refs)
    const exactDates=payment ? [...new Set((input.payment_sources?.get(payment)??[])
      .flatMap(row=>row.deadline_at?[row.deadline_at]:[]))] : []
    const deadline_at=sourceDeadline(c.row.deadline_at??c.row.due_at??c.row.due_date??c.row.current_state?.due_date
      ??(exactDates.length===1?exactDates[0]:undefined))
    const zone=c.row.deadline_time_zone
    const mail_origins=mailRefs.flatMap((ref,index)=>{
      const origin=input.mail_origins?.get(ref)
      return origin?[{origin_position:index+1,mail_labels:origin.mail_labels,qualification:modelValue(origin.qualification)}]:[]
    })
    const source_body_excerpts=mailRefs.flatMap((ref,index)=>{
      const mail=input.mail_bodies?.get(ref);if(!mail)return [] // not classified as authority/delivery
      if(!mail.text?.trim()){
        limitations.push(`Authority/delivery mail body missing or unreadable for source ${source}; no body excerpt supplied.`);return []
      }
      const body=modelText(mail.text),text=Array.from(body).slice(0,SYSTEM_C_MAIL_BODY_EXCERPT_CHARS).join('')
      const chars=Array.from(text).length,truncated=mail.chars>Array.from(mail.text).length||Array.from(body).length>SYSTEM_C_MAIL_BODY_EXCERPT_CHARS
      if(body!==mail.text)limitations.push(`Internal references in authority/delivery mail source ${source} redacted in the prompt input.`)
      if(truncated)limitations.push(`Authority/delivery mail body excerpt for source ${source} cut to ${chars} of ${mail.chars} characters; full original remains available through the owner-scoped mail reader.`)
      return [{origin_position:index+1,mail_labels:mail.mail_labels,text,excerpt_provenance:`Original authority/delivery email body (${mail.source}), not a prepared report; ${chars} prompt characters after internal-reference redaction.`,truncated}]
    })
    const originRefs=hasMailOriginTitles(handle_map[source])?mailRefs:[]
    const origin_titles=originRefs.flatMap((ref,index)=>{
      const origin=input.mail_origins?.get(ref)
      if(!origin){limitations.push(`Original-mail title missing or unreadable for source ${source}; no sender or subject inferred.`);return []}
      const sender=modelText(origin.sender),subject=modelText(origin.subject)
      const shortSender=Array.from(sender).slice(0,SYSTEM_C_ORIGIN_SENDER_CHARS).join(''),shortSubject=Array.from(subject).slice(0,SYSTEM_C_ORIGIN_SUBJECT_CHARS).join('')
      const truncated=shortSender!==sender||shortSubject!==subject
      if(truncated)limitations.push(`Original-mail title for source ${source} shortened: sender ${Array.from(shortSender).length} of ${Array.from(sender).length}, subject ${Array.from(shortSubject).length} of ${Array.from(subject).length} characters; complete headers remain in the owner-scoped mail reader.`)
      if(sender!==origin.sender||subject!==origin.subject)limitations.push(`Internal references in original-mail title for source ${source} redacted from the prompt input.`)
      if(!origin.sender||!origin.subject)limitations.push(`Original-mail title for source ${source} has ${!origin.sender?'unknown sender':''}${!origin.sender&&!origin.subject?' and ':''}${!origin.subject?'missing subject':''}; not inferred.`)
      return [{origin_position:index+1,mail_labels:origin.mail_labels,sender:shortSender,subject:shortSubject,truncated}]
    })
    if(originRefs.length)limitations.push(`${origin_titles.length} of ${originRefs.length} original-mail titles included for source ${source}; sender and subject only, no body; missing or unreadable origins withheld, complete originals remain in the owner-scoped mail reader.`)
    return {source,kind:c.kind,title,at:c.at,primary_subject,
      ...(itemKinds.success?{item_kinds:itemKinds.data}:{}),
      ...(deadline_at?{deadline_at,...(isValidTimeZone(zone)?{deadline_time_zone:zone}:{})}
        :exactDates.length>1?{deadline_uncertain:'ambiguous' as const}:{}),
      ...(subscription?{subscription:{subject:subscriptionHandles.get(subscription.key)!,search_complete:subscriptionKeys.get(subscription.key)!.complete,...(evidence?{evidence:true as const}:{})}}:{}),
      ...(evidence?{evidence_text:String(c.row.evidence_text??''),evidence_mail_labels:c.row.mail_labels,
        ...(c.row.direction?{evidence_direction:c.row.direction}:{})}:{}),
      ...(mail_origins.length?{mail_origins}:{}),...(origin_titles.length?{origin_titles}:{}),...(source_body_excerpts.length?{source_body_excerpts}:{}),
      summary:summaryTruncated?summary.slice(0,400):summary,...(summaryTruncated?{summary_truncated:true}:{}),
      ...(c.kind==='B-Ergebnis'?{urgency:c.row.urgency,source_label:modelText(c.row.source_label),subject_label:modelText(c.row.subject_label)}:{}),
      ...(c.kind==='B-Ergebnis'&&c.row.producer_kind==='routine'?{producer_kind:'routine' as const}:{}),
      ...(invitation?{decision_only:true as const,needs_decision:true,decision_question:'Möchtest du die Einladung annehmen oder ablehnen?'}:{
        ...(typeof c.row.needs_decision==='boolean'?{needs_decision:c.row.needs_decision}
          :options?.length||c.row.entry_kind==='task_question'?{needs_decision:true}:{}),
        ...(c.row.decision_question?{decision_question:modelText(c.row.decision_question)}:{}),
      }),
      ...(options?{options:options.map((x:any)=>({label:modelText(x.label),action_kind:String(x.action_kind)}))}:{}),
      ...(c.row.current_state!==undefined?{current_state:modelValue(c.row.current_state)}:{}),
      ...(c.kind==='B-Ergebnis'&&c.row.fact_check?{fact_check:c.row.fact_check}:{}),
      context:modelValue({...Object.fromEntries(['section','source','calendar_name','calendar_description','calendar_weight','calendar_names','participants',
        'hint_meaning','start_at','end_at','start_date','end_date','is_all_day','status','own_response_status','updated_at',
        'account_label','owner','provider','writable','visible'].filter(key=>c.row[key]!==undefined).map(key=>[key,c.row[key]])),
        ...(c.kind==='Termin'&&c.row.series_master_id?{recurring:true}:{}),
        ...(c.kind==='Termin'&&c.row.supported_operations?{supported_operations:c.row.supported_operations}:{}),
        ...(c.kind==='Kalenderserie'?{supported_operations:c.row.supported_operations,
          recommended_draft:c.row.recommended_draft?.reason_code,prepared_removal:c.row.candidate?.reason_code}:{}),
        ...(systemCOperationTarget(handle_map[source],'routine_enabled')?{routine_target:true}:{}),
        ...(c.kind!=='Kalenderserie'&&systemCOperationTarget(handle_map[source],'email_draft')?{mail_target:true}:{})})}
  })
  // A displayed_at receipt is written only with a successful C placement. Keep
  // handles server-side for source revalidation/retention, not in another prompt.
  const displayed=bRows.filter(row=>row.displayed_at!=null)
  const displayedIds=new Set(displayed.map(row=>String(row.id)))
  const displayedSources=new Set(displayed.map(row=>String(row.source_ref)))
  const routineIds=new Set(unique.filter(candidate=>candidate.kind==='B-Ergebnis'&&candidate.row.producer_kind==='routine').map(candidate=>String(candidate.row.id)))
  const repeatHandles=new Set(unique.flatMap((candidate,index)=>{
    const repeat=candidate.kind==='B-Ergebnis'?displayedIds.has(String(candidate.row.id))
      : ['Benachrichtigung','Vorbereitetes Blatt','Today-Info'].includes(candidate.kind) &&
        (displayedSources.has(candidate.ref)&&/^(artifact_revision|workplanner_run|agent_session_run):/.test(candidate.ref)
          || displayedIds.has(String(candidate.row.b_result_id??candidate.row.metadata?.b_result_id??''))
          || candidate.kind==='Benachrichtigung'&&routineIds.has(String(candidate.row.metadata?.b_result_id??'')))
    return repeat?[index+1]:[]
  }))
  const repeatedB=sources.filter(row=>row.kind==='B-Ergebnis'&&repeatHandles.has(row.source)).length
  const repeatedDerived=sources.filter(row=>row.kind!=='B-Ergebnis'&&repeatHandles.has(row.source)&&
    !(row.kind==='Benachrichtigung'&&routineIds.has(String(unique[row.source-1]?.row.metadata?.b_result_id??''))&&
      !displayedIds.has(String(unique[row.source-1]?.row.metadata?.b_result_id??'')))).length
  for(let index=sources.length-1;index>=0;index--)if(repeatHandles.has(sources[index].source))sources.splice(index,1)
  if(repeatedDerived)limitations.push(`${repeatedDerived} exact derived sources of already placed B results not repeated in this prompt; existing unchanged Today entries are retained server-side, original results remain in the owner ledger.`)
  const sourceNumbersByRef=new Map<string,number[]>()
  for(const {source} of sources){
    const {ref,source_refs}=handle_map[source]
    for(const reference of new Set([ref,...source_refs])){
      const numbers=sourceNumbersByRef.get(reference)
      if(numbers)numbers.push(source)
      else sourceNumbersByRef.set(reference,[source])
    }
  }
  const knowledge:SystemCKnowledge[]=[]
  for(const row of [...(input.knowledge??[])].sort((a,b)=>String(a.ref??a.id??'').localeCompare(String(b.ref??b.id??''),'en'))){
    if(input.isTest(row)){test_count++;continue}
    const ref=String(row.ref??row.id??'');if(!ref){limitations.push('Knowledge without stored identity excluded.');continue}
    const source=Object.keys(handle_map).length+1
    handle_map[source]={ref,href:null,kind:'Wissen',title:String(row.label??row.title??row.unit_type??'Wissen'),at:row.observed_at??null,source_refs:strings(row.source_refs),original:row}
    const subjectRef=typeof row.subject_ref==='string'?row.subject_ref:undefined
    // Canonical knowledge reader already returns display values; replace all typed identity fields recursively.
    knowledge.push({source,kind:String(row.unit_type??row.kind??'assertion'),value:modelValue(row.value??row),
      label:modelText(row.label??row.title??row.label_key??''),observed_at:row.observed_at??null,
      assessment:modelValue({...object(row.assessment),...Object.fromEntries(['status','support_state','confirmation_state','valid_from','valid_until','qualifiers'].filter(key=>row[key]!==undefined&&row[key]!==null).map(key=>[key,key==='qualifiers'?object(row[key]).fields??row[key]:row[key]]))}),
      about_sources:subjectRef?sourceNumbersByRef.get(subjectRef)??[]:[],
      ...(subjectRef?.startsWith('user:')?{about:'owner' as const}:{}),
      ...(row.authority_class?{authority_class:String(row.authority_class)}:{})})
  }
  // Only citable series handles cross the prompt boundary. A historic question can point
  // to a different occurrence than the current representative of that same master.
  const seriesByOccurrence=new Map<string,number>(),organizers=new Map<string,number>()
  for(const source of sources)if(source.kind==='Kalenderserie'){
    const row=handle_map[source.source].original as CalendarSeriesEvidence
    for(const ref of row.occurrence_refs)seriesByOccurrence.set(ref,source.source)
    if(row.organizer_key){
      if(!organizers.has(row.organizer_key))organizers.set(row.organizer_key,organizers.size+1)
      source.context={...source.context,organizer_group:organizers.get(row.organizer_key)}
    }
  }
  if(seriesByOccurrence.size)for(const source of sources){
    const handle=handle_map[source.source]
    if(source.kind==='Kalenderserie'){
      const row=handle.original as CalendarSeriesEvidence
      const compare=row.candidate?.retained_refs??row.recommended_draft?.retained_refs
      if(compare)source.compare_series=compare.flatMap(ref=>seriesByOccurrence.get(ref)??[])
    }else{
      const related=[...new Set([handle.ref,...handle.source_refs].flatMap(ref=>seriesByOccurrence.get(ref)??[]))]
      if(related.length)source.related_series=related
    }
  }
  describeSystemCOverlaps(sources,handle_map,input.appointment_selection)
  const invitationHandles=new Set(sources.filter(source=>source.decision_only).map(source=>source.source))
  const seenConflicts=new Set<string>()
  const conflict_candidates=(input.page.items.flatMap(row=>row.conflicts??[])).flatMap(conflict=>{
    const refs=(conflict.events??[]).map(event=>handles.get(event.ref)).filter((h):h is number=>h!==undefined&&!invitationHandles.has(h)&&sources.some(source=>source.source===h))
    const event_sources=[...new Set(refs)]
    const key=[...event_sources].sort((a,b)=>a-b).join(',')
    if(event_sources.length<2||seenConflicts.has(key))return []
    seenConflicts.add(key)
    return [{event_sources}]
  })
  if(summaryCount)limitations.push(`${summaryCount} source summaries shortened to 400 characters; full source text retained in the Core snapshot and raw Today.`)
  if(redactedCount)limitations.push(`${redactedCount} sources contain internal references redacted from the model view.`)
  if(hiddenTodayAppointments)limitations.push(`${hiddenTodayAppointments} appointments excluded from today's C inventory because they are not visible in the canonical Today day view; full calendar remains readable at /calendar.`)
  const today_calendar={date:input.date,state:todayCalendarReady?'ready' as const:'unavailable' as const,
    events:todayCalendarReady?visibleToday.map(row=>({title:modelText(row.label),start_min:row.start_min??row.start,end_min:row.end_min??row.end,
      all_day:row.all_day,own_response_status:row.own_response_status??null,
      ...(row.occurrences ? {occurrences:row.occurrences.count,first_start:row.occurrences.first,last_start:row.occurrences.last,
        interval_ms:row.occurrences.step_ms,duration_ms:row.occurrences.duration_ms}:{} )})):[]}
  const packet={today_calendar,...(input.owner_state_counts?{owner_state_counts:input.owner_state_counts}:{}),date:input.date,snapshot_at:input.snapshot_at,time_zone:input.time_zone,owner_importance_text:input.owner_importance_text??'',feedback:(input.feedback??[]).map(value=>modelValue(value)),sources,knowledge,conflict_candidates,limitations}
  // Reuse the runtime estimator; report its strategy explicitly, never call this a native count.
  const size=()=>estimateTextTokensConservative(systemCPacketForModel(packet))
  const max=input.max_tokens??SYSTEM_C_DEFAULT_PACKET_TOKENS,reserve=600;let omitted_count=0 // reserve: room for the cap announcements added after the cuts
  const available_counts:Record<string,number>={}
  for(const c of unique)available_counts[c.kind]=(available_counts[c.kind]??0)+1
  const capNotes=new Map<string,string[]>()
  if(input.b_results?.enabled===true){
    available_counts['B-Ergebnis']=input.b_results.available
    const included=sources.filter(source=>source.kind==='B-Ergebnis').length
    capNotes.set('B-Ergebnis',[...(input.b_results.limitations??[]),`${input.b_results.withheld} withheld by current source/subject admission, ${bRows.length-unique.filter(row=>row.kind==='B-Ergebnis').length} registered tests excluded, ${repeatedB} already placed B results not repeated in the model prompt (unchanged entries retained server-side; originals remain in the owner ledger), ${input.b_results.rows.length-bRows.length} terminal rows excluded; retain nonterminal states without age cutoff, A handoff is nonterminal, known passed deadlines stay labelled passed; complete B original sentences, no result-count cutoff; oversized packets are deferred, originals retained in the owner B store`])
  }
  if(input.knowledge){
    available_counts.Wissen=input.knowledge.length
    capNotes.set('Wissen',['all admitted unique assertions, no knowledge count or age cutoff; canonical source/owner admission remains authoritative, withheld assertions are reported separately; lifecycle and validity stay explicit; if the complete packet exceeds the estimated-token budget the model call is deferred'])
  }
  const ownerImportanceCount=packet.owner_importance_text?1:0
  available_counts['Owner-Priorität']=ownerImportanceCount
  capNotes.set('Owner-Priorität',[ownerImportanceCount
    ?`${packet.owner_importance_text.length} original UTF-16 characters supplied in full from the canonical owner statement (also in Wissen); no truncation; the complete packet budget still applies; prompt reset never changes the canonical statement`
    :'no current canonical owner_importance_text statement; other admitted owner knowledge is counted separately'])
  const selected=input.appointment_selection
  if(selected){
    // Appointments the stored day view contributed beyond the calendar inventory stay counted as available.
    available_counts.Termin=selected.available+Math.max(0,(available_counts.Termin??0)-selected.rows.length)
    if(selected.available>selected.rows.length)capNotes.set('Termin',[selected.criterion])
  }
  if(input.calendar_selection){
    available_counts.Kalender=input.calendar_selection.available
    capNotes.set('Kalender',[input.calendar_selection.criterion])
  }
  const feedbackHandles=new Set([...packet.feedback.map(row=>row.handle),...(input.owner_state_handles??[])])
  const removePacketSource=(index:number)=>{
    const [removed]=sources.splice(index,1)
    const {ref,source_refs}=handle_map[removed.source]
    // Units sharing a subject share this list, so packet sizing also sees the removed link.
    for(const reference of new Set([ref,...source_refs])){
      const numbers=sourceNumbersByRef.get(reference)!
      numbers.splice(numbers.indexOf(removed.source),1)
    }
  }
  // Fixed cut order, only while still over budget: 1) completed notifications, oldest first; 2) appointments, furthest first (nearest 10 stay).
  let cutNotifications=0
  for(const candidate of unique){
    if(candidate.kind!=='Benachrichtigung'||!['done','completed','dismissed','read'].includes(candidate.row.status))continue
    const index=sources.findIndex(s=>s.kind===candidate.kind&&handle_map[s.source].ref===candidate.ref)
    if(index<0||feedbackHandles.has(sources[index].source))continue
    if(size()+reserve<=max)break
    removePacketSource(index);cutNotifications++
  }
  if(cutNotifications){omitted_count+=cutNotifications;capNotes.set('Benachrichtigung',[`${cutNotifications} oldest completed notifications omitted (open ones are never cut; complete originals stay in the Core snapshot and raw Today)`])}
  let cutAppointments=0
  while(size()+reserve>max){
    const left=sources.filter(s=>s.kind==='Termin'&&!(input.owner_state_handles??[]).includes(s.source))
    if(left.length<=APPOINTMENT_TRIM_FLOOR)break
    const far=left.reduce((a,b)=>(startMs(handle_map[b.source].original)||0)>(startMs(handle_map[a.source].original)||0)?b:a)
    removePacketSource(sources.indexOf(far));cutAppointments++
  }
  if(cutAppointments){omitted_count+=cutAppointments;capNotes.set('Termin',[...(capNotes.get('Termin')??[]),`${cutAppointments} further appointments omitted to fit the ${max} token budget (furthest first, the nearest ${APPOINTMENT_TRIM_FLOOR} stay)`])}
  // A local subject number must still identify an admitted handle after the existing budget trims.
  const admittedSubjects=new Map<number,number>(),admittedSubscriptions=new Map<number,number>()
  for(const source of sources){
    const subject=source.primary_subject!
    if(!admittedSubjects.has(subject))admittedSubjects.set(subject,source.source)
    const group=source.subscription?.subject
    if(group!==undefined&&!admittedSubscriptions.has(group))admittedSubscriptions.set(group,source.source)
  }
  for(const source of sources){
    source.primary_subject=admittedSubjects.get(source.primary_subject!)
    if(source.subscription)source.subscription.subject=admittedSubscriptions.get(source.subscription.subject)!
  }
  const caps:SystemCCap[]=[...capNotes].map(([kind,notes])=>({kind,included:kind==='Owner-Priorität'?ownerImportanceCount:kind==='Wissen'?knowledge.length:sources.filter(s=>s.kind===kind).length,
    available:available_counts[kind]??0,criterion:notes.join('; then ')}))
  const missingMailQualifications=sources.reduce((count,source)=>
    count+(source.mail_origins?.filter(origin=>origin.qualification===null).length??0),0)
  if(missingMailQualifications)limitations.push(`Mail qualification unavailable for ${missingMailQualifications} admitted mail origins; the assessment reader returned no row.`)
  // Owner rule 1: nothing is cut silently. The model is told how much of each kind it sees and why the rest is missing.
  for(const cap of caps)limitations.push(`${cap.included} of ${cap.available} ${cap.kind} included, rest: ${cap.criterion}.`)
  const estimated_tokens=size(),over_budget=estimated_tokens>max
  if(over_budget)limitations.push(`Packet exceeds ${max} estimated-token budget (runtime conservative_estimate); no model call is permitted, complete raw Today remains available.`)
  const {snapshot_at:_volatile,...stable}=packet
  const {limitations:_diagnostics,...content}=stable
  const bindings=Object.entries(handle_map).map(([handle,{ref,href,source_refs,subject_key,subscription_key,kind,original,decision_origin}])=>
    [handle,ref,href,source_refs,subject_key,subscription_key,...(decision_origin?[decision_origin]:[]),
      ...(kind==='Kalenderserie'?[original.series_master_id,original.organizer_key,original.occurrence_refs]:[])])
  const input_hash=createHash('sha256').update(systemCStableJson([stable,bindings])).digest('hex')
  const content_hash=createHash('sha256').update(systemCStableJson([content,bindings])).digest('hex')
  return {packet,input_hash,content_hash,handle_map,test_count,omitted_count,estimated_tokens,token_counting_strategy:'conservative_estimate',over_budget,available_counts,caps}
}


/** Preserve the exact last placement only while every current source binding still matches. */
export function retainSystemCPlacedBMatters(layer:unknown,handles:Record<number,SystemCHandle>):SystemCResolvedMatter[]{
  const placed=new Set(Object.values(handles).filter(source=>source.kind==='B-Ergebnis'&&source.original.displayed_at!=null).map(source=>source.ref))
  const sections=object(layer).sections
  const matters=Object.values(object(sections)).flatMap(bucket=>Array.isArray(object(bucket).matters)?object(bucket).matters:[]) as SystemCResolvedMatter[]
  return matters.filter(matter=>matter.source_bindings?.some(binding=>placed.has(binding.ref)) &&
    matter.source_bindings.every(binding=>Object.values(handles).some(source=>source.ref===binding.ref &&
      systemCEntryIdentity([source]).source_bindings[0]?.revision===binding.revision)))
}

/** Reads the saved raw carrier and canonical admitted knowledge; never composes or calls a model. */
export class SystemCInputBuilder {
  /**
   * `answered` is set only to publish a finished answer: what its input already showed is READ, so a sign-in
   * that broke meanwhile changes nothing. Every other mail is new material and stays with PROCESSING.
   */
  constructor(private readonly db:Kysely<Database>,private readonly answered:ReadonlySet<string>=new Set()) {}
  private mailUse(ref:string):MailboxUse{
    return this.answered.has(ref)?'reading':'processing'
  }
  private mailGateway(use:MailboxUse){
    return use==='reading'?new EmailRetrievalGatewayService(this.db):new ProcessingEmailRetrievalGatewayService(this.db)
  }
  async build(scope:LagebildScope,now:Date,timeZone:string,budget?:SystemCPacketBudget):Promise<SystemCInput> {
    const actor=getDatabaseTenantContext()
    if(actor?.tenantId!==scope.tenantId||actor.userId!==scope.userId)throw new Error('TODAY_USER_CONTEXT_REQUIRED')
    const ownerStatement=await new OwnerStatementService(this.db).getCurrentOwnerStatement({tenantId:scope.tenantId,userId:scope.userId,key:'owner_importance_text'})
    const ownerImportanceText=ownerStatement?.text??''
    const stored=await this.db.selectFrom('lagebild_section').select(['section','payload','state','dirty_version'])
      .where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId).where('section','in',['today','calendar']).execute()
    const visible=await projectCurrentCalendarVisibility(this.db,scope,stored)
    const rows=await markSavedTestObjectTree(this.db,scope.tenantId,visible.value)
    const saved=object(rows.find(row=>row.section==='today')?.payload)
    const markedPage=object(saved.today).page
    todayBriefPageSchema.parse(markedPage)
    // Validation must not replace the registry-marked tree: schema parsing strips is_test metadata.
    const decision_origins=new Map<string,TodayDecisionOrigin>()
    const page=await projectBriefNotificationStates(this.db,scope,markedPage as TodayBriefPage,now,decision_origins)
    const limitations=[...strings(saved.limitations),...(budget?.limitations??[])]
    const calendar=object(rows.find(row=>row.section==='calendar')?.payload)
    if(visible.hiddenSlots?.length)limitations.push(`${visible.hiddenSlots.length} personally hidden occurrences in the saved inventory. Busy slots still affect availability and conflicts. Use calendar availability or include_hidden for exact searches. Restore in /settings/calendars.`)
    const events=Array.isArray(calendar.inventory?.items)?calendar.inventory.items:Array.isArray(calendar.items)?calendar.items:[]
    const grouped=events.filter((row:Record<string,any>)=>row.occurrences&&!isTodayTest(row))
    if(grouped.length)limitations.push(`${grouped.length} imported calendar groups contain ${grouped.reduce((n:number,row:Record<string,any>)=>n+row.occurrences.count,0)} stored occurrences. Each cited row represents its first slot. Times and gaps between slots are not proof of availability. Read the exact calendar range for individual dates and conflicts.`)
    // Bounded calendar input (owner rule 1: every cut is announced in the packet and stored in the run row).
    const day=localDay(now,timeZone)
    const appointmentRows=await this.appointmentResponses(scope,events,day,timeZone)
    const appointment_selection=selectSystemCAppointments(appointmentRows,day,timeZone,isTodayTest)
    appointment_selection.calendar_state=rows.find(row=>row.section==='calendar')?.state??'unavailable'
    const calendar_selection=await this.calendars(scope)
    const additional_sources:Array<{kind:SystemCSourceKind;row:Record<string,any>}>=
     [...calendar_selection.rows.map(row=>({kind:'Kalender' as const,row})),
      ...appointment_selection.rows.map(row=>({kind:'Termin' as const,row}))]
    // The complete admitted user/subject assertions; no semantic search, embedding or per-subject cut.
    const b_results=await this.bResults(scope,now)
    const initial=buildSystemCInput({page,decision_origins,additional_sources,b_results,appointment_selection,calendar_selection,max_tokens:budget?.effective,date:day,snapshot_at:now.toISOString(),time_zone:timeZone,isTest:isTodayTest})
    const admitted=initial.packet.sources.map(source=>initial.handle_map[source.source])
    const eventRefs=new Set([...(appointment_selection.overlapFacts?.keys()??[]),
      ...admitted.flatMap(handle=>[handle.ref,...handle.source_refs])].filter(ref=>appointmentId(ref)))
    const inventory=events.filter((row:Record<string,any>)=>!isTodayTest(row))
    const series=await investigateCalendarSeries(this.db,scope,[...eventRefs],now,timeZone,inventory)
    const operations = series.occurrenceOperations
    for(const source of additional_sources)if(source.kind==='Termin'&&operations.has(source.row.ref))
      source.row={...source.row,supported_operations:operations.get(source.row.ref)}
    for(const row of series.rows)additional_sources.push({kind:'Kalenderserie',row:{...row,summary:row.series_context}})
    limitations.push(...series.limitations)
    const subjects=new Map<string,SystemCKnowledgeSubject>()
    subjects.set(`user:${scope.userId}`,{objectType:'user',objectId:scope.userId})
    const supported=new Set<string>(OBJECT_WIKI_CHAT_READ_OBJECT_TYPES)
    for(const handle of [...Object.values(initial.handle_map),...series.rows])for(const ref of [handle.ref,...handle.source_refs]){
      const [kind,id]=ref.split(':');const objectType=kind==='person'?'contact':kind
      if(id&&supported.has(objectType))subjects.set(`${objectType}:${id}`,{objectType:objectType as ObjectWikiChatReadObjectType,objectId:id})
    }
    const {KnowledgeAtomicReadGateway}=await import('../read-adapters/KnowledgeAtomicReadGateway')
    const gateway=new KnowledgeAtomicReadGateway(this.db),knowledge=new Map<string,Record<string,any>>()
    const orderedSubjects=[...subjects.values()]
    const subjectKnowledge=await gateway.readSystemCSubjects({tenantId:scope.tenantId,userId:scope.userId},orderedSubjects)
    for(const [position,subject] of orderedSubjects.entries()){
      const result=subjectKnowledge[position]
      if(!result){limitations.push(`Knowledge unavailable for source subject (${subject.objectType}).`);continue}
      const inactive = result.sourceState?.inactive_total ?? 0
      if(inactive)limitations.push(`${inactive} stored assertions without a living source were not included (${subject.objectType}).`)
      if(result.omittedCount)limitations.push(`Canonical knowledge reader withheld ${result.omittedCount} assertions (${subject.objectType}).`)
      for(const row of result.records){const ref=String(row.ref??row.unit_ref??row.id??'');if(ref)knowledge.set(ref,{...row,ref})}
    }
    limitations.push(`${knowledge.size} admitted unique knowledge assertions included before explicit test exclusion; no knowledge count or age cutoff; canonical withheld assertions above remain unavailable.`)
    const complete={page,decision_origins,additional_sources,b_results,appointment_selection,calendar_selection,max_tokens:budget?.effective,knowledge:[...knowledge.values()],date:day,snapshot_at:now.toISOString(),
      time_zone:timeZone,owner_importance_text:ownerImportanceText,limitations,isTest:isTodayTest}
    const mail_bodies=await this.mailBodies(scope,initial)
    const payment_sources=await this.paymentSources(scope,initial)
    const paymentMailRefs=[...payment_sources.values()].flatMap(rows=>rows.map(row=>row.ref))
    const mail_origins=await this.mailOrigins(scope,initial,paymentMailRefs)
    for(const [key,rows] of payment_sources)payment_sources.set(key,rows.filter(row=>mail_origins.has(row.ref)))
    const subscription_evidence=await this.subscriptionEvidence(scope,initial,mail_origins,payment_sources,limitations)
    const prepared=buildSystemCInput({...complete,mail_bodies,mail_origins,payment_sources,subscription_evidence})
    const feedback=await readSystemCFeedback(this.db,scope,prepared.handle_map,now)
    const states=await readSystemCEntryStates(this.db,scope)
    const ownerStates=systemCEntryStateInput(states,prepared.handle_map,now)
    const promptHandles=new Set([...prepared.packet.sources,...prepared.packet.knowledge].map(source=>source.source))
    const displayedB=Object.values(prepared.handle_map).filter(source=>source.kind==='B-Ergebnis'&&source.original.displayed_at!=null)
    const displayedBIds=new Set(displayedB.map(source=>String(source.original.id)))
    const displayedOrigins=new Set(displayedB.map(source=>String(source.original.source_ref)))
    const repeatedRefs=new Set(Object.values(prepared.handle_map).filter(source=>
      source.kind==='B-Ergebnis'&&source.original.displayed_at!=null ||
      ['Benachrichtigung','Vorbereitetes Blatt','Today-Info'].includes(source.kind) &&
       (/^(artifact_revision|workplanner_run|agent_session_run):/.test(source.ref)&&displayedOrigins.has(source.ref) ||
        displayedBIds.has(String(source.original.b_result_id??source.original.metadata?.b_result_id??'')))).map(source=>source.ref))
    const promptFeedback=feedback.feedback.filter(entry=>promptHandles.has(entry.handle)||!repeatedRefs.has(prepared.handle_map[entry.handle]?.ref))
    if(promptFeedback.length<feedback.feedback.length)limitations.push(`${feedback.feedback.length-promptFeedback.length} feedback entries for server-retained B results not repeated in the prompt; owner states and original feedback history remain stored.`)
    const placedMatters=retainSystemCPlacedBMatters(saved.system_c,prepared.handle_map)
    const placedRefs=new Set(placedMatters.flatMap(matter=>matter.source_bindings?.map(binding=>binding.ref)??[]))
    const notRetained=Object.values(prepared.handle_map).filter(source=>source.kind==='B-Ergebnis'&&source.original.displayed_at!=null&&!placedRefs.has(source.ref)).length
    if(placedMatters.length)limitations.push(`${placedMatters.length} existing B-result entries retained in Today at unchanged current source revisions without another model placement.`)
    if(notRetained)limitations.push(`${notRetained} previously placed B results not reattached: no unchanged matching entry in the current saved edition; prior edition and original ledger results remain stored, no model resend.`)
    const built=buildSystemCInput({...complete,mail_bodies,mail_origins,payment_sources,subscription_evidence,feedback:promptFeedback,owner_state_counts:ownerStates.counts,owner_state_handles:ownerStates.protected_handles,limitations:[...limitations,...feedback.limitations,...ownerStates.limitations]})
    const selfHosted=process.env.SARA_DEPLOYMENT_MODE==='foss'
    const preference=selfHosted||series.rows.some(row=>row.recommended_draft)
      ?await this.db.selectFrom('user_preferences').select('ui_locale').where('user_id','=',scope.userId).executeTakeFirst()
      :undefined
    const mail_read_refs=[...new Set([...mail_origins.keys(),...subscription_evidence.originals.map(row=>String(row.ref)),
      ...[...mail_bodies].flatMap(([ref,body])=>body.text?[ref]:[])])].sort()
    return {...built,mail_read_refs,...(selfHosted?{editorial_locale:normalizeBrowserLocale(preference?.ui_locale)??DEFAULT_UI_LOCALE}:{}),
      ...(preference?.ui_locale?{draft_locale:preference.ui_locale}:{}),...(budget?{packet_budget:{configured:budget.configured,model_window:budget.model_window,effective:budget.effective}}:{}),owner_retained_matters:[...new Map([...placedMatters,...retainSystemCEntryMatters(states,saved.system_c,prepared.handle_map)].map(matter=>[matter.matter_key,matter])).values()],today_dirty_version:String(stored.find(row=>row.section==='today')!.dirty_version)}
  }
  /** Stored calendar-list context only: unlike listCalendars this must never create an account/container. */
  private async calendars(scope:LagebildScope):Promise<CalendarSelection> {
    const result=await sql<{id:string;name:string;source_container_id:string;owner_settings:unknown;source_provider:string;
      account_label:string|null;account_email:string|null;writable:boolean}>`
      SELECT calendar.id,calendar.name,calendar.source_container_id,calendar.owner_settings,calendar.source_provider,
        account.account_label,account.account_email,${calendarWritableSql('calendar','account')} AS writable
      FROM public.external_container calendar
      LEFT JOIN public.integration_account account ON account.id=calendar.source_account_id
        AND account.tenant_id=calendar.tenant_id
        AND (account.user_id=calendar.user_id OR (account.scope_type='tenant' AND account.user_id IS NULL))
      WHERE calendar.tenant_id=${scope.tenantId}::uuid AND calendar.user_id=${scope.userId}::uuid
        AND calendar.product='calendar' AND calendar.container_type='calendar'
        AND calendar.deleted_at IS NULL AND calendar.sync_state<>'tombstoned' AND ${calendarAccessibleSql('calendar')}
      ORDER BY account.is_primary DESC NULLS LAST,calendar.name,calendar.id
    `.execute(this.db)
    const all=result.rows.map(row=>{
      const name=row.source_provider==='sara'&&row.source_container_id==='default'&&row.name==='default'?'My Calendar':row.name
      const settings=effectiveCalendarSettings({name,owner_settings:row.owner_settings??{}})
      return {ref:`external_container:${row.id}`,title:settings.display_name,calendar_name:settings.display_name,
        owner:row.account_email,account_label:row.account_label??(row.source_provider==='sara'?'SARA':null),provider:row.source_provider,
        writable:row.writable===true,visible:settings.enabled}
    })
    const eligible=all.filter(row=>!isTodayTest(row)),rows=eligible.slice(0,SYSTEM_C_CALENDAR_CAP)
    const tests=all.length-eligible.length,beyond=eligible.length-rows.length
    const criterion=beyond||tests
      ?`${beyond} beyond the first ${SYSTEM_C_CALENDAR_CAP} calendars (primary account first, then stored calendar name and identity)${tests?`, ${tests} test calendars excluded`:''}`
      :'none (all stored owner calendars included)'
    return {rows,available:all.length,criterion}
  }
  /** Use the same scoped response and verified aliases as the owner's calendar and Today. */
  private async appointmentResponses(scope:LagebildScope,events:Array<Record<string,any>>,day:string,timeZone:string):Promise<Array<Record<string,any>>> {
    const ids=[...new Set(events.filter(row=>appointmentInWindow(row,day,timeZone)&&!isTodayTest(row))
      .flatMap(appointmentRefs).flatMap(ref=>appointmentId(ref)??[]))]
    const contexts=await readCalendarEventContexts(this.db,scope,ids)
    return events.map(row=>{
      if(!appointmentInWindow(row,day,timeZone)||isTodayTest(row))return row
      const eventIds=appointmentRefs(row).flatMap(ref=>appointmentId(ref)??[])
      if(eventIds.some(id=>!contexts.has(id)))throw new Error('SYSTEM_C_CALENDAR_CONTEXT_UNAVAILABLE')
      const known=eventIds.map(id=>contexts.get(id)!.own_response_status)
      const id=typeof row.ref==='string'?appointmentId(row.ref):null
      const current=id?contexts.get(id)?.display:undefined
      const moved=current&&row.start_at&&row.end_at&&
        (startMs(row)!==startMs(current)||endMs(row)!==endMs(current))
      return known.length?{...row,own_response_status:strongestCalendarOwnResponse(known),...(moved?{overlap_time_stale:true}:{})}:row
    })
  }

  /** OFF never reads B rows or changes the legacy input; only the planner activates this switch. */
  async bResults(scope:LagebildScope,now:Date=new Date()):Promise<BResultSelection|undefined> {
    const actor=getDatabaseTenantContext()
    if(actor?.tenantId!==scope.tenantId||actor.userId!==scope.userId)throw new Error('TODAY_USER_CONTEXT_REQUIRED')
    const {BResultService}=await import('../BResultService')
    if(!await new BResultService(this.db).outputViaCEnabled(scope))return undefined
    const rows=(await sql<Record<string,any>>`SELECT result.id,producer_kind,source_ref,source_label,subject_object_type,subject_object_id,
      revision,title,original_sentence,urgency,needs_decision,decision_question,options,provenance,state,created_at,displayed_at
        ,coalesce((SELECT jsonb_agg(jsonb_build_object('type',subject.subject_type,'ref',subject.subject_ref) ORDER BY subject.ordinal)
          FROM public.b_result_subject subject WHERE subject.tenant_id=result.tenant_id
            AND subject.user_id=result.user_id AND subject.result_id=result.id),'[]'::jsonb) AS subjects
      FROM public.b_result result WHERE result.tenant_id=${scope.tenantId}::uuid AND result.user_id=${scope.userId}::uuid
        AND state=ANY(${[...SYSTEM_C_B_RESULT_RETAINED_STATES]}::text[]) ORDER BY created_at,result.id`.execute(this.db)).rows
    const checks=await readTodayFactChecks(this.db,scope,rows.map(row=>row.id))
    for(const row of rows){
      const check=checks.get(row.id)
      if(check)row.fact_check={status:check.status,source_certainty:check.source_certainty,statements:(check.statements??[check]).map(value=>({status:value.status,source_certainty:value.source_certainty}))}
    }
    const {readBackgroundSourceObjects}=await import('../read-adapters/BackgroundWorkReadAdapter')
    const subjectRefs=(row:Record<string,any>):string[]=>row.subjects?.length
      ? row.subjects.map((subject:{type:string;ref:string})=>`${subject.type}:${subject.ref}`)
      : row.subject_object_id?[`${row.subject_object_type}:${row.subject_object_id}`]:row.producer_kind==='routine'?[row.source_ref]:[]
    const refs=rows.flatMap(row=>[row.source_ref,...subjectRefs(row)])
    // Payment reports and their explicit subjects frequently point at the same original.
    // Share only the first authorized detail load inside this one source read.
    const objects=await withEmailReferenceReadBatch('detail',refs.filter(ref=>exactMailReference.test(ref)),
      ()=>readBackgroundSourceObjects(this.db,scope,refs))
    // Task detail already owns current status/deadline semantics; a past due date is not completion.
    const taskStates=new Map<string,Record<string,any>>()
    const taskRefs=[...new Set(rows.map(row=>row.source_ref).filter(ref=>ref.startsWith('task:')&&objects.has(ref)))]
    if(taskRefs.length){
      const {CanonicalTaskReadGateway}=await import('../read-adapters/CanonicalTaskReadGateway')
      const tasks=new CanonicalTaskReadGateway(this.db)
      for(const ref of taskRefs){
        try{
          const detail=await tasks.directLookup({...scope,domain:'task',readMode:'detail',recordRef:ref,sourceDisclosure:true,answerContract:'verify',count:1})
          if(detail.records[0])taskStates.set(ref,detail.records[0]);else objects.delete(ref)
        }catch{objects.delete(ref)} // privacy/deletion changes between reads fail closed
      }
    }
    let sourceWithheld=0,subjectWithheld=0
    const admitted=rows.flatMap(row=>{
      const source=objects.get(row.source_ref),refs=subjectRefs(row),subjects=refs.map(ref=>objects.get(ref))
      if(!source){sourceWithheld++;return []}
      if(!refs.length||subjects.some(subject=>!subject)){subjectWithheld++;return []}
      return [{...row,href:source.href,subject_label:subjects.map(subject=>subject!.title??row.source_label).join('; '),
        admitted_subject_refs:refs,admitted_source_refs:[...new Set([...(source.source_refs??[]),...subjects.flatMap(subject=>subject!.source_refs??[])])],
        source_refs:[row.source_ref,...refs,...(source.source_refs??[]),...subjects.flatMap(subject=>subject!.source_refs??[])],
        current_state:systemCBResultCurrentState(row,taskStates.get(row.source_ref)??source,now),
        source_entity_type:row.subject_object_type==='person'?'contact':row.subject_object_type,source_entity_id:row.subject_object_id}]
    })
    return {enabled:true,rows:await markSavedTestObjectTree(this.db,scope.tenantId,admitted),available:rows.length,withheld:rows.length-admitted.length,limitations:[
      ...new Set([...objects.values()].flatMap(source=>source.lineage_limitation?[source.lineage_limitation]:[])),
      ...(sourceWithheld?[`${sourceWithheld} B results remain pending: source currently unavailable to this owner`]:[]),
      ...(subjectWithheld?[`${subjectWithheld} B results remain pending: complete subject set currently unavailable to this owner`]:[])]}
  }

  /** The payment extractor stores date-only deadlines separately from assessment timestamps. */
  private async paymentSources(scope:LagebildScope,input:SystemCInput):Promise<Map<string,PaymentSource[]>> {
    const keys=[...new Set(Object.values(input.handle_map).flatMap(handle=>
      handle.source_refs.filter(ref=>paymentPattern.test(ref)).map(ref=>ref.slice('sara.info:payment:'.length))))]
    const facts=new Map<string,PaymentSource[]>()
    if(!keys.length)return facts
    const rows=(await sql<{payment_key:string;ref:string;deadline_at:string|null}>`
      SELECT fact.payment_key,'email_message:'||message.id::text AS ref,
        CASE WHEN fact.kind<>'payment_received' THEN fact.due_at::text END AS deadline_at
      FROM public.email_payment_fact fact
      JOIN public.email_message message ON message.tenant_id=fact.tenant_id AND message.id=fact.email_message_id
        AND message.user_id=fact.user_id AND message.deleted_at IS NULL
      JOIN public.object_ref source ON source.tenant_id=message.tenant_id AND source.object_type='email_message'
        AND source.object_id=message.id AND source.source_hash=fact.source_hash AND NOT source.no_ai_usage AND source.deleted_at IS NULL
      WHERE fact.tenant_id=${scope.tenantId}::uuid AND fact.user_id=${scope.userId}::uuid
        AND fact.payment_key=ANY(${keys}::text[]) AND fact.kind<>'none'
        AND (${mailboxSourcePredicate('processing',{tenantId:'message.tenant_id',ownerUserId:'message.user_id',sourceAccountId:'message.source_account_id'}, scope.userId, true)}
          OR message.id=ANY(${[...this.answered].map(ref=>ref.slice('email_message:'.length))}::uuid[])
            AND ${mailboxSourcePredicate('reading',{tenantId:'message.tenant_id',ownerUserId:'message.user_id',sourceAccountId:'message.source_account_id'}, scope.userId, true)})
        AND NOT EXISTS (SELECT 1 FROM public.object_ref thread WHERE thread.tenant_id=message.tenant_id
          AND thread.object_type='email_thread' AND thread.object_id=message.thread_id AND (thread.no_ai_usage OR thread.deleted_at IS NOT NULL))
      ORDER BY fact.payment_key, message.id
    `.execute(this.db)).rows
    for(const row of rows){
      const key='sara.info:payment:'+row.payment_key
      const group=facts.get(key)
      if(group)group.push(row)
      else facts.set(key,[row])
    }
    return facts
  }

  private async subscriptionEvidence(scope:LagebildScope,input:SystemCInput,origins:Map<string,SystemCMailOrigin>,
    payments:Map<string,PaymentSource[]>,limitations:string[]):Promise<SubscriptionEvidence> {
    const bySource=new Map<string,SubscriptionBinding>(), originals=new Map<string,Record<string,unknown>>()
    const candidates=Object.values(input.handle_map).filter(source=>['B-Ergebnis','Today-Info','Benachrichtigung'].includes(source.kind))
    const sourceMails=(source:SystemCHandle)=>{
      const payment=paymentRef(source.kind,source.original,source.source_refs)
      return [...new Set([...systemCMailRefs(source.original),...(payment ? (payments.get(payment)??[]).map(row=>row.ref) : [])])]
    }
    const gateway=this.mailGateway('processing'),reader=this.mailGateway('reading')
    const gatewayFor=(ref:string)=>this.mailUse(ref)==='reading'?reader:gateway
    const messages=new Map<string,SubscriptionOriginal|null>(), searches=new Map<string,Awaited<ReturnType<typeof searchSubscriptionReference>>>()
    const threads=new Map<string,Awaited<ReturnType<typeof readSubscriptionPredecessors>>>()
    const seeds:Array<{source:SystemCHandle;refs:string[]}>=[], unreadPaymentOriginals=new Set<string>()
    const candidatesWithMail=candidates.map(source=>{
      const refs=sourceMails(source)
      const likely=subscriptionCue.test([source.title,source.original.summary,source.original.text,
        ...strings(source.original.paragraphs)].join('\n'))
      const matching=new Set(refs.filter(ref=>subscriptionCue.test(origins.get(ref)?.subject??'')))
      return {source,refs,likely,matching,payment:paymentRef(source.kind,source.original,source.source_refs)}
    })
    // Batch only exact originals the traversal already needs. The gateway still checks
    // each source and follows body continuations afresh, including during revalidation.
    const readOriginals=async(refs:Iterable<string>)=>{
      const unseen=[...new Set(refs)].filter(ref=>!messages.has(ref)&&exactMailReference.test(ref))
      if(!unseen.length)return
      await withEmailReferenceReadBatch('detail',unseen,async()=>{
        const loaded:SubscriptionOriginal[]=[]
        for(const ref of unseen){
          const original=await readSubscriptionOriginal(gatewayFor(ref),scope,ref)
          if(original)loaded.push(original)
          else messages.set(ref,null)
        }
        const marked=await markSavedTestObjectTree(this.db,scope.tenantId,
          loaded.map(({ref,message})=>({ref,title:message.subject})))
        for(const [index,original] of loaded.entries())
          messages.set(original.ref,isTodayTest(marked[index])?null:original)
      })
    }
    const read=async(ref:string)=>{
      if(!messages.has(ref))await readOriginals([ref])
      return messages.get(ref)??null
    }
    await readOriginals(candidatesWithMail.flatMap(({payment,likely,refs,matching})=>payment||likely?refs:[...matching]))
    for(const {source,refs,likely,matching,payment} of candidatesWithMail){
      // Payment notices often have a generic title. Read their already-linked exact originals
      // before deciding that they supply no recurring-billing context.
      if(payment)for(const ref of refs){
        const original=messages.get(ref)
        if(!original?.complete)unreadPaymentOriginals.add(ref)
        if(original&&subscriptionCue.test(original.text))matching.add(ref)
      }
      if(likely||matching.size)seeds.push({source,refs:likely?refs:[...matching]})
    }
    if(unreadPaymentOriginals.size)limitations.push(`The full authorized original was unavailable for ${unreadPaymentOriginals.size} linked payment mails. Recurring terms in unread material remain unknown.`)
    const answeredThreads=new Set<string>()
    const neighbours=(original:SubscriptionOriginal)=>{
      const thread=original.message.thread_ref
      const graph=thread&&threads.get(thread)
      if(!graph)return null
      const previous=graph.get(original.ref)
      if(!previous)return null
      const refs=new Set(previous.refs)
      for(const [ref,edges] of graph)if(edges.refs.has(original.ref))refs.add(ref)
      return {refs,complete:previous.complete}
    }
    // Only admitted originals supply threads. Load their direct reply edges together,
    // leaving membership and the order of the traversal to the checks in associate.
    const readNeighbours=async(originals:Iterable<SubscriptionOriginal>)=>{
      const pending=new Set<SubscriptionOriginal>(),refs=new Set<string>()
      for(const original of originals){
        const thread=original.message.thread_ref
        if(!thread||threads.has(thread))continue
        pending.add(original)
        refs.add(thread)
        // A thread lies in the mailbox of its mail.
        if(this.answered.has(original.ref))answeredThreads.add(thread)
      }
      if(!refs.size)return
      await withEmailReferenceReadBatch('thread',[...refs],async()=>{
        for(const ref of refs)threads.set(ref,await readSubscriptionPredecessors(answeredThreads.has(ref)?reader:gateway,scope,ref))
      })
      const adjacent=new Set<string>()
      for(const original of pending)for(const ref of neighbours(original)?.refs??[])adjacent.add(ref)
      await readOriginals(adjacent)
    }
    await readNeighbours(seeds.flatMap(({refs})=>refs.flatMap(ref=>messages.get(ref)??[])))
    const associate=async(seed:string)=>{
      const first=await read(seed)
      if(!first)return null
      const related=new Map([[seed,first]])
      const queried=new Set<string>()
      let complete=true,hasStableReference=false
      for(const original of related.values()){
        complete&&=original.complete&&!original.ambiguous
        for(const [key,anchor] of original.anchors){
          if(queried.has(key))continue
          queried.add(key);hasStableReference=true
          if(!searches.has(anchor.value)){
            const hits=await searchSubscriptionReference(gateway,scope,anchor.value)
            if(this.answered.size)for(const ref of (await searchSubscriptionReference(reader,scope,anchor.value)).refs)
              if(this.answered.has(ref))hits.refs.add(ref)
            searches.set(anchor.value,hits)
            await readOriginals(hits.refs)
          }
          const matches=searches.get(anchor.value)!
          complete&&=matches.complete
          for(const ref of matches.refs){
            if(related.has(ref))continue
            const match=await read(ref)
            if(!match){complete=false;continue}
            // Search hits, shared merchants and quoted mentions are leads. Exact issuer/reference facts bind originals.
            if(match.anchors.has(key))related.set(ref,match)
            else if(!match.complete||match.ambiguous)complete=false
          }
        }
        const thread=original.message.thread_ref
        if(!thread)continue
        if(!threads.has(thread))await readNeighbours(related.values())
        const adjacent=neighbours(original)
        if(!adjacent){complete=false;continue}
        complete&&=adjacent.complete
        for(const ref of adjacent.refs){
          if(related.has(ref))continue
          const match=await read(ref)
          if(!match){complete=false;continue}
          // Mail reply headers can prove a predecessor for an otherwise unnumbered reply.
          // Disagreeing independently numbered orders still need a business reference link.
          if(!match.ambiguous && (!original.anchors.size||!match.anchors.size||[...match.anchors.keys()].some(key=>original.anchors.has(key)))){
            related.set(ref,match)
            hasStableReference=true
          }else if(match.ambiguous)complete=false
        }
      }
      const members=[...related.values()].sort((a,b)=>(a.message.effective_at??'').localeCompare(b.message.effective_at??'')||a.ref.localeCompare(b.ref))
      const anchors=members.flatMap(member=>[...member.anchors])
      const keySeed=anchors.find(([,anchor])=>anchor.kind==='contract')?.[0]
        ??anchors.find(([,anchor])=>anchor.predecessor)?.[0]??anchors[0]?.[0]??members[0].ref
      const key='subscription:'+createHash('sha256').update(keySeed).digest('hex')
      return {members,binding:{key,complete:complete&&hasStableReference}}
    }
    const bindings=new Map<string,Awaited<ReturnType<typeof associate>>>()
    for(const {source,refs} of seeds){
      const groups=new Map<string,SubscriptionBinding>()
      let complete=refs.length>0
      for(const ref of refs){
        if(!bindings.has(ref))bindings.set(ref,await associate(ref))
        const result=bindings.get(ref)
        if(!result){complete=false;continue}
        const {members,binding}=result
        const existing=groups.get(binding.key)
        groups.set(binding.key,{key:binding.key,complete:binding.complete&&(existing?.complete??true)})
        for(const member of members){
          const prior=bySource.get(member.ref)
          bySource.set(member.ref,{key:binding.key,complete:binding.complete&&(prior?.complete??true)})
          const {message}=member
          originals.set(member.ref,{ref:member.ref,title:message.subject,at:message.effective_at,
            href:`/emails?message=${encodeURIComponent(message.message_id)}&timeframe=all`,
            direction:message.direction,mail_labels:message.mail_labels,evidence_text:member.text,source_refs:[member.ref]})
        }
      }
      if(groups.size===1){
        const binding=[...groups.values()][0]
        bySource.set(source.ref,{key:binding.key,complete:complete&&binding.complete})
      }else if(!groups.size){
        bySource.set(source.ref,{key:source.ref,complete:false})
      }else{
        limitations.push('A subscription candidate cites more than one independently identified obligation; use the individually linked originals and do not assign the shared source to one obligation.')
      }
    }
    // A mirror with exactly one identified original has the same business subject. More than one
    // remains ambiguous, including for reports that carry another obligation as context.
    for(const source of candidates){
      if(bySource.has(source.ref))continue
      const refs=sourceMails(source)
      if(refs.length===1){
        const binding=bySource.get(refs[0])
        if(binding)bySource.set(source.ref,binding)
      }
    }
    if(originals.size)limitations.push('Original subscription messages are available by their exact source links. Credential values and actionable URLs are redacted from the model evidence; original wording and source dates remain available in the linked messages.')
    const incomplete=new Set([...bySource.values()].filter(binding=>!binding.complete).map(binding=>binding.key))
    if(incomplete.size)limitations.push(`Related subscription-mail search incomplete for ${incomplete.size} business subjects. A reference, authorized stored search page or original message was unavailable or ambiguous. Do not infer an open choice or absence from the gap.`)
    return {bySource,originals:[...originals.values()]}
  }

  /** Reauthorize exact evidence refs and read their saved labels and qualifications without reading mail bodies. */
  private async mailOrigins(scope:LagebildScope,input:SystemCInput,relatedRefs:readonly string[]=[]):Promise<Map<string,SystemCMailOrigin>> {
    const actor=getDatabaseTenantContext()
    if(actor?.tenantId!==scope.tenantId||actor.userId!==scope.userId)throw new Error('TODAY_USER_CONTEXT_REQUIRED')
    // Include stored handles before budget cuts: feedback can protect a handle in the final packet.
    const refs=[...new Set([...Object.values(input.handle_map).flatMap(handle=>systemCMailRefs(handle.original)),...relatedRefs])]
    const result=new Map<string,SystemCMailOrigin>();if(!refs.length)return result
    const rows=await this.mailGateway('processing').readSourceTitleMetadata({...scope,recordRefs:refs})
    const unread=refs.filter(ref=>this.answered.has(ref)&&!rows.some(row=>row.ref===ref))
    if(unread.length)rows.push(...await this.mailGateway('reading').readSourceTitleMetadata({...scope,recordRefs:unread}))
    const requested=new Set(refs)
    for(const row of rows){
      if(typeof row.ref!=='string'||!requested.has(row.ref))continue
      const sender=object(row.sender),name=String(sender.name??''),email=String(sender.email??'')
      result.set(row.ref,{sender:name&&email?`${name} <${email}>`:name||email,subject:String(row.subject??''),mail_labels:row.mail_labels as MailLabel[],qualification:null})
    }
    if(result.size){
      const {byRef}=await readProactiveMailAssessments(this.db,scope.tenantId,scope.userId,[...result.keys()])
      for(const [ref,origin] of result){
        const row=byRef.get(ref)
        if(!row)continue
        const {status,important,urgent,reason,needs_decision,due_at}=proactiveMailAssessment(row,row)
        const deterministic=row.processing?.deterministic,replyJudgment=row.processing?.reply_judgment
        origin.qualification={
          mail_assessment:{status,important,urgent,reason,needs_decision,due_at},
          precheck_priority:row.processing?.precheck?.priority??null,
          lane_d:deterministic?{importance_band:deterministic.importance_band,urgency_band:deterministic.urgency_band}:null,
          reply_judgment:replyJudgment?{state:replyJudgment.state,reason:replyJudgment.reason}:null,
        }
      }
    }
    return result
  }

  /** Read-only enrichment of the prompt input; no Today, notification or mail mutation. */
  async mailBodies(scope:LagebildScope,input:SystemCInput):Promise<Map<string,SystemCMailBody>> {
    const actor=getDatabaseTenantContext()
    if(actor?.tenantId!==scope.tenantId||actor.userId!==scope.userId)throw new Error('TODAY_USER_CONTEXT_REQUIRED')
    const refs=[...new Set(input.packet.sources.flatMap(source=>systemCMailRefs(input.handle_map[source.source].original)))]
    const result=new Map<string,SystemCMailBody>();if(!refs.length)return result
    // Consume the same stored Lane-A flag as Lane E, never title/content words or a new sender list.
    const rows=(await sql<{email_id:string;authority_delivery_sender:boolean}>`SELECT DISTINCT ON (email_id) email_id,
      coalesce(mailbox_context_json->>'authority_delivery_sender'='true',false) AS authority_delivery_sender
      FROM public.email_qualification WHERE tenant_id=${scope.tenantId}::uuid
        AND email_id=ANY(${refs.map(ref=>ref.slice('email_message:'.length))}::uuid[])
      ORDER BY email_id,processed_at DESC,created_at DESC,id DESC`.execute(this.db)).rows
    const admitted=rows.filter(row=>row.authority_delivery_sender)
    if(!admitted.length)return result
    for(const row of admitted){
      const ref=`email_message:${row.email_id}`
      try{
        const detail=await this.mailGateway(this.mailUse(ref)).messageDetail({...scope,messageRef:ref})
        const message=detail.message
        // A snippet is not a body. Missing/denied bodies are disclosed without revealing private content.
        result.set(ref,message&&message.body_source!=='snippet'&&message.body_source!=='none'
          ?{text:message.body_preview,chars:message.body_total_chars??message.body_chars,source:message.body_source,mail_labels:message.mail_labels}
          :{text:null,chars:0,source:'unavailable',mail_labels:[]})
      }catch{result.set(ref,{text:null,chars:0,source:'unavailable',mail_labels:[]})}
    }
    return result
  }

  /** The numbers to keep: those of a stored run with this very input, else of the last run the model saw. */
  async knownHandles(scope:LagebildScope,inputHash:string):Promise<SystemCKnownHandles|null> {
    return (await sql<SystemCKnownHandles>`SELECT latest.input_snapshot->'packet'->'additions' AS additions,
        (SELECT jsonb_agg(jsonb_build_object('handle',entry.key::int,'kind',entry.value->'kind','ref',entry.value->'ref'))
          FROM jsonb_each(latest.input_snapshot->'handle_map') entry) AS entries
      FROM (SELECT input_snapshot FROM public.today_system_c_run
        WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND input_snapshot IS NOT NULL
          AND (input_hash=${inputHash} OR run->>'model_requested'='true')
        ORDER BY input_hash=${inputHash} DESC,created_at DESC LIMIT 1) latest
      WHERE latest.input_snapshot->>'stable_handles'='true' AND latest.input_snapshot->'handle_map'<>'{}'::jsonb`.execute(this.db)).rows[0]??null
  }
  /** Persist complete Core-only snapshot once per changed hash, sharing it for unchanged runs. */
  async saveSnapshot(scope:LagebildScope,input:SystemCInput,run:TodayEditorialRun):Promise<boolean> {
    const actor=getDatabaseTenantContext()
    if(actor?.tenantId!==scope.tenantId||actor.userId!==scope.userId)throw new Error('TODAY_USER_CONTEXT_REQUIRED')
    const previous=(await sql<{id:string}>`SELECT id FROM public.today_system_c_run
      WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND input_hash=${input.input_hash}
        AND input_snapshot IS NOT NULL ORDER BY created_at DESC LIMIT 1`.execute(this.db)).rows[0]
    const saved=await sql<{id:string}>`INSERT INTO public.today_system_c_run AS claimed(id,tenant_id,user_id,input_hash,snapshot_run_id,input_snapshot,run)
      VALUES (${run.id}::uuid,${scope.tenantId}::uuid,${scope.userId}::uuid,${input.input_hash},${previous?.id??null}::uuid,
        ${previous?null:JSON.stringify(input)}::jsonb,${JSON.stringify(run)}::jsonb)
      ON CONFLICT (id) DO UPDATE SET input_hash=excluded.input_hash,snapshot_run_id=excluded.snapshot_run_id,
        input_snapshot=excluded.input_snapshot,run=excluded.run
      WHERE claimed.tenant_id=excluded.tenant_id AND claimed.user_id=excluded.user_id AND claimed.run->>'state'='running'
      RETURNING id`.execute(this.db)
    return saved.rows.length===1
  }

}
