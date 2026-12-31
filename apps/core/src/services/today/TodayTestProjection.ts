import {projectBriefingSection,projectSavedBriefingHints} from '../lagebild/BriefingProjection'
import {LAGEBILD_SECTIONS,type LagebildPayload} from '../lagebild/types'
import {projectTodayCalendarCopies} from './TodayCalendarProjection'
import {isTestMarker} from '../lagebild/semantics'

/** N1: source metadata and an explicit title marker independently identify test inventory. */
export function isTodayTest(item:Record<string,any>):boolean {
  return item.is_test===true || item.metadata?.is_test===true || item.legacy_test===true || item.metadata?.legacy_test===true ||
    ['acceptance','lane_test'].includes(item.metadata?.origin) || isTestMarker(item.title??item.subject??item.sentence)
}


type TestItem={section:string;ref?:string;title?:string;text?:string;source_refs:string[];start_at?:string;end_at?:string;is_all_day?:boolean;href?:string;source_type?:'sara.info'|'task_question';display_count?:number;test_marker_reason?:string}
const strings=(value:unknown):string[]=>Array.isArray(value)?value.filter((v):v is string=>typeof v==='string'):[]
/** Explicit test display uses the same grouping as Legacy, retaining only public display facts. */
export function todaySavedTests(rows:ReadonlyArray<{section:string;payload:unknown}>,hintTypes:Readonly<Partial<Record<string,boolean>>>,hintsEnabled:boolean,attentionItems?:ReadonlyArray<{id:string;kind:string;title:string;reason:string;href:string|null;metadata:Record<string,any>}>) {
  const test_items:TestItem[]=[],test_counts:Record<string,number>={}
  const add=(section:string,items:Record<string,any>[])=>{
    test_counts[section]=items.length
    for(const item of items){
      const ref=typeof item.ref==='string'?item.ref:undefined
      const title=typeof item.title==='string'?item.title:typeof item.subject==='string'?item.subject:undefined
      const text=typeof item.sentence==='string'?item.sentence:typeof item.reason==='string'?item.reason:typeof item.preview==='string'?item.preview:undefined
      test_items.push({section,...(typeof item.test_marker_reason==='string'?{test_marker_reason:item.test_marker_reason}:{}),...(ref?{ref}:{}),...(title!==undefined?{title}:{}),...(text!==undefined?{text}:{}),
        source_refs:strings(item.source_refs??(ref?[ref]:[])),
        ...(section==='calendar' && typeof item.display_count==='number'?{display_count:item.display_count}:{}),
        ...(typeof item.start_at==='string'?{start_at:item.start_at}:{}),...(typeof item.end_at==='string'?{end_at:item.end_at}:{}),
        ...(typeof item.is_all_day==='boolean'?{is_all_day:item.is_all_day}:{})})
    }
  }
  for(const section of LAGEBILD_SECTIONS){
    const payload=rows.find(row=>row.section===section)?.payload as LagebildPayload|undefined
    if(!payload){test_counts[section]=0;continue}
    // Store the collapsed inventory once. GET opt-in controls its disclosure, not a source re-read.
    const projected=projectBriefingSection(section,{...payload,items:(Array.isArray(payload.items)?payload.items:[]).map(item=>({...item,is_test:isTodayTest(item)})),test_items:(Array.isArray(payload.test_items)?payload.test_items:[]).map(item=>({...item,is_test:true})),source_refs:strings(payload.source_refs),limitations:strings(payload.limitations),briefing_scope:{...((payload.briefing_scope as object)??{}),test_data:'collapsed'}})
    add(section,section==='calendar'?projectTodayCalendarCopies(projected?.test_items??[]):projected?.test_items??[])
  }
  const mail=rows.find(row=>row.section==='important_mail')?.payload as LagebildPayload|undefined
  const hints=mail?.saved_hints as LagebildPayload|undefined
  add('hints',hintsEnabled&&hints?projectSavedBriefingHints(hints,hintTypes).test_items:[])
  if(attentionItems){
    const tests=attentionItems.filter(isTodayTest)
    test_counts.attention=tests.length
    for(const item of tests){
      const notification=typeof item.metadata.notification_id==='string'?`notification:${item.metadata.notification_id}`:undefined
      test_items.push({section:'attention',...(typeof item.metadata.test_marker_reason==='string'?{test_marker_reason:item.metadata.test_marker_reason}:{}),ref:item.id,title:item.title,text:item.reason,source_type:item.kind==='info'?'sara.info':'task_question',
        ...(item.href?{href:item.href}:{}),source_refs:[...(notification?[notification]:[]),...strings(typeof item.metadata.source_ref==='string'?[item.metadata.source_ref]:[])]})
    }
  }
  return {test_count:Object.values(test_counts).reduce((sum,count)=>sum+count,0),test_counts,test_items}
}
