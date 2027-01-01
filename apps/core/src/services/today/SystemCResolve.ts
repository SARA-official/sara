import { systemCEntryIdentity, type SystemCSourceBinding } from './SystemCEntryState'
import type {ProposedEffect,TodayBackgroundHistoryItem,TodayEditorialMatter,TodayEditorialSection} from '@sara/contracts'
import {systemCOperationTarget,systemCStableJson,type SystemCInput,type SystemCHandle} from './SystemCInput'
import {SYSTEM_C_SECTIONS,distinctSystemCOptions,systemCEditorialGreetingFailures,systemCSubjectKey,type SystemCGuardResult} from './SystemCGuards'
import {earliestTodayCardDate} from './TodayCardDate'
export interface SystemCResolvedSource {handle:number;ref:string;href:string|null;title:string;kind:string;at:string|null;source_refs:string[];artifact_ref?:string}
export type SystemCResolvedMatter=Omit<TodayEditorialMatter,'effects'|'items'|'source_refs'|'primary_source'|'context_sources'|'deadline_evidence'|'deadline_uncertain'|'subscription_evidence'>&{decision_origin?:NonNullable<SystemCHandle['decision_origin']>;proposed_effects?:ProposedEffect[];source_refs:string[];source_handles:number[];primary_refs:string[];editorial_run_id?:string;entry_revision?:string;source_bindings?:SystemCSourceBinding[];owner_peer_keys?:string[];items:Array<SystemCResolvedSource&{role:string|null}>;category_label:string;card_date_at?:string|null}
export interface SystemCLayer {
  unavailable_refs?:string[]
  withdrawn_sources?:Array<'deleted'|'access'|'unavailable'>
  version:1;input_hash:string;content_hash?:string;editorial_built_at:string;local_day?:string;time_zone?:string;
  greeting:{text:string;intro?:string;source_refs:string[];reused_from?:string}|null;
  sections:Record<TodayEditorialSection,{editorial_built_at:string;input_hash:string;matters:SystemCResolvedMatter[]}>;
  calendar_judgments:Array<{event_sources:string[];is_personal_conflict:boolean|null}>;
  history:Array<{source_refs:string[];primary_refs:string[];reason_code:string;expired_entry?:TodayBackgroundHistoryItem}>;covered_refs:string[]
}
const mailboxMatterPrefix = 'mailbox-warning:'
export function isMailboxMatter(matter: Pick<SystemCResolvedMatter, 'matter_key' | 'primary_subject_keys'>) {
  return matter.matter_key.startsWith(mailboxMatterPrefix) && matter.primary_subject_keys?.[0]?.startsWith('integration_account:') === true
}
const primaryOf = (entry:SystemCResolvedMatter) => entry.primary_refs??entry.items.map(source=>source.ref)
const categories:Record<TodayEditorialSection,string>={decision:'Entscheidung',important:'Wichtig',good_to_know:'Gut zu wissen',prepared:'Vorbereitet',communication:'Kommunikation',calendar:'Kalender',tasks:'Aufgaben'}
const time=(at:string|null)=>{
  if(!at)return null
  const local=/^(\d{2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2})$/.exec(at)
  const n=Date.parse(local?`${local[3]}-${local[2]}-${local[1]}T${local[4]}:${local[5]}:00Z`:at)
  return Number.isFinite(n)?n:null
}
function newest(items:Array<SystemCResolvedSource&{role:string|null}>) {
  const slots=items.flatMap((x,i)=>time(x.at)!==null?[i]:[]),dated=slots.map(i=>items[i]).sort((a,b)=>time(b.at)!-time(a.at)!)
  slots.forEach((slot,i)=>{items[slot]=dated[i]});return items
}
/** Retain a valid greeting across day changes, preserving its original edition time. */
export function systemCGreetingForDay(greeting:SystemCLayer['greeting'],builtAt:string,_now:string,locale?:SystemCInput['editorial_locale']):SystemCLayer['greeting'] {
  const origin=greeting?.reused_from??builtAt
  return greeting?.text.trim()&&greeting.source_refs.length
    &&systemCEditorialGreetingFailures(greeting,locale).length===0?{...greeting,reused_from:origin}:null
}
/** Handle identities, hrefs and every nested title come only from the frozen Core catalogue. */
export function resolveSystemC(input:SystemCInput,guard:SystemCGuardResult,now:string,previous:SystemCLayer|null=null,fallbackGreeting:SystemCLayer['greeting']=null):SystemCLayer|null {
  if(!guard.ok||!guard.editorial)return previous
  const editorial=guard.editorial
  const refs=(handles:number[])=>[...new Set(handles.flatMap(h=>{const x=input.handle_map[h];return x?[x.ref,...x.source_refs]:[]}))]
  const sourceCardDate=(handle:number)=>{
    const source=input.handle_map[handle], row=source.original??{}
    const hasSourceTime=['sara_info','task_question','mail'].includes(String(row.entry_kind))
    return earliestTodayCardDate(row.card_date_at,row.created_at,row.revision_created_at,
      row.received_at,source.kind==='B-Ergebnis'?row.displayed_at:undefined,
      source.kind==='Vorbereitetes Blatt'?row.at:undefined,hasSourceTime?row.time_at:undefined)
  }
  const resolve=(handle:number):SystemCResolvedSource=>{
    const h: SystemCHandle=input.handle_map[handle]
    return {handle,ref:h.ref,href:h.href,title:h.title,kind:h.kind,at:h.at,source_refs:[h.ref,...h.source_refs],...(typeof h.original.artifact_ref==='string'?{artifact_ref:h.original.artifact_ref}:{})}
  }
  const mailboxHandles=new Set(input.packet.sources.filter(source=>source.kind==='Today-Info'&&
    source.item_kinds?.includes('warning')&&source.item_kinds.includes('task')&&
    systemCSubjectKey(input,source.source).startsWith('integration_account:')).map(source=>source.source))
  const mailboxMatters=[...mailboxHandles].map((handle):SystemCResolvedMatter=>{
    const item=resolve(handle), source=input.handle_map[handle], row=source.original
    return {...systemCEntryIdentity([source]),matter_key:`${mailboxMatterPrefix}${item.ref}`,section:'important',
      category_label:categories.important,title:item.title,summary:row.paragraphs.join('\n\n'),
      why_shown:'',expected_action:'review',action_text:null,deadline:null,urgency:'normal',importance:'normal',
      source_handles:[handle],primary_refs:[item.ref],source_refs:refs([handle]),items:[{...item,role:null}],options:[],
      item_kinds:['warning','task'],primary_subject_keys:[systemCSubjectKey(input,handle)],deadline_at:null,card_date_at:sourceCardDate(handle)}
  })
  const matters=editorial.matters.flatMap((m):SystemCResolvedMatter[]=>{
    const {effects,primary_source,context_sources,deadline_evidence:_deadline,deadline_uncertain:_uncertain,
      subscription_evidence:_subscription,items,source_refs,...facts}=m
    const context=new Set(context_sources??[])
    const primary=[...new Set([...(primary_source===undefined?[]:[primary_source]),...source_refs.filter(handle=>!context.has(handle))])]
    if(primary.some(handle=>mailboxHandles.has(handle)))return []
    const ordered=[...new Set([...primary,...source_refs])].filter(handle=>!mailboxHandles.has(handle))
    const entries=newest(items.filter(item=>!mailboxHandles.has(item.source_ref)).map(item=>({...resolve(item.source_ref),role:item.role})))
    const first=primary_source===undefined?undefined:input.handle_map[primary_source]
    if(first?.kind==='Kalenderserie'&&m.matter_key==='series-'+first.original.series_master_id)
      facts.title=first.title
    if(first&&!entries.some(item=>item.ref===first.ref))entries.unshift({...resolve(primary_source!),role:null})
    // Keep the offer on its own entry. A shared context citation can support multiple entries.
    if(effects?.length)for(const handle of ordered){
      if(!entries.some(item=>item.handle===handle))entries.push({...resolve(handle),role:null})
    }
    // A series and its representative occurrence can both be cited. Keep every
    // handle for the audit, with one link to the same event in the visible sources.
    for(const series of entries.filter(entry=>entry.kind==='Kalenderserie')){
      const index=entries.findIndex(entry=>entry.kind==='Termin'&&entry.ref===series.ref)
      if(index<0)continue
      const [event]=entries.splice(index,1)
      series.source_refs=[...new Set([...series.source_refs,...event.source_refs])]
      series.role=[...new Set([series.role,event.role].filter(Boolean))].join(' · ')||null
    }
    // Overlap hints are presentation identities. Their cited real event
    // references are the evidence that the approval reader can re-authorize.
    // Keep the synthetic handle and both originals on the published matter.
    const evidence=[...new Set(ordered.flatMap(handle=>{
      const item=input.handle_map[handle]
      if(item.ref.startsWith('lagebild_hint:overlap:')){
        const events=item.source_refs.filter(ref=>ref.startsWith('calendar_event:'))
        if(new Set(events).size>=2)return events
      }
      return [item.ref]
    }))]
    const proposed_effects=effects?.map(({target,retained,...effect}):ProposedEffect=>{
      const source=input.handle_map[target]
      const task=source.kind==='Offene Aufgabe'&&effect.kind!=='task_create'?source.original:null
      const before=task&&({task_due:task.due_at,task_start:task.start_at,task_priority:task.priority,
        task_status:task.status,task_title:source.title} as Record<string,unknown>)[effect.kind]
      const reason=source.kind==='Kalenderserie'?(effect.kind===source.original.candidate?.kind?source.original.candidate:
        effect.kind==='email_draft'?source.original.recommended_draft:null):null
      return {...effect,target_ref:systemCOperationTarget(source,effect.kind)!,
        source_refs:evidence,
        retained_refs:retained.map(handle=>input.handle_map[handle].ref),
        ...(reason?{reason_code:reason.reason_code}:{}),
        before:typeof before==='string'?before:null,updated_at:task?.updated_at??null}
    })
    return [{...facts,...(first?.decision_origin&&facts.section==='decision'?{decision_origin:first.decision_origin}:{}),
      ...(proposed_effects?.length?{proposed_effects}:{}),...systemCEntryIdentity(primary.map(handle=>input.handle_map[handle])),
      source_handles:ordered,primary_refs:[...new Set(primary.map(handle=>input.handle_map[handle].ref))],
      source_refs:refs(ordered),category_label:categories[m.section],
      card_date_at:earliestTodayCardDate(...primary.map(sourceCardDate)),items:entries}]
  })
  for(const retained of input.owner_retained_matters??[]){
    // A renamed proposal with the identical full primary-source revision cannot bypass an owner's state.
    // Previously distinct matters sharing those same sources keep their own keys.
    const aliases=matters.filter(matter=>matter.matter_key!==retained.matter_key&&matter.entry_revision===retained.entry_revision&&!(retained.owner_peer_keys??[]).includes(matter.matter_key))
    const current=matters.find(matter=>matter.matter_key===retained.matter_key)
    for(const alias of aliases)matters.splice(matters.indexOf(alias),1)
    if(!current)matters.push(aliases.length?{...aliases[0],matter_key:retained.matter_key,editorial_run_id:retained.editorial_run_id,owner_peer_keys:retained.owner_peer_keys}:retained)
  }
  const retainedRefs=new Set((input.owner_retained_matters??[]).flatMap(matter=>primaryOf(matter)))
  const reached=new Set([...editorial.matters.flatMap(m=>m.source_refs),...editorial.history.flatMap(h=>h.source_refs)])
  for(const source of input.packet.sources.filter(s=>s.kind==='Vorbereitetes Blatt'&&!reached.has(s.source)&&!retainedRefs.has(input.handle_map[s.source].ref))){
    const item=resolve(source.source)
    matters.push({...systemCEntryIdentity([input.handle_map[source.source]]),matter_key:`source-${source.source}`,section:'prepared',category_label:categories.prepared,title:item.title,summary:String(input.handle_map[source.source].original.summary??input.handle_map[source.source].original.paragraphs?.join('\n')??source.summary),
      why_shown:'Das vorbereitete Blatt ist als Quelle verfügbar.',expected_action:'none',action_text:null,deadline:null,urgency:'normal',importance:'normal',
      source_handles:[source.source],primary_refs:[item.ref],source_refs:refs([source.source]),items:[{...item,role:null}],options:[],
      item_kinds:['information'],primary_subject_keys:[systemCSubjectKey(input,source.source)],deadline_at:null,card_date_at:sourceCardDate(source.source)})
  }
  const sections=Object.fromEntries(SYSTEM_C_SECTIONS.map(section=>[section,
    {editorial_built_at:now,input_hash:input.input_hash,matters:[]}])) as SystemCLayer['sections']
  const admitted=new Map(input.packet.sources.map(source=>[input.handle_map[source.source].ref,source.source]))
  const usedKeys=new Set<string>(),usedSubjects=new Set<string>()
  const put=(matter:SystemCResolvedMatter,builtAt=now,inputHash=input.input_hash)=>{
    const legacy=matter.item_kinds===undefined
    const options=matter.section==='decision'?distinctSystemCOptions(matter.options):[]
    const decision=matter.section==='decision'&&options.length>=2
    const staleDecision=matter.section==='decision'&&!decision
    const section=staleDecision?(matter.expected_action==='none'?'good_to_know':'tasks'):matter.section
    const task=matter.expected_action!=='none'&&matter.expected_action!=='attend'
    const kinds:NonNullable<SystemCResolvedMatter['item_kinds']>=decision?['decision']:
      section==='important'?(task?['warning','task']:['warning']):task?['task']:['information']
    const primary_refs=primaryOf(matter)
    const handle=primary_refs.map(ref=>admitted.get(ref)).find(source=>source!==undefined)
    const subject=matter.primary_subject_keys?.[0]??(handle===undefined?primary_refs[0]:systemCSubjectKey(input,handle))
    if(!subject||usedKeys.has(matter.matter_key)||usedSubjects.has(subject))return
    usedKeys.add(matter.matter_key);usedSubjects.add(subject)
    const bucket=sections[section]
    if(!bucket.matters.length){bucket.editorial_built_at=builtAt;bucket.input_hash=inputHash}
    bucket.matters.push({...matter,section,primary_refs,options:decision?options:[],
      category_label:staleDecision?categories[section]:matter.category_label,
      item_kinds:legacy||staleDecision?kinds:matter.item_kinds,primary_subject_keys:[subject],deadline_at:matter.deadline_at??null})
  }
  for(const entry of mailboxMatters)put(entry)
  for(const section of SYSTEM_C_SECTIONS){
    const bucket=guard.invalid_sections.includes(section)?previous?.sections[section]:undefined
    if(bucket)for(const entry of bucket.matters){
      if(!isMailboxMatter(entry))put(entry,bucket.editorial_built_at,bucket.input_hash)
    }
    else for(const entry of matters.filter(entry=>entry.section===section&&!isMailboxMatter(entry)))put(entry)
  }
  const history:SystemCLayer['history']=editorial.history.flatMap(h=>{
    const handles=h.source_refs.filter(handle=>!mailboxHandles.has(handle))
    return handles.length?[{...h,primary_refs:[...new Set(handles.map(ref=>input.handle_map[ref].ref))],source_refs:refs(handles)}]:[]
  })
  const visibleSubjects=new Set<string>()
  const currentMatters=Object.values(sections).flatMap(bucket=>bucket.matters)
  const isExpired=(entry:SystemCResolvedMatter)=>entry.deadline_at!=null&&Date.parse(entry.deadline_at)<=Date.parse(now)
  for(const entry of currentMatters){
    if(!isExpired(entry))for(const ref of primaryOf(entry))visibleSubjects.add(ref)
  }
  // Old deadline editions can outlive the current briefing. Retain the existing history carrier
  // only with original refs re-admitted in the current authoritative packet.
  const allowedRefs=new Set(refs([...input.packet.sources,...input.packet.knowledge].map(source=>source.source)))
  const expiredHistory=new Map<string,SystemCLayer['history'][number]>()
  for(const entry of previous?.history??[]){
    if(entry.expired_entry&&entry.source_refs.every(ref=>allowedRefs.has(ref))&&!(entry.primary_refs??[]).some(ref=>visibleSubjects.has(ref)))
      expiredHistory.set(entry.expired_entry.ref,entry)
  }
  const priorMatters=Object.values(previous?.sections??{}).flatMap(bucket=>bucket.matters)
  for(const entry of [...priorMatters,...currentMatters]){
    if(!isExpired(entry)||!entry.source_refs.every(ref=>allowedRefs.has(ref))||primaryOf(entry).some(ref=>visibleSubjects.has(ref)))continue
    const source=entry.items.find(item=>item.ref===primaryOf(entry)[0])??entry.items[0]
    const archive:TodayBackgroundHistoryItem={ref:`editorial:${entry.matter_key}`,kind:'info',title:entry.title,
      href:source?.href??null,at:entry.card_date_at??entry.deadline_at!,tool:null,source_refs:entry.source_refs,statement:entry.summary,is_since_last_visit:false}
    expiredHistory.set(archive.ref,{source_refs:entry.source_refs,primary_refs:primaryOf(entry),reason_code:'past',expired_entry:archive})
  }
  history.push(...expiredHistory.values())
  return {version:1,input_hash:input.input_hash,...(input.content_hash===undefined?{}:{content_hash:input.content_hash}),editorial_built_at:now,local_day:input.packet.date,time_zone:input.packet.time_zone,
    greeting:guard.greeting_valid?{...editorial.greeting,source_refs:refs(editorial.greeting.source_refs)}:(previous?systemCGreetingForDay(previous.greeting,previous.editorial_built_at,now,input.editorial_locale):null)??(fallbackGreeting?systemCGreetingForDay(fallbackGreeting,fallbackGreeting.reused_from??now,now,input.editorial_locale):null),
    sections,calendar_judgments:editorial.calendar_judgments.map(j=>({...j,event_sources:j.event_sources.map(h=>input.handle_map[h].ref)})),history,
    covered_refs:[...new Set([...Object.values(sections).flatMap(s=>s.matters.flatMap(m=>m.source_refs)),...history.flatMap(h=>h.source_refs)])]}
}

// A hint reports the intersection of real occurrences. Its display state,
// grouping counts and row numbers are not versions of those occurrences.
function overlapAgrees(context:Record<string,unknown>,facts:NonNullable<SystemCHandle['overlap_origins']>) {
  if(context.calendar_state!=='ready'||facts.some(f=>f.stale||f.event_status==='cancelled'))return false
  const start=Math.max(...facts.map(f=>f.start)),end=Math.min(...facts.map(f=>f.end))
  if(!Number.isFinite(start)||!Number.isFinite(end)||start>=end)return false
  if(context.interval_evidence==='missing')return context.overlap_interval===undefined
  if(context.interval_evidence!=='referenced_calendar_rows')return false
  const interval=context.overlap_interval as {start_at:string;end_at:string;this_pair?:Array<{
    event_status:string;own_response_status:string|null
  }>}|undefined
  return !!interval&&Date.parse(interval.start_at)===start&&Date.parse(interval.end_at)===end&&
    Array.isArray(interval.this_pair)&&interval.this_pair.length===facts.length&&interval.this_pair.every((item,i)=>
      !!item&&typeof item.event_status==='string'&&item.event_status!=='cancelled'&&
      (facts[i]!.event_status==='unknown'||item.event_status===facts[i]!.event_status)&&
      item.own_response_status===facts[i]!.own_response_status)
}

/** Model handles are local to one packet. Rebind whole entries to the current admitted catalogue. */
export function revalidateSystemC(original:SystemCInput,current:SystemCInput,editorial:NonNullable<SystemCGuardResult['editorial']>) {
  const rows=(input:SystemCInput)=>new Map(input.packet.sources.map(row=>[row.source,row]))
  const previousRows=rows(original),currentRows=rows(current)
  const key=(source:SystemCHandle,input:SystemCInput,handle:number,identityOnly=false)=>{
    if(source.kind==='Wissen'){
      const {source:_handle,...value}=input.packet.knowledge.find(row=>row.source===handle)!
      return systemCStableJson([source.kind,source.ref,[...new Set(source.source_refs)].sort(),value])
    }
    const row=(input===original?previousRows:currentRows).get(handle)
    const {overlap_state,interval_evidence:_evidence,overlap_interval:_interval,...other}=row?.context??{}
    const event=source.kind==='Termin'||source.kind==='Kalenderserie'?source.original:undefined
    return systemCStableJson([systemCEntryIdentity([source]).source_bindings,
      event&&[event.supported_operations,event.writable,event.visible,event.source,event.source_etag,
        event.organizer,event.organizer_key,event.attendees,event.calendar_container_id,event.source_account_id,
        event.original_start_time,event.ical_uid,event.deleted_at,event.is_cancelled_instance,event.no_ai_usage,
        row?.context?.supported_operations,row?.context?.writable,row?.context?.visible,row?.context?.participants,
        row?.context?.organizer,row?.context?.own_response_status,row?.context?.status],
      source.subject_key,source.subscription_key,row?.context?.recurring,source.original.series_master_id,row?.context?.provider,
      source.kind==='Kalenderserie'?source.original:undefined,
      overlap_state?(identityOnly?other:row?.context):undefined,row?.current_state,row?.source_body_excerpts,row?.origin_titles,row?.options,row?.needs_decision,
      row?.deadline_at,row?.deadline_time_zone,row?.deadline_uncertain,row?.evidence_text,row?.evidence_direction,row?.evidence_mail_labels,row?.item_kinds,
      row?.subscription&&[row.subscription.search_complete,row.subscription.evidence]])
  }
  const admitted=(input:SystemCInput)=>new Set([...input.packet.sources,...input.packet.knowledge].map(source=>source.source))
  const originalHandles=admitted(original),currentHandles=admitted(current)
  const index=new Map(Object.entries(current.handle_map).filter(([handle])=>currentHandles.has(Number(handle)))
    .map(([handle,source])=>[key(source,current,Number(handle)),Number(handle)]))
  const originals=new Map<string,number[]>(),hints=new Map<string,number|null>()
  for(const [handle] of previousRows){
    const source=original.handle_map[handle]
    if(source?.kind==='Termin'||source?.kind==='Kalenderserie')
      originals.set(source.ref,[...(originals.get(source.ref)??[]),handle])
  }
  for(const [handle,row] of currentRows){
    const source=current.handle_map[handle]
    if(!source||!row.context?.overlap_state)continue
    const id=systemCStableJson([source.kind,source.ref])
    hints.set(id,hints.has(id)?null:handle)
  }
  const remap=(handle:number)=>{
    const source=original.handle_map[handle]
    if(!source||!originalHandles.has(handle))return undefined
    const exact=index.get(key(source,original,handle))
    if(source.decision_origin&&exact!==undefined&&systemCStableJson(source.decision_origin)!==
      systemCStableJson(current.handle_map[exact].decision_origin))return undefined
    const before=previousRows.get(handle)?.context
    if(!before?.overlap_state)return exact
    const next=hints.get(systemCStableJson([source.kind,source.ref]))
    if(next==null)return undefined
    const target=current.handle_map[next]
    if(source.overlap_origins&&systemCStableJson(source.overlap_origins)!==systemCStableJson(target.overlap_origins))return undefined
    const pair=[...new Set(source.source_refs.filter(ref=>ref.startsWith('calendar_event:')))].sort()
    // A hint can be the sole citation. Even an identical hint cannot stand in
    // for a changed, revoked or withdrawn original from the previous packet.
    for(const ref of pair)for(const h of originals.get(ref)??[]){
      if(!index.has(key(original.handle_map[h],original,h)))return undefined
    }
    if(exact!==undefined)return exact
    if(pair.length!==2||key(source,original,handle,true)!==key(target,current,next,true))return undefined
    const after=currentRows.get(next)?.context
    if(!after||before.interval_evidence==='referenced_calendar_rows'&&after.interval_evidence!=='referenced_calendar_rows')return undefined
    const facts:NonNullable<SystemCHandle['overlap_origins']>=[]
    for(const ref of pair){
      const saved=source.overlap_origins?.find(f=>f.ref===ref)
      if(saved){facts.push(saved);continue}
      // Older stored editions have only the admitted event or representative
      // series handle. Never infer a slot from an unrelated series occurrence.
      const event=originals.get(ref)?.map(h=>original.handle_map[h].original).find(row=>row.start_at&&row.end_at)
      if(!event)return undefined
      const start=Date.parse(event.start_at),end=Date.parse(event.end_at)
      const live=target.overlap_origins?.find(f=>f.ref===ref)
      if(target.overlap_origins&&(!live||live.start!==start||live.end!==end||live.stale||
        live.own_response_status!==(event.own_response_status??null)||event.status&&live.event_status!==event.status))return undefined
      facts.push({ref,start,end,stale:!!event.overlap_time_stale,event_status:event.status??live?.event_status??'unknown',
        own_response_status:event.own_response_status??null})
    }
    return overlapAgrees(before,facts)&&overlapAgrees(after,facts)?next:undefined
  }
  const refs=(handles:number[])=>{
    const mapped=handles.map(remap)
    return mapped.every((handle):handle is number=>handle!==undefined)?mapped:null
  }
  const matters=editorial.matters.flatMap(matter=>{
    const source_refs=refs(matter.source_refs)
    const nested=refs(matter.items.map(item=>item.source_ref))
    const primary_source=matter.primary_source===undefined?undefined:remap(matter.primary_source)
    const context_sources=matter.context_sources?refs(matter.context_sources):undefined
    const deadline=matter.deadline_evidence
    const deadlineSource=deadline?remap(deadline.source_ref):undefined
    const subscriptionSources=matter.subscription_evidence?refs(matter.subscription_evidence.map(entry=>entry.source_ref)):undefined
    if(!source_refs?.length||!nested||matter.primary_source!==undefined&&primary_source===undefined||
      context_sources===null||deadline&&deadlineSource===undefined||subscriptionSources===null)return []
    // G2 already requires every effect handle to occur in source_refs. Remap as one plan.
    const effects=matter.effects?.map(effect=>({...effect,target:remap(effect.target)!,retained:refs(effect.retained)!}))
    return [{...matter,...(effects?{effects}:{}),primary_source,context_sources,
      deadline_evidence:deadline&&deadlineSource!==undefined?{...deadline,source_ref:deadlineSource}:deadline,
      subscription_evidence:matter.subscription_evidence?.map((entry,index)=>({...entry,source_ref:subscriptionSources![index]!})),
      source_refs,items:matter.items.map((item,i)=>({...item,source_ref:nested[i]!}))}]
  })
  const greetingRefs=refs(editorial.greeting.source_refs)
  return {mattersDropped:editorial.matters.length-matters.length,editorial:{
    matters,
    greeting:greetingRefs?.length?{...editorial.greeting,source_refs:greetingRefs}:{text:'',source_refs:[]},
    calendar_judgments:editorial.calendar_judgments.flatMap(judgment=>{
      const event_sources=refs(judgment.event_sources)
      return event_sources?[{...judgment,event_sources}]:[]
    }),
    history:editorial.history.flatMap(entry=>{
      const source_refs=refs(entry.source_refs)
      return source_refs?.length?[{...entry,source_refs}]:[]
    }),
  }}
}
