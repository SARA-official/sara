import {calendarOccurrenceId} from '../calendarOccurrenceRows'
import {TODAY_BRIEF_SECTION_ORDER,type TodayAbsence,type TodayAbsenceEntry,type TodayBriefPage} from '@sara/contracts'
import {localDay,addDay} from '../lagebild/semantics'
import {localDayStart} from './TodayCalendarProjection'
import {isTodayTest} from './TodayTestProjection'

type Row=Record<string,any>
const text=(value:unknown)=>typeof value==='string'?value:null
const instant=(value:unknown)=>value instanceof Date&&Number.isFinite(value.getTime())?value.toISOString():typeof value==='string'&&Number.isFinite(Date.parse(value))?value:null
const refs=(value:unknown):string[]=>Array.isArray(value)?value.filter((ref):ref is string=>typeof ref==='string'):[]
/** A date-only deadline is overdue only after that local calendar day, never at its beginning. */
export function todayDeadlineExpired(value:string,now:Date,timeZone:string):boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value)?value<localDay(now,timeZone):Date.parse(value)<now.getTime()
}
/** Complete saved inventory, classified by the actual visit. Classification never drops a row. */
export function projectTodayAbsence(input:{page:TodayBriefPage;calendar:Row[];expiredPriorities?:Row[];now:Date;timeZone:string;lastVisitAt:string|null;complete:boolean;limitations?:string[]}):TodayAbsence {
  const entries:TodayAbsenceEntry[]=[],seen=new Map<string,TodayAbsenceEntry>()
  const add=(section:string,row:Row,ref:unknown,title:unknown,at:unknown,href?:unknown,deadline?:unknown)=>{
    if(isTodayTest(row)||typeof ref!=='string'||!ref)return
    const key=section+'|'+ref,prior=seen.get(key)
    if(prior){prior.source_refs=[...new Set([...prior.source_refs,ref,...refs(row.source_refs)])];return}
    const due=text(deadline),parsed=due&&Number.isFinite(Date.parse(due))?due:null
    const entry:TodayAbsenceEntry={ref,section,...(row.occurrences?{occurrences:row.occurrences}:{}),title:text(title)??'',at:instant(at),href:text(href),source_refs:[...new Set([ref,...refs(row.source_refs)])],
      ...(parsed?{deadline_at:parsed,deadline_expired:todayDeadlineExpired(parsed,input.now,input.timeZone)}:{})}
    entries.push(entry);seen.set(key,entry)
  }
  const p=input.page
  for(const item of p.items)add(item.section,item,item.ref??item.id,item.title,item.time_at,item.href)
  for(const item of p.atHand.tasks.items)add('tasks',item,item.ref??item.id,item.title,item.updated_at??item.created_at,item.href,item.due_at)
  for(const item of p.atHand.recent)add('context',item,item.ref??item.id,item.title,item.when,item.href)
  const resume=p.atHand.resume
  if(resume?.ref)add('resume',resume,resume.ref,resume.title,resume.stamp,resume.href)
  for(const item of p.atHand.priorities)add('priorities',item,item.ref??item.id,item.title,item.observed_at,item.href,item.valid_until)
  const expired=p.atHand.priorities_context?.last_expired
  for(const item of input.expiredPriorities??[])add('priorities',item,item.ref,item.title,item.at??item.valid_until,p.atHand.priorities_context?.href,item.valid_until)
  if(expired)add('priorities',expired,expired.ref,expired.title,expired.valid_until,p.atHand.priorities_context?.href,expired.valid_until)
  const displayedRefs=new Set(p.items.flatMap(item=>[item.ref??item.id,...(item.source_entries??[]).map(source=>source.ref??source.id)]))
  for(const item of p.hints??[])if(!displayedRefs.has(item.ref))add('hints',item,item.ref,item.sentence,item.conflicts?.[0]?.date_iso)
  for(const item of p.work)add('work',item,item.id,item.line,item.since,item.href)
  for(const item of p.learned)add('learned',item,item.source_ref??item.id,item.source||item.text,item.created_at,item.href)
  for(const item of p.done??[])add('done',item,item.object_ref??item.ref,item.title,item.at,item.href)
  for(const item of p.background_history??[])add('history',item,item.ref,item.title,item.at,item.href)
  for(const item of input.calendar)add('calendar',item,item.ref,item.title,item.start_at??item.start_date,item.href??(instant(item.start_at??item.start_date)?`/calendar?date=${localDay(new Date(instant(item.start_at??item.start_date)!),input.timeZone)}`:'/calendar'))
  return groupTodayAbsence(entries,input)
}

function groupTodayAbsence(entries:TodayAbsenceEntry[],input:{now:Date;timeZone:string;lastVisitAt:string|null;complete:boolean;limitations?:string[]}):TodayAbsence {
  const visit=instant(input.lastVisitAt),elapsed=visit?Math.max(0,input.now.getTime()-Date.parse(visit)):null
  const days=new Map<string,TodayAbsenceEntry[]>(),other_entries:TodayAbsenceEntry[]=[]
  // The previous visit can split a run. Keep both sides and their exact counts,
  // then split only the elapsed side into the existing local day groups.
  const expanded=entries.flatMap(entry=>{
    const run=entry.occurrences
    if(!visit||!run||run.count===1)return [entry]
    const first=Date.parse(run.first), original=Date.parse(run.original)
    const cuts=new Set([0,run.count])
    const offset=(ms:number)=>Math.max(0,Math.min(run.count,Math.floor((ms-first)/run.step_ms)+1))
    const after=offset(Date.parse(visit)), until=offset(input.now.getTime())
    cuts.add(after);cuts.add(until)
    for(let i=after;i<until;){
      const day=localDay(new Date(first+i*run.step_ms),input.timeZone)
      i=Math.max(i+1,offset(localDayStart(addDay(day,1),input.timeZone)-1))
      if(i<until)cuts.add(i)
    }
    const ordered=[...cuts].sort((a,b)=>a-b)
    return ordered.slice(1).map((end,index)=>{
      const start=ordered[index], rid=original+start*run.step_ms, at=new Date(first+start*run.step_ms).toISOString()
      const ref='calendar_event:'+calendarOccurrenceId(run.anchor,rid)
      return {...entry,ref,at,source_refs:[ref],occurrences:{...run,count:end-start,first:at,original:new Date(rid).toISOString(),
        last:new Date(first+(end-1)*run.step_ms).toISOString()}}
    })
  })
  const total=(rows:TodayAbsenceEntry[])=>rows.reduce((n,entry)=>n+(entry.occurrences?.count??1),0)
  for(const entry of expanded){
    const due=entry.deadline_expired?entry.deadline_at:undefined
    const dateOnly=due&&/^\d{4}-\d{2}-\d{2}$/.test(due)
    const deadlineTime=due?(dateOnly?localDayStart(addDay(due,1),input.timeZone):Date.parse(due)):NaN
    const deadlineDuringVisit=!!visit&&Number.isFinite(deadlineTime)&&deadlineTime>Date.parse(visit)&&deadlineTime<=input.now.getTime()
    const dateOnlyActivity=entry.at&&/^\d{4}-\d{2}-\d{2}$/.test(entry.at)
    const at=deadlineDuringVisit?deadlineTime:entry.at?(dateOnlyActivity?localDayStart(entry.at,input.timeZone):Date.parse(entry.at)):NaN
    if(!visit||!Number.isFinite(at)||at<=Date.parse(visit)||at>input.now.getTime()){other_entries.push(entry);continue}
    if(deadlineDuringVisit)entry.group_basis='deadline'
    const day=deadlineDuringVisit&&dateOnly?due!:dateOnlyActivity&&!deadlineDuringVisit?entry.at!:localDay(new Date(at),input.timeZone),rows=days.get(day)??[];rows.push(entry);days.set(day,rows)
  }
  return {last_visit_at:visit,days_since:elapsed===null?null:Math.floor(elapsed/86400000),show:elapsed!==null&&elapsed>86400000,
    complete:input.complete,limitations:input.limitations??[],entry_count:total(expanded),since_count:total(expanded)-total(other_entries),
    days:[...days].sort(([a],[b])=>b.localeCompare(a)).map(([day,items])=>{
      items.sort((a,b)=>(Date.parse(b.at??b.deadline_at??'')||0)-(Date.parse(a.at??a.deadline_at??'')||0)||a.ref.localeCompare(b.ref))
      const counts:Record<string,number>={};for(const item of items)counts[item.section]=(counts[item.section]??0)+(item.occurrences?.count??1)
      // Top is an explicit presentation subset; the complete expandable entries remain alongside it.
      const rank=(item:TodayAbsenceEntry)=>{const section=TODAY_BRIEF_SECTION_ORDER.indexOf(item.section as typeof TODAY_BRIEF_SECTION_ORDER[number]);return item.section==='call'?0:item.deadline_expired?1:section<0?TODAY_BRIEF_SECTION_ORDER.length+2:section+2}
      return {day,counts,top_refs:[...items].sort((a,b)=>rank(a)-rank(b)).slice(0,3).map(item=>({section:item.section,ref:item.ref})),entries:items}
    }),other_entries}
}

/** Clock-only presentation refresh of the SAME saved inventory, with no source read. */
export function refreshTodayAbsence(saved:TodayAbsence,now:Date,timeZone:string):TodayAbsence {
  const entries=[...saved.days.flatMap(day=>day.entries),...saved.other_entries].map(entry=>{
    const {deadline_label:_,group_basis:__,...facts}=entry
    return {...facts,...(entry.deadline_at?{deadline_expired:todayDeadlineExpired(entry.deadline_at,now,timeZone)}:{})}
  })
  return groupTodayAbsence(entries,{now,timeZone,lastVisitAt:saved.last_visit_at,complete:saved.complete,limitations:saved.limitations})
}
