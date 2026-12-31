import type {TodayBriefItem,TodayPreparedItem} from '@sara/contracts'
import type {BackgroundDeliveredDocument} from '../read-adapters/BackgroundWorkReadAdapter'
import {isTodayTest} from './TodayTestProjection'

/** Planner E3b: exact object identity only; no inference from title, run or delivery context. */
export function projectTodayPrepared(records:BackgroundDeliveredDocument[],includeTests=false):TodayPreparedItem[] {
  const groups=new Map<string,Map<string,BackgroundDeliveredDocument>>()
  for(const row of records){
    if(!includeTests&&isTodayTest(row))continue
    const revisions=groups.get(row.artifact_ref)??new Map<string,BackgroundDeliveredDocument>()
    const previous=revisions.get(row.revision_ref)
    if(!previous||Date.parse(row.at)>Date.parse(previous.at))revisions.set(row.revision_ref,row)
    groups.set(row.artifact_ref,revisions)
  }
  const revisionOrder=(a:BackgroundDeliveredDocument,b:BackgroundDeliveredDocument)=>{
    const an=BigInt(a.revision_number),bn=BigInt(b.revision_number)
    return an===bn?Date.parse(b.revision_created_at)-Date.parse(a.revision_created_at)||a.revision_ref.localeCompare(b.revision_ref):an>bn?-1:1
  }
  const project=(row:BackgroundDeliveredDocument)=>({ref:`artifact_revision:${row.revision_ref}`,artifact_ref:row.artifact_ref,
    revision_ref:row.revision_ref,revision_number:row.revision_number,title:row.title,summary:row.summary,at:row.at,revision_created_at:row.revision_created_at,
    href:row.href,source:'background' as const,source_refs:[...new Set([...(row.source_refs??[]),row.message_ref,`artifact_revision:${row.revision_ref}`])]})
  return [...groups].map(([key,revisions])=>{
    const [newest,...older]=[...revisions.values()].sort(revisionOrder)
    return {...project(newest!),key,key_kind:'artifact_instance.public_id' as const,matter_unknown:true as const,older:older.map(project)}
  }).sort((a,b)=>Date.parse(b.revision_created_at)-Date.parse(a.revision_created_at)||a.key.localeCompare(b.key))
}

/** The same saved entry shell and counter path; older revisions stay in page.prepared[].older. */
export function todayPreparedEntry(item:TodayPreparedItem):TodayBriefItem {
  return {id:`prepared:${item.key}`,ref:item.ref,title:item.title,section:'prep',mark:{kind:'icon',source:'file',name:item.title},
    href:item.href,time_at:item.revision_created_at,paragraphs:[],basis:{kind:'unchecked',source:'SARA im Hintergrund'},actions:[],sources:[],
    source_refs:[...new Set([item,...item.older].flatMap(row=>row.source_refs))]}
}
