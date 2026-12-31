import type {TodayBackgroundHistoryItem,TodayBriefItem,TodayDoneItem} from '@sara/contracts'
import {localDay} from '../lagebild/semantics'
import {isTodayTest} from './TodayTestProjection'
import {todayWorkSinceVisit} from './TodayCounters'

type Source=Record<string,any>
const str=(value:unknown)=>typeof value==='string'&&value.trim()?value:undefined
const refs=(value:unknown):string[]=>Array.isArray(value)?value.filter((ref):ref is string=>typeof ref==='string'):[]
const validAt=(value:unknown)=>value instanceof Date&&Number.isFinite(value.getTime())?value.toISOString():typeof value==='string'&&Number.isFinite(Date.parse(value))?value:null
const objectRef=(row:Source)=>str(row.object_ref)??refs(row.source_refs).find(ref=>/^[a-z][a-z0-9_]*:[0-9a-f-]{36}$/i.test(ref))
const machineKind=(row:Source):'info'|'knowledge'|null=>row.tool==='user_info_send'||/^Info gesendet:/.test(row.title??'')?'info':['knowledge_remember','knowledge_correct'].includes(row.tool)||/^Wissen gemerkt:/.test(row.title??'')?'knowledge':null

/** Only the named business effects, with a durable execution and readable source. */
function genuineBackgroundOutcome(row:Source):boolean {
  if(row.background_outcome!=='executed'||row.source_detail_state!=='readable')return false
  if(['email_send','email_reply_send'].includes(row.tool))return true
  if(['task_create','task_update','task_status_move'].includes(row.tool))return row.object_status==='done'
  return ['artifact_create','presentation_create','audio_presentation_create'].includes(row.tool)
}
/** Existing source receipts only. N5 history is not completed business work. No source read. */
export function projectTodayDone(input:{background:Source[];completed:Source[];results:Source[];now:Date;timeZone:string;lastVisitAt?:string|null}) {
  const day=localDay(input.now,input.timeZone),history:TodayBackgroundHistoryItem[]=[],candidates:TodayDoneItem[]=[]
  const dayOf=(at:string)=>localDay(new Date(at),input.timeZone)===day
  let withheld=0
  for(const row of input.background){
    if(isTodayTest(row)||['stop','my_background_work_stop'].includes(row.tool))continue
    if(row.source_detail_state==='withheld'){withheld++;continue}
    const at=validAt(row.created_at??row.at),ref=str(row.ref)
    if(!at||!ref)continue
    const kind=machineKind(row)
    if(kind){
      const statement=kind==='knowledge'?row.tool==='knowledge_correct'?str(row.statement):String(row.title??'').replace(/^Wissen gemerkt:\s*/,''):undefined
      history.push({ref,kind,title:str(row.object_title)??(kind==='knowledge'?(row.tool==='knowledge_correct'?'Wissenseintrag korrigiert':'Wissenseintrag gespeichert'):str(String(row.title??'').replace(/^Info gesendet:\s*/,''))??null),
        ...(kind==='knowledge'&&!str(row.object_title)?{title_is_fallback:true}:{}),
        href:str(row.href)??null,at,tool:str(row.tool)??null,source_refs:refs(row.source_refs),
        ...(statement?{statement}:{}),is_since_last_visit:todayWorkSinceVisit(at,input.lastVisitAt)})
      continue
    }
    if(!genuineBackgroundOutcome(row)||!str(row.title))continue
    candidates.push({ref,title:row.title,href:str(row.href)??null,tool:str(row.tool)??null,at,source:'background',
      ...(objectRef(row)?{object_ref:objectRef(row)}:{}),source_refs:refs(row.source_refs),result:{status:row.background_outcome,evidence_ref:ref}})
  }
  for(const row of input.completed){
    if(isTodayTest(row))continue
    const at=validAt(row.completed_at),ref=str(row.ref),title=str(row.title)
    if(!at||!ref||!title)continue
    candidates.push({ref,title,href:str(row.href)??(ref.startsWith('task:')?`/tasks?task=${encodeURIComponent(ref.slice(5))}`:null),tool:null,at,source:'completed',object_ref:ref,
      source_refs:[...new Set([ref,...refs(row.source_refs)])],result:{status:str(row.status)??'done',evidence_ref:ref}})
  }
  for(const row of input.results){
    if(isTodayTest(row)||['stop','my_background_work_stop','knowledge_correct'].includes(row.metadata?.tool)||row.severity!=='success'||[row.metadata?.status,row.metadata?.outcome].some(value=>['cancelled','canceled','partial','failed'].includes(String(value??'').toLowerCase()))||row.metadata?.partial===true)continue
    if(str(row.metadata?.source_status)&&!['ready','done','completed','success'].includes(row.metadata.source_status))continue
    const at=validAt(row.created_at),ref=str(row.id)?`notification:${row.id}`:null,title=str(row.title)
    if(!at||!ref||!title)continue
    const target=str(row.entity_type)&&str(row.entity_id)?`${row.entity_type}:${row.entity_id}`:undefined
    candidates.push({ref,title,href:str(row.href)??null,tool:str(row.metadata?.tool)??null,at,source:'result.ready',...(target?{object_ref:target}:{}),
      source_refs:[...new Set([ref,...(target?[target]:[]),...refs(row.source_refs)])],result:{status:str(row.metadata?.source_status)??str(row.metadata?.status)??'ready',evidence_ref:ref,...(str(row.body)?{text:row.body}:{})}})
  }
  const priority={background:0,completed:1,'result.ready':1}
  const groups=new Map<string,TodayDoneItem[]>()
  for(const item of candidates){const key=item.object_ref??item.ref;const group=groups.get(key)??[];group.push(item);groups.set(key,group)}
  const done=[...groups.values()].map(group=>{
    const chosen=[...group].sort((a,b)=>priority[b.source]-priority[a.source]||Date.parse(b.at)-Date.parse(a.at))[0]!
    return {...chosen,source_refs:[...new Set(group.flatMap(item=>[item.ref,...item.source_refs]))]}
  }).sort((a,b)=>Date.parse(b.at)-Date.parse(a.at)||a.ref.localeCompare(b.ref))
  const backgroundKeys=new Set(candidates.filter(item=>item.source==='background').map(item=>item.object_ref??item.ref))
  return {done,todayDone:done.filter(item=>dayOf(item.at)),history,withheld,backgroundDoneCount:backgroundKeys.size,day}
}

/** Existing Today shell for the same result record; metadata stays data, never generated prose. */
export function todayDoneEntry(item:TodayDoneItem):TodayBriefItem {
  return {id:item.object_ref??item.ref,ref:item.object_ref??item.ref,title:item.title,section:'done',mark:{kind:'icon',source:'receipt',name:item.title},
    ...(item.href?{href:item.href}:{}),source_refs:item.source_refs,time_at:item.at,paragraphs:[],basis:{kind:'confirmed'},actions:[],sources:[]}
}
