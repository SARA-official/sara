import { readTodayLearningSubjectsPage } from '../../db/repositories/atomicUnitToday'
import { readTodayLearningCandidatesPage } from '../../db/repositories/atomicUnitToday'
import { type Kysely } from 'kysely'
import type {Database} from '../../config/database'
import type {LagebildScope} from '../lagebild/types'
import {KnowledgeRetractionService} from '../atomic-units/KnowledgeRetractionService'
import {TypedValueSchema} from '../atomic-units/AtomicUnitTypes'
import {renderTypedValue} from '../atomic-units/AtomicUnitProjectionRenderer'

const LEARNED_SOURCE_KINDS=new Set(['owner','mail','document','web','tool','record'])
const SUPPORTING_ROLES=new Set(['supporting','independent_confirmation','visual_confirmation'])
export type QuotedEvidenceIdentity={address_hash:string;source_hash:string;source_version:string;role:string}
const evidenceIdentity=(evidence:QuotedEvidenceIdentity)=>JSON.stringify([
  evidence.address_hash,evidence.source_hash,evidence.source_version,evidence.role,
])
export function todayLearningWindow(now:Date,lastVisitAt:unknown) {
  const visit=typeof lastVisitAt==='string'?Date.parse(lastVisitAt):NaN
  const valid=Number.isFinite(visit)&&visit<=now.getTime()
  return {from:new Date(valid?visit:now.getTime()-7*86400000),to:now,basis:valid?'last_visit' as const:'seven_days' as const}
}

/** Build-only identity inventory. AU4 remains the sole owner of body/current/source admission. */
export async function readTodayAtomicLearnings(db:Kysely<Database>,scope:LagebildScope,now:Date,lastVisitAt:unknown) {
  const window=todayLearningWindow(now,lastVisitAt)
  const items: Awaited<ReturnType<typeof readPage>>['items'] = []
  const receipts: Awaited<ReturnType<KnowledgeRetractionService['readReceiptUnits']>> = new Map()
  const subjects = new Map<string, {unit_id:string; object_type:string; object_id:string}>()
  let candidateCount=0, modelOnlyCount=0, unverifiedCount=0
  let after:string|null=null
  do {
    const page=await readTodayLearningCandidatesPage(db, scope, window, after)
    const result=await readPage(db,scope,page.rows)
    candidateCount+=page.rows.length
    modelOnlyCount+=result.modelOnlyCount
    unverifiedCount+=result.unverifiedCount
    for(const item of result.items){
      const id=item.metadata.atomic_unit_id
      const subject=result.visible.get(id)
      if(!subject)continue
      items.push(item)
      receipts.set(id,result.receipts.get(id)!)
      if(subject.object_type && subject.object_id)subjects.set(id,{unit_id:id,object_type:subject.object_type,object_id:subject.object_id})
    }
    after=page.next
  } while(after)
  return {items,receipts,subjects,window,candidateCount,modelOnlyCount,unverifiedCount}
}

async function readPage(db:Kysely<Database>,scope:LagebildScope,
  candidates:Awaited<ReturnType<typeof readTodayLearningCandidatesPage>>['rows']) {
  const receipts:Awaited<ReturnType<KnowledgeRetractionService['readReceiptUnits']>>=candidates.length?await new KnowledgeRetractionService(db).readReceiptUnits(scope,candidates.map(row=>row.id)):new Map()
  let modelOnlyCount=0,unverifiedCount=0
  const items=candidates.flatMap(candidate=>{
    const receipt=receipts.get(candidate.id)
    // Recheck mutable assessment and recorded origin after the canonical current read.
    if(!receipt?.activated||receipt.assessment.confirmation_state!=='unreviewed'||receipt.lineage.origin_kind!=='model')return []
    // Quote presence is identity metadata only. The same immutable evidence must survive AU4's
    // current source admission; run-wide derivations and assistant prose are never learned proof.
    const quoted=new Set((candidate.quoted_evidence??[]).map(evidenceIdentity))
    const evidence=receipt.lineage.evidence_refs
    const qualified=evidence.filter(ref=>ref.provenance&&LEARNED_SOURCE_KINDS.has(ref.provenance.source)&&
      SUPPORTING_ROLES.has(ref.role)&&quoted.has(evidenceIdentity(ref)))
    if(!qualified.length){
      if(evidence.length&&evidence.every(ref=>ref.provenance?.source==='sara'))modelOnlyCount++
      else unverifiedCount++
      return []
    }
    const mailRefs=[...new Set(qualified.filter(ref=>ref.object_type==='email_message')
      .map(ref=>`email_message:${ref.object_id}`))]
    return [{id:`atomic_unit:${candidate.id}`,summary:renderTypedValue(TypedValueSchema.parse(receipt.value)),title:'SARA',
      href:`/settings/memory?unit=${candidate.id}`,created_at:candidate.created_at instanceof Date?candidate.created_at.toISOString():candidate.created_at,
      metadata:{atomic_unit_id:candidate.id,record_type:receipt.unit_type,
        language:null,mail_source_refs:mailRefs}}]
  })
  const ids=items.map(item=>item.metadata.atomic_unit_id)
  const subjects=ids.length?(await collectRepositoryPages(after => readTodayLearningSubjectsPage(db, scope, ids, after))).rows:[]
  return {items,receipts,visible:new Map(subjects.map(subject=>[subject.unit_id,subject])),modelOnlyCount,unverifiedCount}
}

async function collectRepositoryPages<Row>(read: (after: string | null) => Promise<{ rows: Row[]; next: string | null }>) {
  const rows: Row[] = []
  let after: string | null = null
  do {
    const page = await read(after)
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return { rows }
}
