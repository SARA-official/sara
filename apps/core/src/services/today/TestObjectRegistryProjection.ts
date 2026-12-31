import type {Kysely,Transaction} from 'kysely'
import {canonicalTestObjectRef,loadTestObjectMarkers} from '../TestObjectMarkerService'
import {TODAY_BRIEF_SECTION_ORDER} from '@sara/contracts'
import {todayPageCounts} from './TodayCounters'
import {isTestMarker} from '../lagebild/semantics'

type Item=Record<string,any>
const record=(value:unknown):value is Item=>!!value && typeof value==='object' && !Array.isArray(value) && !(value instanceof Date)
const strings=(value:unknown):string[]=>Array.isArray(value)?value.filter((ref):ref is string=>typeof ref==='string'):[]
const supported=/^(task|board|task_board|calendar_event|artifact|notification|user_notification|board_record|custom_entity_record|contact|company|initiative|note|asset|email_message|email_attachment|email_thread):/
/** These are stored identity facts. A title, date coincidence or untyped UUID is never a lookup key. */
function directRefs(item:Item):string[] {
  const nativeSources=new Set(['task','board','task_board','calendar_event','artifact','notification','custom_entity_record','contact','company','initiative','note','asset','email_message','email_attachment','email_thread','user_notification'])
  const sourceRef=typeof item.source==='string' && nativeSources.has(item.source) && typeof item.id==='string'
    ? `${item.source}:${item.id}`:null
  const entityRef=typeof item.source_entity_type==='string' && nativeSources.has(item.source_entity_type) && typeof item.source_entity_id==='string'
    ? `${item.source_entity_type}:${item.source_entity_id}`:null
  // N10 persists the exact public artifact identity, including its older cached shell namespace.
  const preparedId=typeof item.id==='string'?/^prepared:(art_[a-z0-9]+)$/.exec(item.id)?.[1]:undefined
  const artifactId=typeof item.artifact_ref==='string'?item.artifact_ref:preparedId
  const artifactRef=artifactId?`artifact:${artifactId}`:undefined
  // Registry artifact keys use the instance UUID. It already travels with N10's admitted source refs.
  const instances=[...new Set(strings(item.source_refs).filter(ref=>/^artifact_instance:[0-9a-f-]{36}$/i.test(ref)))]
  const instanceRef=instances.length===1 && (artifactId||/^artifact_revision:/.test(String(item.object_ref??item.ref??'')))
    ? instances[0].replace(/^artifact_instance:/,'artifact:'):undefined
  return [item.ref,item.id,item.object_ref,item.source_ref,sourceRef,entityRef,artifactRef,instanceRef,
    ...(typeof item.metadata?.notification_id==='string'?[`notification:${item.metadata.notification_id}`]:[])]
    .filter((ref):ref is string=>typeof ref==='string' && supported.test(ref)).map(canonicalTestObjectRef)
}
export function savedTestObjectRefs(item:Item):string[] {
  if(Array.isArray(item.items) || item.page || item.parts)return []
  const direct=directRefs(item)
  return [...new Set(direct.length?direct:strings(item.source_refs).filter(ref=>supported.test(ref)).map(canonicalTestObjectRef))]
}
/** Reclassify a saved snapshot at the read boundary. One exact-ref, tenant-scoped batch; no cache. */
export async function markSavedTestObjectTree<T>(db:Kysely<any>|Transaction<any>,tenantId:string,value:T):Promise<T> {
  const refs:string[]=[]
  const collect=(node:unknown)=>{
    if(Array.isArray(node)){node.forEach(collect);return}
    if(!record(node))return
    refs.push(...savedTestObjectRefs(node));Object.values(node).forEach(collect)
  }
  collect(value)
  const registry=await loadTestObjectMarkers(db,tenantId,refs)
  const visit=(node:any):any=>{
    if(Array.isArray(node))return node.map(visit)
    if(!record(node))return node
    const item:Item=Object.fromEntries(Object.entries(node).map(([key,child])=>[key,visit(child)]))
    const identities=savedTestObjectRefs(item)
    // A mixed summary/chip is not itself a test merely because one supporting record is marked.
    const direct=directRefs(item)
    const sourceRefs=strings(item.source_refs).map(canonicalTestObjectRef)
    const ref=direct.length?identities.find(ref=>registry.has(ref)):
      sourceRefs.length && sourceRefs.every(ref=>registry.has(ref))?sourceRefs[0]:undefined
    if(identities.length || typeof item.test_marker_reason==='string') {
      const {test_marker_reason:_old,...withoutReason}=item
      Object.keys(item).forEach(key=>delete item[key]);Object.assign(item,withoutReason)
      const metadata=record(item.metadata)?item.metadata:{}
      if(typeof metadata.test_marker_reason==='string'){
        metadata.is_test=false;delete metadata.test_marker_reason
      }
      const explicit=metadata.legacy_test===true || item.legacy_test===true ||
        ['acceptance','lane_test'].includes(metadata.origin) ||
        (metadata.is_test===true && typeof metadata.test_marker_reason!=='string')
      item.is_test=explicit || isTestMarker(item.title??item.subject??item.sentence??item.label,item.calendar_name,
        ref?{objectRef:ref,registry}:undefined)
      if(ref){
        item.test_marker_reason=registry.get(ref)
        if(record(item.metadata)){item.metadata.is_test=true;item.metadata.test_marker_reason=registry.get(ref)}
      }
    }
    if(Array.isArray(item.items)) {
      const all=[...item.items,...(Array.isArray(item.test_items)?item.test_items:[])]
      const previouslyCounted=Array.isArray(item.test_items)?item.test_items.length:0
      const previousTotal=typeof item.collapsed_test_count==='number'?item.collapsed_test_count:previouslyCounted
      item.items=all.filter(row=>!row?.is_test)
      item.test_items=all.filter(row=>row?.is_test===true)
      // Withheld test coverage can count more records than the materialized inventory.
      item.collapsed_test_count=Math.max(0,previousTotal+item.test_items.length-previouslyCounted)
    }
    return item
  }
  return visit(value)
}

/** Current registry projection of the typed cached Today page, without a source/model rebuild. */
export function projectRegistryTodayPage(page:unknown):{page:any;tests:Item[]} {
  const tests:Item[]=[]
  const visit=(node:any):any=>{
    if(Array.isArray(node))return node.flatMap(item=>{
      if(record(item) && item.is_test===true){
        if(item.test_marker_reason)tests.push(item)
        return []
      }
      return [visit(item)]
    })
    if(!record(node))return node
    if(Array.isArray(node.test_items))tests.push(...node.test_items.filter((item:any)=>record(item) && typeof item.test_marker_reason==='string'))
    return Object.fromEntries(Object.entries(node).filter(([key])=>key!=='test_items').map(([key,value])=>[key,visit(value)]))
  }
  const original=record(page)?page.atHand?.tasks:undefined
  const projected=visit(page)
  if(projected?.atHand?.tasks && typeof original?.total==='number'){
    const removed=(Array.isArray(original.items)?original.items.length:0)+(Array.isArray(original.test_items)?original.test_items.length:0)-(projected.atHand.tasks.items?.length??0)
    projected.atHand.tasks.total=Math.max(0,original.total-removed)
  }
  return {page:projected,tests}
}


/** Remove only entries bound to a retired artifact, including their copied receipt identities.
 * Containers carry union source refs, so their metadata never grants authority to erase a page/day. */
export function pruneSavedTodayArtifact(payload:unknown,sourceRefs:readonly string[]):{payload:any;changed:boolean;removed_refs:string[]} {
  const typed=(value:unknown):value is string=>typeof value==='string' && /^[a-z][a-z0-9_]*:[^:]+$/.test(value)
  const removed=new Set(sourceRefs.filter(ref=>/^artifact(?:_instance|_revision)?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref)))
  const identities=(item:Item)=>[item.ref,item.object_ref,item.source_ref,item.id,
    ...(typeof item.revision_ref==='string'?[`artifact_revision:${item.revision_ref}`]:[])].filter(typed)
  const container=(item:Item)=>!!item.today || !!item.page || !!item.parts ||
    ['items','entries','rows','groups','days'].some(key=>Array.isArray(item[key]))
  const bound=(item:Item)=>!container(item) && (identities(item).some(ref=>removed.has(ref)) ||
    strings(item.source_refs).some(ref=>removed.has(ref)))
  // A result's evening row can have only notification:<id>; retain this exact identity binding.
  let discovered=true
  while(discovered){
    discovered=false
    const collect=(node:unknown)=>{
      if(Array.isArray(node)){node.forEach(collect);return}
      if(!record(node))return
      if(bound(node))for(const ref of identities(node))if(!removed.has(ref)){removed.add(ref);discovered=true}
      Object.values(node).forEach(collect)
    }
    collect(payload)
  }
  let changed=false
  const refLists=new Set(['source_refs','source_mail_refs','mail_source_refs','event_refs','subject_refs'])
  const visit=(node:any,key=''):any=>{
    if(Array.isArray(node))return node.flatMap(item=>{
      if(refLists.has(key) && typeof item==='string' && removed.has(item)){changed=true;return []}
      const next=visit(item,key)
      return next===undefined?[]:[next]
    })
    if(!record(node))return node
    if(key!=='$root' && bound(node)){
      changed=true
      // Resume is the sole required, singular entry shell in the saved page contract.
      return key==='resume'?{title:'',summary:'',prepared:'',stamp:''}:undefined
    }
    const projected:Item={}
    for(const [field,value] of Object.entries(node)){
      const next=visit(value,field)
      if(next!==undefined)projected[field]=next
    }
    if(Array.isArray(node.sources) && record(projected.source_resolution)){
      const count=node.sources.length-projected.sources.length
      if(count){
        projected.source_resolution={...projected.source_resolution,
          requested_count:Math.max(0,projected.source_resolution.requested_count-count),
          resolved_count:projected.sources.length}
      }
    }
    return projected
  }
  const result=visit(payload,'$root')
  if(!changed)return {payload,changed:false,removed_refs:[]}
  const before=record(payload)?payload:{}
  const saved=record(result?.today)?result.today:result
  const page=record(saved?.page)?saved.page:undefined
  const oldPage=record(before.today?.page)?before.today.page:before.page
  if(page){
    if(page.atHand?.tasks && oldPage?.atHand?.tasks){
      const removedTasks=(oldPage.atHand.tasks.items?.length??0)-(page.atHand.tasks.items?.length??0)
      if(typeof page.atHand.tasks.total==='number')page.atHand.tasks.total=Math.max(0,page.atHand.tasks.total-removedTasks)
    }
    if(Array.isArray(page.items) && Array.isArray(page.work) && page.atHand?.tasks)page.counts=todayPageCounts(page as any)
    if(page.evening && Array.isArray(page.evening.groups)){
      page.evening.groups=page.evening.groups.filter((group:Item)=>!Array.isArray(group.rows)||group.rows.length>0)
      if(typeof page.evening.done_count==='number')page.evening.done_count=page.evening.groups.reduce((count:number,group:Item)=>count+(group.rows?.length??0),0)
    }
    if(page.absence && Array.isArray(page.absence.days)){
      const rank=(item:Item)=>{const section=TODAY_BRIEF_SECTION_ORDER.indexOf(item.section as any);return item.section==='call'?0:item.deadline_expired?1:section<0?TODAY_BRIEF_SECTION_ORDER.length+2:section+2}
      for(const day of page.absence.days){
        day.counts={}
        for(const entry of day.entries??[])day.counts[entry.section]=(day.counts[entry.section]??0)+1
        day.top_refs=[...(day.entries??[])].sort((a:Item,b:Item)=>rank(a)-rank(b)).slice(0,3).map((item:Item)=>({section:item.section,ref:item.ref}))
      }
      page.absence.days=page.absence.days.filter((day:Item)=>(day.entries?.length??0)>0)
      page.absence.since_count=page.absence.days.reduce((count:number,day:Item)=>count+(day.entries?.length??0),0)
      page.absence.entry_count=page.absence.since_count+(page.absence.other_entries?.length??0)
    }
    if(saved.source_counts?.page && page.counts)saved.source_counts.page.counts=page.counts
  }
  const removedTests:Record<string,number>={}
  for(const item of before.test_items??[])if(record(item) && bound(item))removedTests[item.section]=(removedTests[item.section]??0)+1
  if(record(saved?.test_counts))for(const [section,count] of Object.entries(removedTests))if(typeof saved.test_counts[section]==='number')saved.test_counts[section]=Math.max(0,saved.test_counts[section]-count)
  if(typeof result?.collapsed_test_count==='number')result.collapsed_test_count=Math.max(0,result.collapsed_test_count-Object.values(removedTests).reduce((sum,count)=>sum+count,0))
  return {payload:result,changed:true,removed_refs:[...removed]}
}
