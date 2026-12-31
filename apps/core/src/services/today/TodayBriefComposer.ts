import {projectBriefNotificationStates} from './TodayNotificationState'
import {projectCurrentCalendarVisibility} from './TodayCalendarVisibility'
import {readCalendarEventContexts,unknownCalendarEventContext} from '../CalendarEventContext'
import {projectSystemC} from './SystemCProjection'
import {readLatestSystemCEditorialRun} from './SystemCRunReader'
import {savedSectionPayloadReadable} from '../lagebild/SavedSectionPublication'
import { markSavedTestObjectTree, projectRegistryTodayPage } from './TestObjectRegistryProjection'
import {readTodaySourceLabels,todayEntrySourceRefs,projectTodayEntrySources,todaySourceMeta,readTodayFactChecks,todayFactCheckIds,projectTodayFactChecks} from './TodaySourceProjection'
import {projectTodayPrepared,todayPreparedEntry} from './TodayPreparedProjection'
import { DEFAULT_UI_LOCALE, DEFAULT_TIME_ZONE, isValidTimeZone, normalizeBrowserLocale, todayBriefPageSchema, todayResponseSchema, todayEditorialRunSchema, type TodayBriefItem, type TodayBriefPage, type TodayResponse } from '@sara/contracts'
import { loadOpenTaskHumanQuestions, type OpenTaskHumanQuestion } from '../TaskWaitRecipient'
import { NotificationService, type UserNotificationDTO } from '../NotificationService'
import { projectBriefingSection,projectSavedBriefingHints } from '../lagebild/BriefingProjection'
import { storedBriefingScope, defaultBriefingBuildScope, type BriefingBuildScope } from '../lagebild/BriefingBuildScope'
import { LAGEBILD_HINT_TYPES } from '../lagebild/hints'
import { isTestMarker,addDay,localDay,calendarDays } from '../lagebild/semantics'
import { getDatabase, type Database } from '../../config/database'
import { sql, type Kysely } from 'kysely'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import { OperationError } from '../../utils/errors'
import {projectTodayAbsence,refreshTodayAbsence} from './TodayAbsenceProjection'
import {projectTodayDone,todayDoneEntry} from './TodayDoneProjection'
import {todayPageCounts,todayWorkSinceVisit} from './TodayCounters'
import {todaySavedTests,isTodayTest} from './TodayTestProjection'
import {todayInfoDisplayText,projectTodayDisplayDates} from './TodayDisplayText'
import {earliestTodayCardDate,todayItemCardDate} from './TodayCardDate'
import {projectTodayLearnings} from './TodayLearningProjection'
import {readTodayAtomicLearnings} from './TodayAtomicLearningSource'
import {projectSavedCalendar,localDayStart,localMinute,projectTodayCalendarCopies} from './TodayCalendarProjection'
import {projectSavedTodayOverlaps,type TodayOverlapConflict} from './TodayOverlapProjection'
import {projectTodayEntry,groupTodayMailEntries,projectTodaySaraInfo,projectTodayWaitingMail} from './TodayEntryProjection'
import { BRIEFING_BUILD_SECTIONS, BRIEFING_HINT_VIEW_VERSION, type LagebildPayload, type LagebildScope } from '../lagebild/types'

/** A projection in the existing Lagebild build, never a source reader at GET time. */
export const TODAY_SOURCE_SECTIONS = BRIEFING_BUILD_SECTIONS.filter(section=>section!=='start_learnings')
const object = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}
const iso = (value: Date | string | null | undefined) => value ? new Date(value).toISOString() : null

/** S-01 is only the carrier. Subsequent wiring steps populate these empty lists. */
export function emptyTodayPage(now: Date, timeZone = 'Europe/Vienna'): TodayBriefPage {
  const dateParts = new Intl.DateTimeFormat('en-CA', {timeZone, year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
    .formatToParts(now)
  const part = (type: string) => dateParts.find(p => p.type === type)?.value ?? ''
  const hour = Number(part('hour')), minute = hour * 60 + Number(part('minute'))
  return {
    greeting: {name: '', part: hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening'}, summary: [],
    day: {dateLabel: `${part('year')}-${part('month')}-${part('day')}`, now: minute, from: 0, to: 1440, events: [], nextDays: []},
    items: [], atHand: {resume: {title:'',summary:'',prepared:'',stamp:''},recent:[],tasks:{total:0,items:[]},priorities:[]},
    learned: [], work: [], evening: {summary:'',groups:[],tomorrow:[]}, visiblePerSection: 8,
  }
}

type StoredPart = {section: string; as_of: Date | string | null; stale_since: Date | string | null; state: string; payload: unknown}
export function todayPart(row: StoredPart | undefined, now: Date): TodayResponse['parts'][string] {
  const refresh = Number(object(object(row?.payload).briefing_scope).refresh_minutes) || 15
  const asOf = iso(row?.as_of), expired = asOf && Date.parse(asOf) + refresh * 60000 < now.getTime()
  const stale = iso(row?.stale_since) ?? (expired ? new Date(Date.parse(asOf!) + refresh * 60000).toISOString() : null)
  const statuses = row?.section.startsWith('start_')
    ? Object.values(object(object(object(row.payload).snapshot).source_status)).map(value => object(value).status) : []
  const limitations=[...(Array.isArray(object(row?.payload).limitations)?object(row?.payload).limitations:[]),
    ...(object(object(row?.payload).build_info).retained_reason==='SECTION_REBUILD_INCOMPLETE'?['SECTION_REBUILD_INCOMPLETE']:[])]
  return {as_of:asOf,stale_since:stale,...(Array.isArray(limitations)&&limitations.length?{limitations:limitations.filter((value):value is string=>typeof value==='string')}:{}),state:!row || row.state === 'pending' ? 'pending'
    : row.state === 'unavailable' || statuses.includes('unavailable') ? 'unavailable'
    : statuses.includes('pending') ? 'pending' : stale ? 'stale' : 'ready'}
}

/** Delivery receipt is the inventory; canonical Ask/Wait enriches it, never creates extra bell rows. */
function taskQuestionItem(notification: UserNotificationDTO, question?: OpenTaskHumanQuestion): TodayBriefItem | null {
  if (question?.is_test || isTestMarker(question?.task_title ?? notification.title)) return null
  const shell=projectTodayEntry({kind:'task_question',notification,question})
  return {...shell,source_refs:shell.source_refs?.filter(ref=>ref!==shell.ref),
    chip:{tone:'you',text:notification.title}}

}

function ordinary(item: Record<string, any>) {
  return !isTodayTest(item)
}

/** S-05 copies saved field values; it neither generates summaries nor invents progress. */
function savedSourcePayload(rows: StoredPart[], section: string) {
  const row = rows.find(row => row.section === section)
  return savedSectionPayloadReadable(row)
}
function atHandProjection(rows: StoredPart[], now: Date, timeZone: string) {
  const payload = (section: string) => savedSourcePayload(rows,section)
  const empty = emptyTodayPage(now, timeZone), atHand = empty.atHand
  const refs: string[] = []
  const source = object(object(payload('start_continue').snapshot).dominant)
  if (source.id && ordinary(source)) {
    const meta = object(source.metadata)
    const entityType = typeof meta.entity_type === 'string' ? meta.entity_type : null
    const entityId = typeof meta.entity_id === 'string' ? meta.entity_id : null
    if (entityType?.trim() && entityId?.trim()) {
      atHand.resume = {...atHand.resume,ref:source.id,title:source.title,summary:source.subtitle ?? '',stamp:source.updated_at ?? '',
        ...(source.title_key ? {title_key:source.title_key} : {}),
        ...(typeof source.href === 'string' ? {href:source.href,resume_write:{route:source.href,entity_type:entityType,entity_id:entityId,timestamp:source.updated_at ?? null}} : {})}
      // Existing Start posts only the explicit metadata identity, never the card's resume/id.
      refs.push(`${entityType}:${entityId}`)
    }
  }
  atHand.recent = (object(payload('start_context').snapshot).items ?? []).filter(ordinary).map((item: any) => {
    refs.push(item.id)
    return {id:item.id,ref:item.id,kind:item.kind,title:item.title,detail:item.subtitle ?? '',when:item.updated_at ?? '',
      ...(typeof item.href === 'string' ? {href:item.href} : {})}
  })
  const taskPayload=payload('tasks')
  const taskGroups=projectBriefingSection('tasks',{...taskPayload,
    items:(taskPayload.items??[]).map((item:any)=>({...item,is_test:!ordinary(item)})),
    test_items:(taskPayload.test_items??[]).map((item:any)=>({...item,is_test:true})),
    source_refs:taskPayload.source_refs??[],limitations:taskPayload.limitations??[]} as LagebildPayload)?.items??[]
  const taskRecord=(item:any):TodayBriefPage['atHand']['tasks']['items'][number]=>{
    const ref=String(item.ref),id=ref.startsWith('task:')?ref.slice(5):ref
    return {id,ref,href:`/tasks?task=${encodeURIComponent(id)}`,title:item.title,
      meta:[item.board_name,item.project_name].filter(value=>typeof value==='string'&&value).join(' · '),
      created_at:iso(item.created_at),updated_at:iso(item.updated_at),due_at:item.due_date??null,overdue:item.overdue===true,status:item.status,
      tone:item.overdue===true?'overdue':item.due_day===empty.day.dateLabel?'today':'neutral'}
  }
  atHand.tasks.items=taskGroups.map((item:any)=>{
    const variants=Array.isArray(item.source_variants)?item.source_variants.map(taskRecord):[]
    const sourceRefs=[...new Set([item.ref,...(item.source_refs??[]),...variants.map(variant=>variant.ref)].filter((ref):ref is string=>typeof ref==='string'))]
    refs.push(...sourceRefs)
    return {...taskRecord(item),...(variants.length?{display_count:item.display_count??variants.length,source_refs:sourceRefs,source_variants:variants}:{})}
  })
  atHand.tasks.total = atHand.tasks.items.length
  const weekly = payload('weekly_priorities')
  atHand.priorities = (weekly.items ?? []).filter(ordinary).map((item: any) => {
    const ref = item.ref ?? `atomic_unit:${item.unit_id}`
    refs.push(ref)
    return {id:item.unit_id ?? ref,ref,observed_at:item.observed_at,valid_until:item.valid_until,title:item.sentence,
      ...(typeof weekly.weekly_priorities?.href === 'string' ? {href:weekly.weekly_priorities.href} : {})}
  })
  const context = object(weekly.weekly_priorities)
  if (typeof context.href === 'string') {
    const last = object(context.last_expired)
    const last_expired = !atHand.priorities.length && last.title && last.valid_until && last.ref && ordinary({title:last.title})
      ? {title:last.title,valid_until:last.valid_until,ref:last.ref} : null
    atHand.priorities_context = {current_count:atHand.priorities.length,last_expired,href:context.href}
    if (last_expired) refs.push(last_expired.ref)
    refs.push(...(weekly.source_refs ?? []).filter((ref: unknown) => typeof ref === 'string' && ref.startsWith('user:')))
  }
  return {atHand,refs}
}

/** Structured saved-source facts only; missing provenance is reported, never guessed from words. */
function ownerWork(update:Record<string,any>) {
  const meta=object(update.metadata)
  return meta.requested_by_owner===true && (
    meta.origin==='chat_message' && ['general','task_execution'].includes(meta.run_type) ||
    meta.origin==='autonomy_tick' && meta.run_type==='general' && Array.isArray(meta.subject_refs) && meta.subject_refs.length>0)
}
function workProvenanceKnown(update:Record<string,any>) {
  const meta=object(update.metadata)
  return typeof meta.requested_by_owner==='boolean' && typeof meta.run_type==='string' && ['chat_message','autonomy_tick','other'].includes(meta.origin)
}
/** N9 uses the real recorded activity, never a status sweep's updated_at. */
function employeeProjection(rows: StoredPart[]) {
  const workforce = object(savedSourcePayload(rows,'start_workforce').snapshot)
  const refs: string[] = []
  const savedUpdates=(workforce.groups??[]).flatMap((group:any)=>(group.updates??[]).filter(ordinary))
  const unknownWork=savedUpdates.filter((update:any)=>!workProvenanceKnown(update)).length
  const admittedWork: TodayBriefPage['work'] = (workforce.groups ?? []).flatMap((group: any) =>
    (group.updates ?? []).filter((update:any)=>ordinary(update)&&ownerWork(update)).map((update: any) => {
      const meta=object(update.metadata),activity=update.run_started_at??meta.created_at??null
      return {
        id:update.id,line:meta.origin==='autonomy_tick'?'Arbeit an verknüpften Quellen':update.title || update.summary || '',summary:update.summary ?? '',
        since:activity??'',run_started_at:update.run_started_at??null,
        metadata:{run_type:meta.run_type,requested_by_owner:meta.requested_by_owner,origin:meta.origin,subject_refs:Array.isArray(meta.subject_refs)?meta.subject_refs:[]},
        agent_id:group.agent_id ?? null,agent_label:group.agent_label ?? '',status:update.status,
        is_since_last_visit:todayWorkSinceVisit(activity,workforce.last_visit_at),
        updated_at:update.updated_at,href:update.href ?? null,
        bucket:(update.status === 'running' ? 'running' : todayWorkSinceVisit(activity,workforce.last_visit_at) ? 'since_last_visit' : 'earlier') as 'running'|'since_last_visit'|'earlier',
      }
    }))
  const work=admittedWork.filter(update=>update.status==='running'||update.is_since_last_visit===true)
  const earlierCount=admittedWork.length-work.length
  const legacyCount = savedUpdates.every((update: any) => typeof update.is_since_last_visit === 'boolean')
    ? savedUpdates.filter((update: any) => update.is_since_last_visit).length : undefined
  const validVisit = typeof workforce.last_visit_at === 'string' && Number.isFinite(Date.parse(workforce.last_visit_at))
    ? new Date(workforce.last_visit_at).toISOString() : null
  return {work,refs,unknownWork,workCounts:{returned_count:savedUpdates.length,admitted_count:work.length,excluded_count:savedUpdates.length-admittedWork.length,earlier_count:earlierCount,provenance_unknown_count:unknownWork},
    sinceCount:Array.isArray(workforce.groups) ? work.filter(update => update.is_since_last_visit).length : undefined,
    visitContext:Array.isArray(workforce.groups) ? {last_visit_at:validVisit,...(legacyCount!==undefined?{legacy_count:legacyCount}:{})} : undefined}
}

/** Only positive saved overlap facts produce charts; old values remain literal source data. */
function overlapCharts(conflicts:TodayOverlapConflict[]) {
  return conflicts.flatMap(conflict=>conflict.state==='ready' && conflict.id && conflict.date_iso && conflict.overlap && conflict.from!==undefined && conflict.to!==undefined ? [{
    id:`${conflict.id}:${conflict.date_iso}`,day:conflict.date_iso,date_iso:conflict.date_iso,overlapLabel:`${conflict.duration_minutes} min`,
    from:conflict.from,to:conflict.to,overlap:conflict.overlap,duration_minutes:conflict.duration_minutes,
    bars:conflict.bars.map(bar=>({label:bar.title,start:bar.start,end:bar.end,row:bar.row})),
    choices:['A verschieben','B verschieben','So lassen'],choice_keys:conflict.choice_keys,
    events:conflict.bars.map(bar=>({ref:bar.ref,...(/^calendar_event:[0-9a-f-]{36}$/i.test(bar.ref)?{event_id:bar.ref.slice(15)}:{}),
      start_at:bar.old_start_at,end_at:bar.old_end_at,start_date:bar.old_start_date,end_date:bar.old_end_date,all_day:bar.all_day})),
  }]:[])
}

export class TodayBriefComposer {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  private assertScope(scope: LagebildScope) {
    const actor = getDatabaseTenantContext()
    if (!scope.userId || actor?.tenantId !== scope.tenantId || actor.userId !== scope.userId)
      throw new OperationError('Authenticated Today actor required', 'TODAY_USER_CONTEXT_REQUIRED', 403)
  }

  /** A cheap current-policy fence, separate from the stale-able stored page content. */
  async readAuthorityRevision(scope:LagebildScope):Promise<string> {
    this.assertScope(scope)
    const result=await sql<{revision:string}>`
      SELECT concat(
        coalesce((SELECT epoch::text FROM public.object_wiki_admission_epoch
          WHERE tenant_id=${scope.tenantId}::uuid),'0'), ':',
        coalesce((SELECT md5(jsonb_agg(jsonb_build_array(id,source_account_id,deleted_at,sync_state,
            coalesce((owner_settings->>'enabled')::boolean,true)) ORDER BY id)::text)
          FROM public.external_container WHERE tenant_id=${scope.tenantId}::uuid
            AND user_id=${scope.userId}::uuid AND product='calendar' AND container_type='calendar'),'none')
        ${process.env.SARA_DEPLOYMENT_MODE === 'foss' ? sql`, ':', (SELECT xmin::text FROM public.lagebild_section
          WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND section='today')` : sql``}
      ) AS revision
    `.execute(this.db)
    return result.rows[0]!.revision
  }

  /** Enrich only saved event identities with stored owner-scoped provenance; never sync or select new events. */
  private async calendarEventContexts(scope:LagebildScope,items:Record<string,any>[]):Promise<Record<string,any>[]> {
    const id=(ref:unknown)=>typeof ref==='string' && /^(?:calendar_event:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref)
      ? ref.replace(/^calendar_event:/,''):null
    const refs=(item:Record<string,any>):string[]=>[...new Set([item.ref??item.id,...(Array.isArray(item.source_refs)?item.source_refs:[]),
      ...(Array.isArray(item.source_variants)?item.source_variants.flatMap(refs):[])].filter((ref):ref is string=>typeof ref==='string'))]
    const ids=[...new Set(items.flatMap(refs).flatMap(ref=>id(ref)??[]))]
    const contexts=await readCalendarEventContexts(this.db,scope,ids)
    const enrich=(item:Record<string,any>):Record<string,any>=>{
      const aliases=refs(item),primary=id(item.ref??item.id)
      const fallback=unknownCalendarEventContext({
        provider:typeof item.provider==='string'?item.provider:null,
        account_id:typeof item.source_account_id==='string'?item.source_account_id:null,
        calendar_id:typeof item.calendar_container_id==='string'?item.calendar_container_id:null,
        calendar_name:typeof item.calendar_name==='string'?item.calendar_name:null,
        provider_calendar_id:typeof item.provider_calendar_id==='string'?item.provider_calendar_id:null,
        ...(item.source&&typeof item.source==='object'?item.source:{}),
      })
      const context=primary?contexts.get(primary):undefined
      const variants=Array.isArray(item.source_variants)?item.source_variants.map(enrich):[]
      return {...item,...context?.display,source:context?.source??fallback.source,
        own_response_status:context?.own_response_status??(context?null:'unknown'),own_response_changed_at:context?.own_response_changed_at??null,
        ...(aliases.length>1||variants.length?{source_variants:aliases.map(ref=>{
          const known=variants.find(variant=>(variant.ref??variant.id)===ref)
          const key=id(ref),value=key?contexts.get(key):undefined
          const {source_variants:_,...base}=item
          return {...base,...known,...value?.display,ref,source_refs:[ref],...(value??unknownCalendarEventContext()),
            ...(value?.source.calendar_name?{calendar_name:value.source.calendar_name}:{})}
        })}:{}),
      }
    }
    return items.map(enrich)
  }

  private async calendarPayload(scope:LagebildScope,payload:Record<string,any>):Promise<Record<string,any>> {
    const items=Array.isArray(payload.items)?payload.items:[],tests=Array.isArray(payload.test_items)?payload.test_items:[]
    const withDays=(item:Record<string,any>):Record<string,any>=>{
      const scheduled=item.is_all_day?item.start_date:item.start_at
      const membership=scheduled&&typeof payload.from_day==='string'&&typeof payload.time_zone==='string'
        ? calendarDays({is_all_day:item.is_all_day,start_date:item.start_date,end_date:item.end_date,start_time:item.start_at,end_time:item.end_at},payload.from_day,payload.time_zone).days:item.days
      return {...item,days:membership,...(Array.isArray(item.source_variants)?{source_variants:item.source_variants.map(withDays)}:{})}
    }
    const enriched=(await this.calendarEventContexts(scope,[...items,...tests])).map(withDays)
    return {...payload,items:enriched.slice(0,items.length),test_items:enriched.slice(items.length)}
  }

  /** Stored sections; Today consumes important_mail.payload.hint_candidates before legacy composition. */
  async compose(scope: LagebildScope, now: Date, timeZone: string, config: BriefingBuildScope = defaultBriefingBuildScope()): Promise<LagebildPayload> {
    this.assertScope(scope)
    const preference=await this.db.selectFrom('user_preferences').select('ui_locale').where('user_id','=',scope.userId).executeTakeFirst()
    const displayLocale=normalizeBrowserLocale(preference?.ui_locale)??DEFAULT_UI_LOCALE
    const storedRows = await this.db.selectFrom('lagebild_section').select(['section','as_of','stale_since','state','payload'])
      .where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId)
      .where('section','in',[...TODAY_SOURCE_SECTIONS]).execute()
    const rows=await markSavedTestObjectTree(this.db,scope.tenantId,storedRows)
    const parts: TodayResponse['parts'] = Object.fromEntries(TODAY_SOURCE_SECTIONS.map(section =>
      [section, todayPart(rows.find(row => row.section === section), now)]))
    const mail = rows.find(row => row.section === 'important_mail')
    parts.hints = object(mail?.payload).saved_hints ? {...parts.important_mail!} : todayPart(undefined, now)
    // Do not spread source payloads: traces, starters and test rows never enter this carrier.
    const mailPayload = mail?.payload as LagebildPayload | null | undefined
    const applied = storedBriefingScope(mailPayload)
    const enabled = applied?.sections.hints !== false
    const hintTypes = applied?.hint_types ?? config.hint_types
    const saved = (mailPayload?.hint_candidates??mailPayload?.saved_hints) as LagebildPayload | undefined
    const hintRows = enabled && saved ? projectSavedBriefingHints(saved, hintTypes).items : []
    const hints = hintRows.filter(item => !isTestMarker(item.sentence)).map(item => ({
      ref: item.ref, type: item.type, sentence: item.sentence,
      source_refs: Array.isArray(item.source_refs) ? item.source_refs : [],
      ...(typeof item.link_ref === 'string' ? {link_ref:item.link_ref} : {}),
    }))
    const notifications = new NotificationService(this.db)
    const summary=await notifications.readStoredSummary(scope)
    const bellAsOf=new Date().toISOString()
    const integration_issues=summary.open_integration_issues
    // Reuse Legacy's exact current Ask/info reader; never reconcile or mutate on this build.
    const {StartService}=await import('../StartService')
    const attention=await new StartService(this.db).readAttentionSection(scope)
    const attentionItems=attention.items.map(item=>({...item,metadata:{...item.metadata,is_test:isTodayTest(item)}}))
    const attentionAsOf=new Date().toISOString()
    const infos=await notifications.readOpenSaraInfos(scope)
    const infoAsOf=new Date().toISOString()
    const readyResults=await notifications.readTodayResultReady({...scope,to:now.toISOString()})
    const resultAsOf=new Date().toISOString()
    const {readBackgroundDeliveredDocuments}=await import('../read-adapters/BackgroundWorkReadAdapter')
    const preparedSource=await readBackgroundDeliveredDocuments(this.db,{...scope,window:{to:now.toISOString()}})
    const prepared=projectTodayPrepared(preparedSource.records)
    parts.prepared={as_of:now.toISOString(),stale_since:null,state:preparedSource.status==='complete'?'ready':'unavailable',
      limitations:preparedSource.status==='complete'?(prepared.length?['PREPARED_MATTER_UNKNOWN']:[]):['PREPARED_SOURCE_UNAVAILABLE']}
    const preparedTests=projectTodayPrepared(preparedSource.records.filter(isTodayTest),true)
    const infoItems:TodayBriefItem[]=[], infoTests:typeof attentionItems=[]
    let withheldInfos=0,withheldInfoTests=0,systemInfos=0
    const {readBackgroundSourceObject}=infos.length||readyResults.length?await import('../read-adapters/BackgroundWorkReadAdapter'):{readBackgroundSourceObject:undefined}
    for(const info of infos){
      const test=isTodayTest(info)
      if(info.metadata?.provenance?.actor==='proactive_scheduler' && !test){systemInfos++;continue}
      const linked = info.metadata?.question_key
        ? (typeof info.metadata.source_ref === 'string' ? [info.metadata.source_ref] : [])
        : [...new Set([info.metadata?.source_ref, info.entity_type && info.entity_id ? `${info.entity_type}:${info.entity_id}` : null]
          .filter((ref): ref is string => typeof ref === 'string' && /^(email_message|email_thread|task|note|atomic_unit|calendar_event|contact|person|company|asset|outbound_draft):[0-9a-f-]{36}$/i.test(ref)))]
      let readable=true
      for(const ref of linked)if(!await readBackgroundSourceObject!(this.db,scope,ref)){readable=false;break}
      if(!readable){withheldInfos++;if(test)withheldInfoTests++;continue}
      if(test){infoTests.push({id:`sara_info:${info.id}`,kind:'info',title:info.title,reason:info.body??'',href:info.href,metadata:{...info.metadata,is_test:true,notification_id:info.id}} as typeof attentionItems[number]);continue}
      const entry=projectTodaySaraInfo(info)
      if(entry)infoItems.push(entry)
    }
    parts.sara_info={as_of:infoAsOf,stale_since:null,state:'ready',...(withheldInfos?{limitations:['SARA_INFO_SOURCE_DETAILS_WITHHELD']}:{} )}
    const resultReceipts:Array<UserNotificationDTO & {source_refs:string[]}>=[]
    const resultObjects=readyResults.length?await (await import('../read-adapters/BackgroundWorkReadAdapter')).readBackgroundSourceObjects(this.db,scope,readyResults.flatMap(receipt=>receipt.entity_type&&receipt.entity_id?[`${receipt.entity_type}:${receipt.entity_id}`]:[])):new Map()
    let withheldResults=0,withheldResultSummaries=0
    for(const receipt of readyResults){
      const ref=receipt.entity_type && receipt.entity_id?`${receipt.entity_type}:${receipt.entity_id}`:null
      const source=ref?resultObjects.get(ref):undefined
      if(!source?.title){withheldResults++;continue}
      if(source.result_text_withheld)withheldResultSummaries++
      resultReceipts.push({...receipt,title:source.title,href:source.href,body:source.result_text??null,
        source_refs:[...new Set([ref!,...(source.source_refs??[])])],
        metadata:{...receipt.metadata,...(source.is_test?{is_test:true,test_marker_reason:source.test_marker_reason}:{}),...(source.status?{source_status:source.status}:{})},
        ...(source.is_test?{is_test:true,test_marker_reason:source.test_marker_reason}:{})})
    }
    parts.result_ready={as_of:resultAsOf,stale_since:null,state:'ready',...((withheldResults||withheldResultSummaries)?{limitations:[...(withheldResults?['RESULT_SOURCE_DETAILS_WITHHELD']:[]),...(withheldResultSummaries?['RESULT_SUMMARY_CONTAINS_IDENTIFIERS']:[])]}:{} )}
    const deliveries = await notifications.readOpenTaskNeedsYou(scope)
    const askIds = [...new Set(deliveries.map(row => row.metadata?.ask_id).filter((id): id is string => typeof id === 'string' && !!id))]
    const questions = askIds.length ? await loadOpenTaskHumanQuestions(this.db, {...scope,askIds}) : []
    const byAsk = new Map(questions.map(question => [question.ask_id,question]))
    const callItems = deliveries.flatMap(row => {
      const item = taskQuestionItem(row, byAsk.get(row.metadata?.ask_id))
      return item ? [item] : []
    })
    parts.call = {as_of:now.toISOString(),state:'ready',stale_since:null}
    parts.integration_issues = {as_of:now.toISOString(),state:'ready',stale_since:null}
    const savedMail=object(mailPayload)
    const waitingMailEnabled=applied?.sections.important_mail!==false && savedMail.enabled!==false
    const selectedMail=waitingMailEnabled?projectBriefingSection('important_mail',{...savedMail,items:savedMail.items??[],test_items:savedMail.test_items??[],source_refs:savedMail.source_refs??[],limitations:savedMail.limitations??[]} as LagebildPayload)?.items??[]:[]
    const mailItems=selectedMail.filter(ordinary).flatMap(source=>{const entry=projectTodayWaitingMail(source);return entry?[entry]:[]})
    const unassessedMail=selectedMail.filter(source=>ordinary(source) && !source.reply_judgment?.ref).length
    parts.mail_waiting={...parts.important_mail!,...(unassessedMail?{limitations:[...(parts.important_mail?.limitations??[]),'WAITING_MAIL_JUDGMENT_UNAVAILABLE']}:{} )}
    const atHand = atHandProjection(rows,now,timeZone)
    const workforce=employeeProjection(rows)
    const learningSource=await readTodayAtomicLearnings(this.db,scope,now,workforce.visitContext?.last_visit_at)
    const learningProjection=projectTodayLearnings(learningSource.items.filter(item=>ordinary(item)&&!isTestMarker(item.summary)),learningSource.receipts,learningSource.subjects)
    const employees = {...workforce,...learningProjection}
    parts.start_learnings={as_of:now.toISOString(),state:'ready',stale_since:null}
    if(learningSource.modelOnlyCount)parts.start_learnings.limitations=[...(parts.start_learnings.limitations??[]),'MODEL_ONLY_ATOMIC_LEARNINGS_EXCLUDED']
    if(learningSource.unverifiedCount)parts.start_learnings.limitations=[...(parts.start_learnings.limitations??[]),'ATOMIC_LEARNING_EVIDENCE_UNVERIFIED']
    employees.refs.push(...learningProjection.learningRefs)
    const doneProjection=projectTodayDone({background:object(object(savedSourcePayload(rows,'background')).inventory).items??object(savedSourcePayload(rows,'background')).items??[],completed:object(savedSourcePayload(rows,'completed')).items??[],results:resultReceipts,now,timeZone,lastVisitAt:employees.visitContext?.last_visit_at})
    if(employees.unknownWork)parts.start_workforce={...parts.start_workforce!,limitations:[...(parts.start_workforce?.limitations??[]),'WORKFORCE_ORIGIN_NOT_SAVED']}
    if(employees.learningCounts.excluded_task_digest_count)parts.start_learnings={...parts.start_learnings!,limitations:[...(parts.start_learnings?.limitations??[]),'LEGACY_TASK_DIGEST_EXCLUDED']}
    if(employees.learningCounts.excluded_legacy_count)parts.start_learnings={...parts.start_learnings!,limitations:[...(parts.start_learnings?.limitations??[]),'LEGACY_LEARNINGS_EXCLUDED']}
    if(employees.learningCounts.excluded_not_current_count)parts.start_learnings={...parts.start_learnings!,limitations:[...(parts.start_learnings?.limitations??[]),'NONCURRENT_ATOMIC_LEARNINGS_EXCLUDED']}
    if(employees.learningCounts.language_unknown_count)parts.start_learnings={...parts.start_learnings!,limitations:[...(parts.start_learnings?.limitations??[]),'LEARNING_SOURCE_LANGUAGE_UNKNOWN']}
    const calendarRow=rows.find(row=>row.section==='calendar')
    const calendarPayload=await this.calendarPayload(scope,object(calendarRow?.payload))
    const completeOverlapHints=saved && parts.hints?.state==='ready' && parts.calendar?.state==='ready' && object(saved.composition).state!=='unavailable' && saved.version===BRIEFING_HINT_VIEW_VERSION &&
      typeof saved.calendar_signature==='string' && saved.calendar_signature===calendarPayload.hint_source_signature ? hints:undefined
    const calendar=projectSavedCalendar(calendarPayload,now,{locale:displayLocale,savedOverlapHints:completeOverlapHints,calendarState:parts.calendar!.state})
    const calendarRangeDays=calendar.dateLabel && typeof calendarPayload.through_day==='string'
      ? Math.max(0,Math.min(7,Math.round((Date.parse(calendarPayload.through_day+'T12:00:00Z')-Date.parse(calendar.dateLabel+'T12:00:00Z'))/86400000))) : 0
    const day={...emptyTodayPage(now,timeZone).day,...(calendar.dateLabel?{dateLabel:calendar.dateLabel,
      coverage:{from_day:calendar.dateLabel,through_day:calendarPayload.through_day,time_zone:calendarPayload.time_zone,
        requested_next_days:7,available_next_days:calendarRangeDays,complete_next_day_range:calendarRangeDays===7 && parts.calendar!.state==='ready' && !(calendarPayload.limitations?.length)}}:{}),
      events:calendar.events,nextDays:calendar.nextDays}
    if(calendarRow && !calendar.dateLabel && parts.calendar?.state==='ready')parts.calendar.state='unavailable'
    const overlaps=projectSavedTodayOverlaps({calendar:calendarRow?calendarPayload:null,
      savedHints:saved?{...saved,items:hints,test_items:[],enabled}:null,calendarState:parts.calendar!.state,hintsState:parts.hints!.state})
    const suppressedHints=new Set(overlaps.suppressed_hint_refs??[])
    const enrichedHints=hints.filter(hint=>!suppressedHints.has(hint.ref)).map(hint=>{
      if(hint.type!=='overlap')return hint
      const source=overlaps.conflicts.filter(conflict=>conflict.id===hint.ref)
      const state=source.some(conflict=>conflict.state!=='ready')?source.find(conflict=>conflict.state!=='ready')!.state:source.length?'ready':overlaps.state
      return {...hint,overlap_state:state,conflicts:overlapCharts(source)}
    })
    const overlapItems=enrichedHints.filter(hint=>hint.type==='overlap').map(hint=>({
      ...projectTodayEntry({kind:'overlap',source:hint}),chip:{tone:'you',text:'Überschneidung'},
      ...('overlap_state' in hint?{overlap_state:hint.overlap_state}:{}),
      ...('conflicts' in hint && hint.conflicts?.length?{conflicts:hint.conflicts}:{}),
    }))
    const criticalInfoRefs=new Set(infos.filter(info=>info.metadata?.urgency==='time_critical').map(info=>`notification:${info.id}`))
    const orderedEntries=[...infoItems.filter(item=>criticalInfoRefs.has(item.ref!)),...callItems,...infoItems.filter(item=>!criticalInfoRefs.has(item.ref!)),...mailItems,...overlapItems,...prepared.map(todayPreparedEntry),...doneProjection.done.map(todayDoneEntry)]
    const page = todayBriefPageSchema.parse({...emptyTodayPage(now, timeZone),day, atHand:atHand.atHand,prepared,items:groupTodayMailEntries(orderedEntries),hints:enrichedHints,integration_issues,work:employees.work,learned:employees.learned,done:doneProjection.done,background_history:doneProjection.history,evening:{summary:'',done_count:doneProjection.todayDone.length,groups:doneProjection.todayDone.length?[{label:'Heute erledigt',rows:doneProjection.todayDone.map(item=>({ref:item.ref,text:item.title,href:item.href,at:item.at}))}]:[],tomorrow:[]},
      ...(employees.sinceCount !== undefined
        ? {work_since_last_visit_count:employees.sinceCount,work_visit_context:employees.visitContext} : {}),
      hint_types:Object.fromEntries(LAGEBILD_HINT_TYPES.map(({id}) => [id, hintTypes[id] !== false]))})
    const sourceLabels=await readTodaySourceLabels(this.db,scope,todayEntrySourceRefs(page.items))
    page.items=projectTodayEntrySources(page.items,sourceLabels,displayLocale,timeZone)
    page.counts=todayPageCounts(page)
    const inventorySections=['tasks','completed','calendar','important_mail','background','weekly_priorities','start_workforce','start_context','start_continue']
    const inventoryLimits=inventorySections.filter(section=>{
      const payload=object(savedSourcePayload(rows,section))
      if(payload.enabled===false || (config.sections as Record<string,boolean>)[section]===false)return false
      return payload.inventory_scope!=='no_age_limit_v1' || !['ready'].includes(parts[section]?.state??'pending')
    }).map(section=>`INVENTORY_NOT_COMPLETE:${section}`)
    if(enabled&&parts.hints?.state!=='ready')inventoryLimits.push('INVENTORY_NOT_COMPLETE:hints')
    if(preparedSource.status!=='complete')inventoryLimits.push('INVENTORY_NOT_COMPLETE:prepared')
    page.absence=projectTodayAbsence({page,calendar:projectTodayCalendarCopies(object(object(savedSourcePayload(rows,'calendar')).inventory).items??object(savedSourcePayload(rows,'calendar')).items??[]),expiredPriorities:object(savedSourcePayload(rows,'weekly_priorities')).expired_weekly_priorities??[],now,timeZone,lastVisitAt:employees.visitContext?.last_visit_at??null,
      complete:inventoryLimits.length===0,limitations:inventoryLimits})
    const testRows=rows.map(row=>{const payload=object(row.payload),inventory=object(payload.inventory)
      return ['background','calendar'].includes(row.section)&&inventory.complete===true?{...row,payload:{...payload,items:inventory.items??[],test_items:inventory.test_items??[]}}:row})
    const tests=todaySavedTests(testRows,hintTypes,enabled,[...attentionItems.filter(item=>item.kind!=='info'),...infoTests])
    const testOverlaps=projectSavedTodayOverlaps({calendar:calendarRow?{...calendarPayload,briefing_scope:{...object(calendarPayload.briefing_scope),test_data:'collapsed'}}:null,
      savedHints:saved?{...saved,items:[],test_items:enabled?projectSavedBriefingHints(saved,hintTypes).test_items:[],enabled}:null,calendarState:parts.calendar!.state,hintsState:parts.hints!.state,includeTests:true})
    const suppressedTestHints=new Set(testOverlaps.suppressed_hint_refs??[])
    const removedTestHints=tests.test_items.filter(item=>item.section==='hints' && item.ref && suppressedTestHints.has(item.ref)).length
    const resultTests=readyResults.filter(row=>isTodayTest(row)||resultObjects.get(`${row.entity_type}:${row.entity_id}`)?.is_test===true)
    const testCounts={...tests.test_counts,prepared:preparedTests.length,result_ready:resultTests.length,...(withheldInfoTests?{sara_info_withheld:withheldInfoTests}:{}),hints:Math.max(0,(tests.test_counts.hints??0)-removedTestHints)}
    const resultTestItems=resultReceipts.filter(isTodayTest).map(row=>({section:'result_ready',ref:`notification:${row.id}`,title:row.title,...(row.test_marker_reason?{test_marker_reason:row.test_marker_reason}:{}),...(row.body?{text:row.body}:{}),...(row.href?{href:row.href}:{}),source_refs:[`notification:${row.id}`,...row.source_refs]}))
    const decoratedTests=[...tests.test_items,...preparedTests.map(row=>({section:'prepared',ref:row.ref,title:row.title,href:row.href,source_refs:todayPreparedEntry(row).source_refs??[]})),...resultTestItems].filter(item=>item.section!=='hints' || !item.ref || !suppressedTestHints.has(item.ref)).map(item=>{
      const facts=item.section==='hints'?testOverlaps.conflicts.filter(conflict=>conflict.id===item.ref):[]
      return facts.length?{...item,overlap_state:facts.find(conflict=>conflict.state!=='ready')?.state??'ready',
        conflicts:overlapCharts(facts)}:item
    })
    const attentionTests=attentionItems.filter(item=>item.metadata?.is_test===true)
    const attentionQuestions=attentionItems.filter(item=>item.metadata?.is_test!==true && item.id.startsWith('task_question:'))
    const backgroundMeta=object(object(rows.find(row=>row.section==='background')?.payload).background)
    const source_counts={workforce:{as_of:parts.start_workforce?.as_of??null,...employees.workCounts},learnings:{as_of:parts.start_learnings?.as_of??null,...employees.learningCounts},result_ready:{as_of:resultAsOf,receipt_count:readyResults.length,source_withheld_count:withheldResults},
      background_done:{as_of:parts.background?.as_of??null,visible_count:doneProjection.backgroundDoneCount,withheld_count:typeof backgroundMeta.withheld_count==='number'?backgroundMeta.withheld_count:doneProjection.withheld,history_count:doneProjection.history.length,...(typeof backgroundMeta.total_count==='number'?{total_count:backgroundMeta.total_count}:{}),...(typeof backgroundMeta.remaining_count==='number'?{remaining_count:backgroundMeta.remaining_count}:{}),...(typeof backgroundMeta.href==='string'?{href:backgroundMeta.href}:{})},sara_info:{as_of:infoAsOf,open_count:infos.length,admitted_count:infoItems.length,test_count:infos.filter(isTodayTest).length,system_count:systemInfos,withheld_count:withheldInfos},
      mail_waiting:{as_of:parts.important_mail?.as_of??null,scope:'selected_important_mail' as const,verified_required_count:mailItems.length,unassessed_count:unassessedMail},page:{as_of:now.toISOString(),counts:page.counts},
      bell:{as_of:bellAsOf,unread_count:summary.unread_count,new_count:summary.new_count,test_count:summary.test_count,
        active_issue_count:summary.active_issue_count,toast_pending_count:summary.toast_pending_count},
      attention:{as_of:attentionAsOf,total_count:attentionItems.length,ordinary_count:attentionItems.length-attentionTests.length,
        test_count:attentionTests.length,task_question_count:attentionQuestions.length}}
    const source_refs = [...new Set([...sourceLabels.map(row=>row.admission_ref).filter((ref):ref is string=>typeof ref==='string'),...preparedSource.records.flatMap(row=>row.source_refs??[]),...(Array.isArray(calendarPayload.source_refs)?calendarPayload.source_refs:[]),...calendar.events.flatMap(item=>item.source_refs),...calendar.nextDays.flatMap(item=>item.event_refs),...decoratedTests.flatMap(item=>item.source_refs),...hints.flatMap(item => item.source_refs),
      ...integration_issues.map(item => `notification:${item.id}`),
      ...[...callItems,...infoItems,...mailItems].flatMap(item => [...(item.source_refs ?? []),item.ref!]),...atHand.refs,...employees.refs,...doneProjection.done.flatMap(item=>item.source_refs),...doneProjection.history.flatMap(item=>item.source_refs)])] as string[]
    return projectTodayDisplayDates({items:[],test_items:decoratedTests,collapsed_test_count:Object.values(testCounts).reduce((sum,count)=>sum+count,0),source_refs,limitations:[],time_zone:timeZone,today:{page,parts,test_counts:testCounts,source_counts}},displayLocale,timeZone)
  }

  /** Saved sections plus owner-scoped stored calendar provenance; no initializer, provider sync or rebuild. */
  async read(scope: LagebildScope, options:{includeTests?:boolean;locale?:string}={}): Promise<TodayResponse> {
    this.assertScope(scope)
    const storedRows = await this.db.selectFrom('lagebild_section').select([
      'section',
      // The calendar agenda uses the selected rows. Its item-level references still
      // feed the visibility projection; inventory and change history belong to Briefing.
      sql<LagebildPayload>`CASE
        WHEN section='calendar' AND jsonb_typeof(payload)='object' THEN jsonb_build_object(
          'items',payload->'items',
          'test_items',payload->'test_items',
          'collapsed_test_count',payload->'collapsed_test_count',
          'time_zone',payload->'time_zone',
          'from_day',payload->'from_day',
          'through_day',payload->'through_day',
          'limitations',payload->'limitations',
          'briefing_scope',payload->'briefing_scope'
        )
        WHEN section IN ('today','tasks') THEN payload
      END`.as('payload'),
      'as_of','state','stale_since',
    ]).where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId)
      .where('section','in',['today',...TODAY_SOURCE_SECTIONS]).execute()
    const visibility=await projectCurrentCalendarVisibility(this.db,scope,storedRows)
    const rows=await markSavedTestObjectTree(this.db,scope.tenantId,visibility.value)
    const row=rows.find(row=>row.section==='today')
    const now = new Date(), payload = object(row?.payload), stored = object(payload.today)
    const registryProjection=projectRegistryTodayPage(stored.page)
    const excludedRefs=[...registryProjection.tests,...(Array.isArray(payload.test_items)?payload.test_items:[])].flatMap((item:any)=>[item.ref,item.id,...(item.source_refs??[])].filter((ref):ref is string=>typeof ref==='string'))
    excludedRefs.push(...visibility.disabledRefs)
    const parsed = todayBriefPageSchema.safeParse(registryProjection.page)
    if(parsed.success)parsed.data=await projectBriefNotificationStates(this.db,scope,parsed.data,now)
    if(parsed.success)parsed.data=projectSystemC(parsed.data,payload.system_c,excludedRefs)
    if(parsed.success){
      const preparedDates=new Map((parsed.data.prepared??[]).map(item=>[`prepared:${item.key}`,
        earliestTodayCardDate(item.revision_created_at,item.at,...item.older.flatMap(revision=>[revision.revision_created_at,revision.at]))]))
      parsed.data.items=parsed.data.items.map(item=>({...item,card_date_at:earliestTodayCardDate(
        todayItemCardDate(item),preparedDates.get(item.id))}))
    }
    if(parsed.success)parsed.data.items=projectTodayFactChecks(parsed.data.items,await readTodayFactChecks(this.db,scope,todayFactCheckIds(parsed.data.items)))
    if(parsed.success)parsed.data.counts=todayPageCounts(parsed.data)
    const savedCalendar=rows.find(row=>row.section==='calendar')
    if(parsed.success && savedCalendar?.payload){
      const calendar=projectSavedCalendar(await this.calendarPayload(scope,object(savedCalendar.payload)),now,{locale:normalizeBrowserLocale(options.locale)??DEFAULT_UI_LOCALE,calendarState:savedCalendar.state})
      parsed.data.day.events=calendar.events
      parsed.data.day.nextDays=calendar.nextDays
    }
    if(parsed.success && !savedCalendar?.payload){
      const next=parsed.data.day.nextDays.flatMap(day=>day.events??[])
      const enriched=await this.calendarEventContexts(scope,[...parsed.data.day.events,...next])
      const dayCount=parsed.data.day.events.length
      parsed.data.day.events=enriched.slice(0,dayCount) as TodayBriefPage['day']['events']
      let offset=dayCount
      parsed.data.day.nextDays=parsed.data.day.nextDays.map(day=>{
        if(!day.events)return day
        const events=enriched.slice(offset,offset+day.events.length);offset+=day.events.length
        return {...day,events:events as TodayBriefPage['day']['events']}
      })
    }
    if(parsed.success && rows.some(row=>row.section==='tasks')){
      parsed.data.atHand.tasks=atHandProjection(rows,now,isValidTimeZone(payload.time_zone)?payload.time_zone:DEFAULT_TIME_ZONE).atHand.tasks
      parsed.data.counts=todayPageCounts(parsed.data)
    }
    const knownTests=Array.isArray(payload.test_items)?payload.test_items:[]
    const knownRefs=new Set(knownTests.map((item:any)=>item.ref))
    const extraRegistryTests=[...new Map(registryProjection.tests.filter((item:any)=>typeof (item.ref??item.id)==='string' && !knownRefs.has(item.ref??item.id))
      .map((item:any)=>[item.ref??item.id,item] as const)).values()]
      .map((item:any)=>({section:'registry',ref:item.ref??item.id,title:item.title??item.label??'',test_marker_reason:item.test_marker_reason,source_refs:item.source_refs??[item.ref??item.id]}))
    if(extraRegistryTests.length){
      payload.test_items=[...knownTests,...extraRegistryTests]
      stored.test_counts={...object(stored.test_counts),registry:extraRegistryTests.length}
      payload.collapsed_test_count=Number(payload.collapsed_test_count??0)+extraRegistryTests.length
    }
    const locale=normalizeBrowserLocale(options.locale)??DEFAULT_UI_LOCALE
    const timeZone=isValidTimeZone(payload.time_zone)?payload.time_zone:DEFAULT_TIME_ZONE
    const testsKnown=stored.test_counts && typeof stored.test_counts==='object'
    const tests=options.includeTests && Array.isArray(payload.test_items)?payload.test_items:[]
    if(parsed.success){
      const savedZone=parsed.data.day.coverage?.time_zone
      const calendarZone=isValidTimeZone(savedZone)?savedZone:timeZone
      const day = parsed.data.day
      const date = day.coverage?.from_day ?? localDay(now,calendarZone)
      const first=localDayStart(date,calendarZone), last=localDayStart(addDay(date,1),calendarZone)
      const hidden=(visibility.hiddenSlots??[]).flatMap(slot=>{
        const start=slot.start_at?.getTime()??(slot.start_date?localDayStart(slot.start_date,calendarZone):NaN)
        const end=slot.end_at?.getTime()??(slot.end_date?localDayStart(addDay(slot.end_date,1),calendarZone):NaN)
        if(!(start<last && end>first))return []
        return [{busy:slot.busy,start:start<=first?0:localMinute(start,calendarZone),end:end>=last?1440:localMinute(end,calendarZone)}]
      })
      if(hidden.length) {
        const busy=hidden.filter(slot=>slot.busy)
        const overlaps=(slot:{start:number;end:number})=>busy.some(other=>other!==slot && other.start<slot.end && other.end>slot.start)
        day.hidden={count:hidden.length,overlaps:busy.filter(slot=>overlaps(slot) ||
          day.events.some(event=>event.own_response_status!=='declined' && event.start<slot.end && event.end>slot.start)).length}
        if(day.freeSlot && overlaps(day.freeSlot)){delete day.freeSlot;delete day.freeSlotAdvice}
      } else delete day.hidden
      parsed.data.day.events=parsed.data.day.events.map(event=>({...event,...(event.end_at?{done:Date.parse(event.end_at)<now.getTime()}:
        event.all_day && event.end_date?{done:localDayStart(addDay(event.end_date,1),calendarZone)<now.getTime()}:{} )}))
    }
    if(parsed.success)parsed.data.day.nextDays=parsed.data.day.nextDays.map(day=>{
      if(!day.date_iso)return day
      const date=new Date(`${day.date_iso}T12:00:00Z`)
      return {...day,weekday:new Intl.DateTimeFormat(locale,{weekday:'short',timeZone:'UTC'}).format(date),
        date:new Intl.DateTimeFormat(locale,{day:'numeric',month:'short',timeZone:'UTC'}).format(date)}
    })
    const localize=(conflict:NonNullable<TodayBriefItem['conflicts']>[number])=>({...conflict,
        ...(conflict.date_iso?{day:new Intl.DateTimeFormat(locale,{weekday:'short',day:'numeric',month:'short',timeZone:'UTC'}).format(new Date(`${conflict.date_iso}T12:00:00Z`))}:{}),
        ...(conflict.choice_keys?{choices:locale==='de'?['A verschieben','B verschieben','So lassen']:['Move A','Move B','Keep as is']}:{}),
        ...(conflict.duration_minutes!==undefined?{overlapLabel:locale==='de'?`${new Intl.NumberFormat('de-AT',{maximumFractionDigits:1}).format(conflict.duration_minutes)} Min. Überschneidung`:`${new Intl.NumberFormat('en-GB',{maximumFractionDigits:1}).format(conflict.duration_minutes)} min overlap`}:{})})
    if(parsed.success){
      const localizeSources=(item:TodayBriefItem):TodayBriefItem=>({...item,sources:item.sources.map(source=>({...source,meta:source.meta_at?todaySourceMeta(source,locale,timeZone):source.meta})),...(item.source_entries?{source_entries:item.source_entries.map(localizeSources)}:{})})
      parsed.data.items=parsed.data.items.map(localizeSources)
      parsed.data.items=parsed.data.items.map(item=>({...item,...(item.time_at?{time:todayInfoDisplayText(item.time_at,locale,timeZone),time_label:todayInfoDisplayText(item.time_at,locale,timeZone)}:{}),...(item.entry_kind==='sara_info'?{paragraphs:item.paragraphs.map(paragraph=>todayInfoDisplayText(paragraph,locale,timeZone)),...(item.chip?{chip:{...item.chip,text:locale==='de'?'Info von SARA':'Info from SARA'}}:{})}:{}),...(item.waiting_since?{waiting_label:(locale==='de'?'Wartet seit ':'Waiting since ')+new Intl.DateTimeFormat(locale,{dateStyle:'medium',timeStyle:'short',timeZone}).format(new Date(item.waiting_since)),...(item.chip?{chip:{...item.chip,text:locale==='de'?'Antwort nötig':'Reply needed'}}:{})}:{}),...(item.entry_kind==='overlap'&&item.chip?{chip:{...item.chip,text:locale==='de'?'Überschneidung':'Overlap'}}:{}),...(item.conflicts?{conflicts:item.conflicts.map(localize)}:{})}))
      parsed.data.hints=parsed.data.hints?.map(hint=>({...hint,...(hint.conflicts?{conflicts:hint.conflicts.map(localize)}:{})}))
    }
    if(parsed.success){
      parsed.data.background_history=parsed.data.background_history?.map(item=>({...item,...(item.kind==='knowledge'&&item.title_is_fallback?{title:item.tool==='knowledge_correct'?(locale==='de'?'Wissenseintrag korrigiert':'Knowledge entry corrected'):(locale==='de'?'Wissenseintrag gespeichert':'Knowledge entry saved')}:{})}))
      parsed.data.evening.groups=parsed.data.evening.groups.map(group=>({...group,label:locale==='de'?'Heute erledigt':'Done today',rows:group.rows.map(item=>({...item,...(item.at?{meta:new Intl.DateTimeFormat(locale,{hour:'2-digit',minute:'2-digit',hourCycle:'h23',timeZone}).format(new Date(item.at))}:{})}))}))
    }
    if(parsed.success)parsed.data.work=parsed.data.work.map(item=>({...item,
      ...(item.metadata?.origin==='autonomy_tick'?{line:locale==='de'?'Arbeit an verknüpften Quellen':'Work on linked sources'}:{}),
      ...(item.status?{summary:(locale==='de'?{running:'Läuft',paused:'Pausiert',needs_input:'Wartet auf deine Antwort',completed:'Abgeschlossen',failed:'Fehlgeschlagen'}:{running:'Running',paused:'Paused',needs_input:'Waiting for your answer',completed:'Completed',failed:'Failed'})[item.status]}:{})}))
    if(parsed.success&&parsed.data.absence){
      parsed.data.absence=refreshTodayAbsence(parsed.data.absence,now,timeZone)
      const localizeDeadline=(entry:NonNullable<TodayBriefPage['absence']>['other_entries'][number])=>({...entry,...(entry.deadline_expired&&entry.deadline_at?{deadline_label:(locale==='de'?'Frist am ':'Deadline on ')+new Intl.DateTimeFormat(locale,{dateStyle:'medium',timeZone:/^\d{4}-\d{2}-\d{2}$/.test(entry.deadline_at)?'UTC':timeZone}).format(new Date(entry.deadline_at))+(locale==='de'?' verstrichen':' passed')}:{})})
      parsed.data.absence={...parsed.data.absence,days:parsed.data.absence.days.map(day=>({...day,entries:day.entries.map(localizeDeadline)})),other_entries:parsed.data.absence.other_entries.map(localizeDeadline)}
    }
    const sourceCounts=object(stored.source_counts)
    const counts=parsed.success?parsed.data.counts:undefined
    const count_notes=counts && sourceCounts.bell ? Object.fromEntries(Object.entries(counts)
      .map(([key,count])=>[key,{reason:'different_populations',differs_in_saved_snapshot:count!==sourceCounts.bell.active_issue_count || count!==sourceCounts.bell.unread_count,text:locale==='de'
        ? 'Dieser Chip zählt die Einträge seines gespeicherten Abschnitts. Die Glocke unterscheidet offene Hinweise und ungelesene Ergebnisse. Beide Ansichten haben einen eigenen Stand.'
        : 'This chip counts entries in its saved section. The bell distinguishes open issues and unread results. Each view has its own snapshot.'}])):undefined
    const visitContext=parsed.success?parsed.data.work_visit_context:undefined
    const sinceVisitCount=parsed.success?parsed.data.work_since_last_visit_count:undefined
    if(count_notes && visitContext)count_notes.work_since_last_visit={reason:'different_populations',
      differs_in_saved_snapshot:visitContext.legacy_count!==undefined && visitContext.legacy_count!==sinceVisitCount,
      text:locale==='de' ? (visitContext.last_visit_at
        ? 'Heute zählt nur zugeordnete Arbeit mit Start oder Erstellung nach dem gespeicherten Besuch. Legacy kann Statusänderungen älterer Läufe mitzählen.'
        : 'Es ist kein letzter Besuch gespeichert. Ältere Läufe werden deshalb nicht als seit dem letzten Besuch gezählt; Legacy kann sie mitzählen.')
        : (visitContext.last_visit_at ? 'Today counts only attributed work started or created after the saved visit. Legacy may count status changes of older runs.'
        : 'No last visit is saved. Older runs therefore do not count as since the last visit; Legacy may include them.')}
    const outer = todayPart(row ? {...row,section:'today'} : undefined, now)
    // New content in a section marks Today stale. While it is not, every section still holds what this
    // page was made from, so its present stand counts and not the one at the time of composing.
    const standOf = (part: string, section: string): Record<string, any> => {
      const prior = object(object(stored.parts)[part]), source = rows.find(row => row.section === section)
      return row && !row.stale_since && ['ready','stale'].includes(prior.state) && source?.state === 'ready' && source.as_of &&
        Date.parse(prior.as_of) <= new Date(source.as_of).getTime()
        ? {...prior,as_of:iso(source.as_of),stale_since:iso(source.stale_since),state:'ready'} : prior
    }
    const parts = Object.fromEntries(TODAY_SOURCE_SECTIONS.map(section => {
      const prior = standOf(section, section)
      return [section, todayPart(prior.as_of ? {section,as_of:prior.as_of,stale_since:prior.stale_since ?? null,
        state:prior.state ?? 'pending',payload:{...payload,limitations:prior.limitations}} : undefined, now)]
    })) as TodayResponse['parts']
    const hints = standOf('hints', 'important_mail')
    const call = object(object(stored.parts).call)
    parts.call = todayPart(call.as_of ? {section:'call',as_of:call.as_of,stale_since:call.stale_since ?? null,
      state:call.state ?? 'pending',payload} : undefined, now)
    const issues = object(object(stored.parts).integration_issues)
    parts.integration_issues = todayPart(issues.as_of ? {section:'integration_issues',as_of:issues.as_of,stale_since:issues.stale_since ?? null,
      state:issues.state ?? 'pending',payload} : undefined, now)
    parts.hints = todayPart(hints.as_of ? {section:'hints',as_of:hints.as_of,stale_since:hints.stale_since ?? null,
      state:hints.state ?? 'pending',payload} : undefined, now)
    for(const section of ['sara_info','mail_waiting','result_ready','prepared']){
      const prior=section==='mail_waiting'?standOf(section,'important_mail'):object(object(stored.parts)[section])
      parts[section]=todayPart(prior.as_of?{section,as_of:prior.as_of,stale_since:prior.stale_since??null,state:prior.state??'pending',payload:{...payload,limitations:prior.limitations}}:undefined,now)
    }
    if(parsed.success && (parts.calendar?.state!=='ready' || parts.calendar.limitations?.length))
      parsed.data.day.nextDays=parsed.data.day.nextDays.filter(day=>day.empty!==true)
    let editorialRun=todayEditorialRunSchema.safeParse(payload.system_c_run)
    if(!editorialRun.success)editorialRun=todayEditorialRunSchema.safeParse(await readLatestSystemCEditorialRun(this.db,scope))
    return todayResponseSchema.parse(projectTodayDisplayDates({...(editorialRun.success?{editorial_run:editorialRun.data}:{}),page:parsed.success ? parsed.data : emptyTodayPage(now,timeZone),
      ...(process.env.SARA_DEPLOYMENT_MODE==='foss' && object(payload.system_c_request).trigger==='on_demand'
        ? {editorial_status:'preparing' as const} : {}),
      ...(stored.source_counts?{source_counts:stored.source_counts}:{}),...(count_notes?{count_notes}:{}),
      ...(testsKnown?{test_count:payload.collapsed_test_count,test_counts:stored.test_counts}:{}),
      ...(options.includeTests?{test_items:tests.map((item:any)=>({...item,
        ...(item.source_type==='sara.info'&&typeof item.text==='string'?{display_text:todayInfoDisplayText(item.text,locale,timeZone)}:{}),...(Array.isArray(item.conflicts)?{conflicts:item.conflicts.map(localize)}:{})}))}:{}),locale,time_zone:timeZone,
      ...outer, state:row && !parsed.success && row.state !== 'pending' ? 'unavailable' : outer.state, parts, source_reads:0},locale,timeZone))
  }
}
