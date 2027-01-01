import {z} from 'zod'
import {
  proposedEffectSchema,todayBackgroundHistoryItemSchema,todayEditorialMatterSchema,todayEditorialSectionSchema,todayEditorialHistoryReasonSchema,isValidTimeZone,
  type TodayBackgroundHistoryItem,type TodayBriefItem,type TodayBriefPage,type TodayBriefSectionKey,type TodayBriefSourceKind,
} from '@sara/contracts'
import {isMailboxMatter,type SystemCLayer,type SystemCResolvedMatter,type SystemCResolvedSource} from './SystemCResolve'
import {localDay} from '../lagebild/semantics'
import {distinctSystemCOptions,systemCDayPart} from './SystemCGuards'
import {todayPageCounts,todayWorkSinceVisit} from './TodayCounters'
import {isTodayTest} from './TodayTestProjection'
import {earliestTodayCardDate,todayItemCardDate} from './TodayCardDate'
import {projectCurrentTodayEntry,todayMailboxSubject} from './TodayEntryProjection'

const refs=z.array(z.string().min(1))
const stamp=z.string().datetime({offset:true})
const source=z.object({handle:z.number().int().positive(),ref:z.string().min(1),href:z.string().nullable(),title:z.string(),kind:z.string(),at:z.string().nullable(),source_refs:refs,artifact_ref:z.string().optional(),role:z.string().nullable()})
// markSavedTestObjectTree annotates even a non-test effect with is_test: false.
// Validate its proposal separately while keeping the annotated tree for exclusion below.
const projectedEffect=z.preprocess(value=>{
  if(!value||typeof value!=='object'||Array.isArray(value))return value
  const {is_test,test_marker_reason,...proposal}=value as Record<string,unknown>
  if(typeof is_test!=='boolean')return value
  if(test_marker_reason!==undefined&&(!is_test||typeof test_marker_reason!=='string'))return value
  return proposal
},proposedEffectSchema)
const matter=todayEditorialMatterSchema.omit({effects:true}).extend({proposed_effects:z.array(projectedEffect).optional(),title:z.string().min(1),source_refs:refs.min(1),source_handles:z.array(z.number().int().positive()),items:z.array(source),category_label:z.string(),primary_refs:refs.optional(),editorial_run_id:z.string().uuid().optional(),entry_revision:z.string().regex(/^[a-f0-9]{64}$/).optional(),card_date_at:stamp.nullable().optional()}).strip()
/** A stored layer is data, not a trusted type assertion. No Zod effects enter the tool graph. */
const layerSchema=z.object({
  unavailable_refs:refs.optional(),
  withdrawn_sources:z.array(z.enum(['deleted','access','unavailable'])).optional(),
  version:z.literal(1),input_hash:z.string().min(1),editorial_built_at:stamp,
  local_day:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),time_zone:z.string().optional(),
  greeting:z.object({text:z.string().min(1),intro:z.string().optional(),source_refs:refs.min(1),reused_from:stamp.optional()}).nullable(),
  sections:z.record(todayEditorialSectionSchema,z.object({editorial_built_at:stamp,input_hash:z.string().min(1),matters:z.array(matter)})),
  calendar_judgments:z.array(z.object({event_sources:refs.min(2),is_personal_conflict:z.boolean().nullable()})),
  history:z.array(z.object({source_refs:refs,primary_refs:refs.optional(),reason_code:todayEditorialHistoryReasonSchema,
    expired_entry:todayBackgroundHistoryItemSchema.optional()})),covered_refs:refs,
})
// P1: fix is reserved for SARA's own errors from the canonical correction queue.
export const SYSTEM_C_DESIGNED_SECTIONS:Readonly<Record<SystemCResolvedMatter['section'],TodayBriefSectionKey>>=Object.freeze({decision:'call',important:'know',prepared:'prep',good_to_know:'know',communication:'know',calendar:'know',tasks:'know'})
type EditorialItem=TodayBriefItem&Pick<SystemCResolvedMatter,'why_shown'|'expected_action'|'action_text'|'urgency'|'importance'>&{editorial_built_at:string}
const identity=(item:TodayBriefItem)=>item.ref??item.id
const primaryRefs=(item:SystemCResolvedMatter)=>(item as SystemCResolvedMatter&{primary_refs?:string[]}).primary_refs??item.items.map(source=>source.ref)
const ownRefs=(item:{ref?:string;id?:string;source_refs?:string[]})=>[item.ref??item.id,...(item.source_refs??[])].filter((ref):ref is string=>typeof ref==='string')
function sourceKind(item:SystemCResolvedSource):TodayBriefSourceKind {
  return item.kind==='Original-E-Mail'?'email':item.kind==='Vorbereitetes Blatt'?'file':['Termin','Kalender','Kalenderserie'].includes(item.kind)?'event':item.kind==='Offene Aufgabe'?'task':item.kind==='Wissen'?'knowledge':'receipt'
}
function rawEntries(items:TodayBriefItem[]):TodayBriefItem[]{
  return items.flatMap(item=>[item,...rawEntries(item.source_entries??[])])
}
function marked(value:unknown):boolean {return !!value&&typeof value==='object'&&isTodayTest(value as Record<string,any>)}

function currentRawPage(raw:TodayBriefPage):TodayBriefPage {
  const items=raw.items.map(projectCurrentTodayEntry)
  if(items.every((item,index)=>item===raw.items[index]))return raw
  const page={...raw,items}
  page.counts=todayPageCounts(page)
  return page
}

function withoutDeadlineSources(item:TodayBriefItem,covered:ReadonlySet<string>):TodayBriefItem[] {
  const children=item.source_entries
  const isCovered=covered.has(identity(item))
  if(!children?.length)return isCovered?[]:[item]
  const kept=children.flatMap(child=>withoutDeadlineSources(child,covered))
  // The merged heading and prose may still include a covered child. Keep the surviving originals.
  return !isCovered&&kept.length===children.length&&kept.every((child,index)=>child===children[index])?[item]:kept
}

function appendHistory(page:TodayBriefPage,entries:TodayBackgroundHistoryItem[]):TodayBriefPage {
  if(!entries.length)return page
  const existing=page.background_history??[]
  const retained=entries.map(entry=>({...entry,is_since_last_visit:todayWorkSinceVisit(entry.at,page.work_visit_context?.last_visit_at)}))
  const background_history=[...new Map([...existing,...retained].map(entry=>[entry.ref,entry] as const)).values()]
  return {...page,background_history}
}

/** Recheck the expiration instant on each response, including responses served from the shared read. */
export function projectSystemCDeadlineClock(page:TodayBriefPage,now:Date):TodayBriefPage {
  const items:TodayBriefItem[]=[],expired:TodayBackgroundHistoryItem[]=[]
  for(const item of page.items){
    if(!item.deadline_at||!(Date.parse(item.deadline_at)<=now.getTime())){
      items.push(item)
      continue
    }
    const statement=item.paragraphs.join('\n\n')
    expired.push({ref:item.id,kind:'info',title:item.title,href:item.href??null,
      at:item.card_date_at??item.editorial_built_at??item.deadline_at,tool:null,source_refs:item.source_refs??[],
      ...(statement?{statement}:{}),is_since_last_visit:false})
  }
  if(!expired.length)return page
  return appendHistory({...page,items,counts:todayPageCounts({...page,items})},expired)
}

/** Read-time C edition over the authorized raw inventory. */
export function projectSystemC(savedRaw:TodayBriefPage,storedLayer:unknown,excludedRefs:readonly string[]=[],now:Date=new Date()):TodayBriefPage {
  let raw=currentRawPage(savedRaw)
  if(!layerSchema.safeParse(storedLayer).success)return raw
  // Keep the original marked tree: schema parsing would strip current registry annotations.
  const layer=storedLayer as SystemCLayer
  // A removed editorial card must not reveal the same mail again through its underlying raw row.
  if(layer.unavailable_refs?.length){
    const denied=new Set(layer.unavailable_refs)
    const allowed=(item:{id?:string;ref?:string;source_refs?:string[]})=>!ownRefs(item).some(ref=>denied.has(ref))
    const visible=(item:TodayBriefItem):boolean=>allowed(item)&&!item.sources?.some(source=>source.ref&&denied.has(source.ref))
      &&(!item.source_entries||item.source_entries.every(visible))
    raw={...raw,items:raw.items.filter(visible),background_history:raw.background_history?.filter(allowed),
      hints:raw.hints?.filter(allowed)}
  }
  const keys=new Set<string>(),all=Object.values(layer.sections).flatMap(bucket=>bucket.matters)
  for(const [section,bucket] of Object.entries(layer.sections))for(const item of bucket.matters){
    if(item.section!==section||keys.has(item.matter_key)||item.items.some(source=>!item.source_refs.includes(source.ref))||primaryRefs(item).some(ref=>!item.source_refs.includes(ref)))return raw
    keys.add(item.matter_key)
  }
  const testRefs=new Set<string>([...excludedRefs,...(layer.unavailable_refs??[])])
  const collectTests=(node:unknown)=>{
    if(Array.isArray(node)){node.forEach(collectTests);return}
    if(!node||typeof node!=='object')return
    if(marked(node))ownRefs(node as {ref?:string;id?:string;source_refs?:string[]}).forEach(ref=>testRefs.add(ref))
    Object.values(node).forEach(collectTests)
  }
  collectTests(storedLayer)
  for(const item of all){
    if(marked(item))ownRefs(item).forEach(ref=>testRefs.add(ref))
    for(const source of item.items)if(marked(source))ownRefs(source).forEach(ref=>testRefs.add(ref))
  }
  const rawSources=rawEntries(raw.items)
  const findRaw=(ref:string)=>rawSources.find(item=>identity(item)===ref)
  const activeMailboxRefs=new Set(rawSources.filter(todayMailboxSubject).map(identity))
  const kept=new Set(all.filter(item=>!marked(item)&&!item.source_refs.some(ref=>testRefs.has(ref))&&!item.items.some(marked)
    &&!item.proposed_effects?.some(effect=>marked(effect)||testRefs.has(effect.target_ref)||
      effect.source_refs.some(ref=>testRefs.has(ref))||effect.retained_refs.some(ref=>testRefs.has(ref)))
    &&(isMailboxMatter(item) ? primaryRefs(item).some(ref=>activeMailboxRefs.has(ref))
      : !primaryRefs(item).some(ref=>activeMailboxRefs.has(ref)))))
  const history=layer.history as Array<SystemCLayer['history'][number]&{primary_refs?:string[]}>
  if(history.some(item=>item.primary_refs?.some(ref=>!item.source_refs.includes(ref))||
    item.expired_entry?.source_refs.some(ref=>!item.source_refs.includes(ref))))return raw
  const retainedHistory=history.filter(item=>!marked(item)&&!marked(item.expired_entry)&&!item.source_refs.some(ref=>testRefs.has(ref)))
  // An editorial history placement is not evidence that the reader answered a mail.
  // Only cards still admitted by the current waiting-mail projection can survive it.
  const activeRefs=new Set(activeMailboxRefs)
  if(process.env.SARA_DEPLOYMENT_MODE==='foss')for(const item of rawSources){
    if(item.entry_kind==='mail'&&item.source_refs?.some(ref=>ref.startsWith('email_reply_judgment:')))activeRefs.add(identity(item))
  }
  const deadlineRefs=new Set([...retainedHistory.flatMap(item=>item.expired_entry?item.primary_refs??[]:[]),
    ...[...kept].flatMap(item=>item.deadline_at?primaryRefs(item):[])].filter(ref=>!activeRefs.has(ref)))
  const covered=new Set([...kept].flatMap(primaryRefs).concat(retainedHistory.flatMap(item=>(item.primary_refs??[]).filter(ref=>!activeRefs.has(ref)))))
  const expiredEntries=retainedHistory.flatMap(item=>item.expired_entry?[item.expired_entry]:[])
  const cards:EditorialItem[]=[]
  for(const bucket of Object.values(layer.sections))for(const item of bucket.matters){
    if(!kept.has(item))continue
    const primarySourceRefs=primaryRefs(item)
    const matchedSources=primarySourceRefs.flatMap(ref=>findRaw(ref)??[])
    const matched=matchedSources[0]
    if(isMailboxMatter(item)&&matched){
      cards.push({...matched,id:`editorial:${item.matter_key}`, editorial_built_at:bucket.editorial_built_at,
        why_shown:item.why_shown,expected_action:item.expected_action,action_text:item.action_text,urgency:item.urgency,importance:item.importance,
        ...(item.editorial_run_id?{entry_ref:item.matter_key,editorial_run_id:item.editorial_run_id,entry_revision:item.entry_revision}:{})})
      continue
    }
    const primary=item.items.find(source=>primarySourceRefs.includes(source.ref))??item.items[0]
    const options=distinctSystemCOptions(item.options)
    const hasSameSourceChoices=primarySourceRefs.length===1||matchedSources.some(source=>{
      const sourceOptions=distinctSystemCOptions(source.decision_options??[])
      return options.every(option=>sourceOptions.some(candidate=>candidate.label===option.label&&candidate.action_kind===option.action_kind))
    })
    const decision=item.section==='decision'&&options.length>=2&&
      (item.item_kinds?item.item_kinds.includes('decision'):hasSameSourceChoices)
    const section=item.section==='decision'&&!decision?'good_to_know':item.section
    const target=SYSTEM_C_DESIGNED_SECTIONS[section]
    const taskQuestion=matchedSources.find(source=>source.entry_kind==='task_question')
    const itemKinds=item.section==='decision'&&!decision
      ? [taskQuestion?'task':'information'] as const
      : item.item_kinds
    const entries=item.items.flatMap(catalogue=>{
      const original=findRaw(catalogue.ref)
      const {source_entries:_children,...shell}=original??{} as TodayBriefItem
      const entry:TodayBriefItem={...shell,id:`editorial-source:${catalogue.ref}`,ref:catalogue.ref,section:original?.section??target,title:catalogue.title,
        ...(catalogue.href?{href:catalogue.href}:{}),mark:original?.mark??{kind:'icon',source:sourceKind(catalogue),name:catalogue.title},
        paragraphs:original?.paragraphs??[],basis:original?.basis??{kind:'unchecked',source:'SARA'},actions:original?.actions??[],
        source_refs:[...new Set([catalogue.ref,...catalogue.source_refs,...(original?.source_refs??[])])],
        sources:original?.sources??[{kind:sourceKind(catalogue),name:catalogue.title,meta:catalogue.role??'',ref:catalogue.ref}]}
      // Existing grouped source bodies remain complete and verbatim, not reduced to their summary.
      return [entry,...rawEntries(original?.source_entries??[]).filter(child=>!marked(child))]
    })
    // A cited raw source need not have been nested by the model. Keep its full native body too.
    for(const ref of primaryRefs(item))if(!item.items.some(entry=>entry.ref===ref)){
      const original=findRaw(ref)
      if(original)for(const entry of rawEntries([original])){
        const {source_entries:_children,...shell}=entry
        if(!marked(entry))entries.push(shell)
      }
    }
    const uniqueEntries=[...new Map(entries.map(entry=>[identity(entry),entry])).values()]
    const decisionQuestion=decision?matched?.decision_question??item.action_text:null
    const sameText=(value:string)=>value.normalize('NFKC').trim().replace(/\s+/gu,' ').replace(/\p{P}+$/gu,'').toLocaleLowerCase('de')
    const expectedText=item.action_text&&(!decisionQuestion||sameText(item.action_text)!==sameText(decisionQuestion))?item.action_text:null
    const ref=primarySourceRefs[0]??item.source_refs[0]
    const targetHref=taskQuestion?.href??primary?.href??matched?.href
    cards.push({id:`editorial:${item.matter_key}`,...(ref?{ref}:{}),
      ...(targetHref?{href:targetHref}:{}),...(taskQuestion?{entry_kind:'task_question' as const}:{}),
      section:target,title:item.title,mark:matched?.mark??{kind:'icon',source:primary?sourceKind(primary):'note',name:item.category_label},
      kicker:item.category_label,paragraphs:item.summary?[item.summary]:[],basis:matched?.basis??{kind:'unchecked',source:'SARA'},actions:[],
      ...(item.deadline?{time:item.deadline,time_label:item.deadline}:{}),source_refs:[...item.source_refs],
      ...(itemKinds?{item_kinds:[...itemKinds]}:{}),
      ...(item.deadline_status?{deadline_status:item.deadline_status}:{}),
      ...(item.deadline_at?{deadline_at:item.deadline_at}:{}),
      ...(item.deadline_date?{deadline_date:item.deadline_date}:{}),
      ...(item.deadline_time_zone?{deadline_time_zone:item.deadline_time_zone}:{}),
      ...(item.subscription_state?.search_complete===false?{subscription_search_incomplete:true as const}:{}),
      sources:item.items.map(entry=>({kind:sourceKind(entry),name:entry.title,meta:entry.role??'',ref:entry.ref})),
      source_entries:uniqueEntries,decision_options:decision?options:[],
      card_date_at:earliestTodayCardDate(item.card_date_at,bucket.editorial_built_at,
        ...primaryRefs(item).flatMap(ref=>{
          const entry=findRaw(ref)
          return entry?[todayItemCardDate(entry)]:[]
        }),
        ...item.items.filter(source=>['B-Ergebnis','Today-Info','Vorbereitetes Blatt'].includes(source.kind)).map(source=>source.at)),
      ...(decision?{decision_question:decisionQuestion,decision_primary_refs:item.primary_refs}:{}),
      ...(item.proposed_effects?.length?{has_proposed_effects:true as const}:{}),
      ...(item.editorial_run_id?{entry_ref:item.matter_key,editorial_run_id:item.editorial_run_id,...(item.entry_revision?{entry_revision:item.entry_revision}:{})}:{}),...(expectedText?{expected_text:expectedText}:{}),why_shown:item.why_shown,expected_action:item.expected_action,action_text:item.action_text,urgency:item.urgency,importance:item.importance,
      editorial_built_at:bucket.editorial_built_at})
  }
  // Shared supporting refs (e.g. a company) never hide a different primary source.
  const fullyCovered=(item:TodayBriefItem):boolean=>covered.has(identity(item))&&(!item.source_entries?.length||item.source_entries.every(fullyCovered))
  const notPersonal=(sourceRefs:readonly string[])=>layer.calendar_judgments.some(judgment=>judgment.is_personal_conflict===false&&judgment.event_sources.every(ref=>sourceRefs.includes(ref)))
  const remaining=raw.items.flatMap(item=>item.section==='done'||item.section==='fix'?[item]:withoutDeadlineSources(item,deadlineRefs))
    .map(projectCurrentTodayEntry)
    .filter(item=>(item.entry_kind!=='overlap'||!notPersonal(item.source_refs??[]))&&(item.section==='done'||item.section==='fix'||!fullyCovered(item)))
  const greeting=layer.greeting?.text.trim()&&!marked(layer.greeting)&&!layer.greeting.source_refs.some(ref=>testRefs.has(ref))?layer.greeting.text:null
  const greetingAt=layer.greeting?.reused_from??layer.editorial_built_at
  const currentGreeting=localDay(greetingAt,'Europe/Vienna')===localDay(now,'Europe/Vienna')&&systemCDayPart(greetingAt)===systemCDayPart(now.toISOString())
  const zone=isValidTimeZone(layer.time_zone)?layer.time_zone:'Europe/Vienna'
  // Reused text keeps its original day, even when a new edition carries it forward.
  const textDay=layer.greeting?.reused_from?localDay(greetingAt,zone):layer.local_day??localDay(greetingAt,zone)
  const sameDay=textDay===localDay(now,zone)
  const reusedAt=layer.greeting?.reused_from??(!currentGreeting||!sameDay?greetingAt:undefined)
  const intro=greeting?layer.greeting?.intro:undefined
  // Decided 2026-12-13 00:14 Vienna: the last intro stays after midnight until a new edition replaces it; editorial_greeting_reused_at
  // carries its original time, so the page labels it as an older edition and never presents it as a new-day introduction.
  // The raw deterministic greeting and original Stand remain available.
  const page:TodayBriefPage={...raw,...(raw.hints?{hints:raw.hints.filter(hint=>hint.type!=='overlap'||!notPersonal(hint.source_refs))}:{}),
    ...(layer.withdrawn_sources?.length?{withdrawn_sources:layer.withdrawn_sources}:{}),
    items:[...cards,...remaining],editorial_greeting:greeting??undefined,editorial_greeting_reused_at:greeting?reusedAt:undefined,editorial_intro:intro,summary:greeting?(intro===undefined?[greeting]:intro?[intro]:[]):raw.summary}
  page.counts=todayPageCounts(page)
  return projectSystemCDeadlineClock(appendHistory(page,expiredEntries),now)
}
