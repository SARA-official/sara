import type {TodayBriefPage} from '@sara/contracts'

const object=(value:unknown):Record<string,any>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,any>:{}
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Stored record families, never a classification of the statement's words.
const digests=new Set(['task_rollup','contact_rollup','hat_rollup','initiative_rollup','company_rollup','asset_digest','note_digest','avatar','avatar_digest','avatar_rollup'])
export function todayLearningUnitId(item:Record<string,any>):string|null {
  const meta=object(item.metadata)
  return typeof meta.atomic_unit_id==='string'&&uuid.test(meta.atomic_unit_id)?meta.atomic_unit_id:null
}
export function todayLearningCandidateIds(items:Record<string,any>[]):string[] {
  return [...new Set(items.filter(item=>!digests.has(object(item.metadata).record_type))
    .flatMap(item=>{const id=todayLearningUnitId(item);return id?[id]:[]}))]
}

/** Saved atomic prose only; the existing canonical reader supplies current activation/admission. */
export function projectTodayLearnings(items:Record<string,any>[],receipts:ReadonlyMap<string,{activated:boolean}>,
  subjects:ReadonlyMap<string,{object_type:string;object_id:string}>=new Map()) {
  const admitted=items.filter(item=>{
    const unit=todayLearningUnitId(item)
    return unit!==null&&!digests.has(object(item.metadata).record_type)&&receipts.get(unit)?.activated===true
  })
  const refs:string[]=[]
  const learned:TodayBriefPage['learned']=admitted.map(item=>{
    const meta=object(item.metadata),unit=todayLearningUnitId(item)!,source_ref=`atomic_unit:${unit}`,subject=subjects.get(unit)
    const mailSourceRefs=Array.isArray(meta.mail_source_refs)?meta.mail_source_refs.filter((ref:unknown):ref is string=>
      typeof ref==='string'&&/^email_message:[0-9a-f-]{36}$/i.test(ref)):[]
    refs.push(source_ref,...mailSourceRefs)
    return {id:item.id,text:item.summary,source:item.title??'',source_kind:'knowledge_entry',
      metadata:{record_type:typeof meta.record_type==='string'?meta.record_type:null,
        primary_entity_type:subject?.object_type??null,primary_entity_id:subject?.object_id??null,
        language:typeof meta.language==='string'?meta.language:null,content_source:'atomic'},
      ...(typeof item.href==='string'?{href:item.href}:{}),created_at:item.created_at,
      unit_id:unit,source_ref,mail_source_refs:mailSourceRefs}
  })
  return {learned,learningRefs:refs,learningCounts:{returned_count:items.length,admitted_count:learned.length,
    excluded_legacy_count:items.filter(item=>!todayLearningUnitId(item)).length,
    excluded_task_digest_count:items.filter(item=>object(item.metadata).record_type==='task_rollup').length,
    excluded_digest_count:items.filter(item=>digests.has(object(item.metadata).record_type)).length,
    excluded_not_current_count:items.filter(item=>{const unit=todayLearningUnitId(item);return unit&&!digests.has(object(item.metadata).record_type)&&receipts.get(unit)?.activated!==true}).length,
    language_unknown_count:admitted.filter(item=>!object(item.metadata).language||['unknown','und'].includes(object(item.metadata).language)).length}}
}
