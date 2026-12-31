import { expect, it, vi } from 'vitest'
import { AtomicUnitStore, TENANT_WORKSPACE_KEY, type AtomicUnitAssessmentRecord, type AtomicUnitHeadRecord,
  type AtomicUnitPersistenceAdapter, type AtomicUnitRecord, type AtomicUnitTransaction, type AtomicUnitTransitionRecord } from './AtomicUnitStore'
import { appendMemoryWriteJudgmentAssessment, MEMORY_SOURCE_AUTHORSHIP_UNVERIFIED } from './MemoryWriteJudgmentAssessment'
const now=new Date('2026-11-10T15:00:00Z'),tenantId='00000000-0000-4000-8000-000000000001',unitId='00000000-0000-4000-8000-000000000002'
const request={tenantId,unitId,jobId:'00000000-0000-4000-8000-000000000003',attempt:1,state:'unjudged_expired' as const,reason:'billing'}
function harness(){
 const unit={id:unitId,tenantId,workspaceKey:TENANT_WORKSPACE_KEY,value:{type:'string',value:'TEST original statement'},semanticFingerprint:'a'.repeat(64),canonicalMeaningHash:'b'.repeat(64)} as AtomicUnitRecord
 const initial:AtomicUnitAssessmentRecord={id:'initial-assessment',unitId,tenantId,workspaceKey:TENANT_WORKSPACE_KEY,
  supportState:'supported',confirmationState:'unreviewed',authorityClass:'user_explicit',confidenceKind:'deterministic',
  limitations:['CURRENT_POLICY_LIMITATION','memory_write_judgment=unjudged'],sourceSetHash:'c'.repeat(64),evidenceSetHash:'d'.repeat(64),
  authorityPolicyVersion:'authority.v1',labelPolicyVersion:'label.v1',assessorKind:'model',assessorVersion:'initial',operationId:'initial-op',createdAt:now}
 const originalHead={key:{tenantId,workspaceKey:TENANT_WORKSPACE_KEY,headKeyHash:'e'.repeat(64)},currentUnitId:unitId,
  currentAssessmentId:initial.id,exposureState:'active',headVersion:4,winningOperationId:'original-op',updatedAt:now} as AtomicUnitHeadRecord
 let head:AtomicUnitHeadRecord|undefined=structuredClone(originalHead),lifecycle:'active'|'inactive'='active'
 const assessments=[initial],transitions:AtomicUnitTransitionRecord[]=[]
 const tx:Partial<AtomicUnitTransaction>={
  getAssessmentByOperation:vi.fn(async op=>assessments.find(a=>a.operationId===op)),getUnit:vi.fn(async()=>unit),
  getLatestAssessment:vi.fn(async()=>assessments.at(-1)),getLatestTransition:vi.fn(async()=>({nextState:lifecycle,sequence:7})),
  nextTransitionSequence:vi.fn(async()=>8+transitions.length),listHeadsForUnit:vi.fn(async()=>head?[head]:[]),
  getHead:vi.fn(async()=>head),appendAssessment:vi.fn(async a=>{assessments.push(a);return 'inserted' as const}),
  appendTransition:vi.fn(async t=>{transitions.push(t);return 'inserted' as const}),
  compareAndSetHead:vi.fn(async input=>{if(head?.headVersion!==input.expectedVersion)return undefined;head={key:input.key,headVersion:input.expectedVersion+1,...input.next};return head}),
 }
 const adapter={transaction:async(work:any)=>{const beforeA=assessments.length,beforeT=transitions.length,beforeH=structuredClone(head)
  try{return await work(tx as AtomicUnitTransaction)}catch(error){assessments.splice(beforeA);transitions.splice(beforeT);head=beforeH;throw error}}} as AtomicUnitPersistenceAdapter
 return{store:new AtomicUnitStore(adapter),unit,initial,originalHead,tx,assessments,transitions,getHead:()=>head,
  headless:()=>{head=undefined;lifecycle='inactive'}}
}
it('expires through append-only assessment and paired head CAS, preserving value, policy and exposure',async()=>{
 const f=harness(),original=structuredClone(f.unit),oldAssessment=structuredClone(f.initial)
 expect(await appendMemoryWriteJudgmentAssessment(f.store,request)).toBe(true)
 expect(f.unit).toEqual(original);expect(f.initial).toEqual(oldAssessment)
 const next=f.assessments[1]!
 expect(next.limitations).toEqual(['CURRENT_POLICY_LIMITATION','memory_write_judgment=unjudged_expired'])
 for(const key of ['supportState','confirmationState','authorityClass','confidenceKind','sourceSetHash','evidenceSetHash','authorityPolicyVersion','labelPolicyVersion'] as const)
  expect(next[key]).toEqual(f.initial[key])
 expect(f.getHead()).toMatchObject({currentUnitId:unitId,currentAssessmentId:next.id,exposureState:'active',headVersion:5})
 expect(f.transitions).toHaveLength(2)
 expect(f.transitions[1]).toMatchObject({transitionType:'head_reaffirmed',previousState:'active',nextState:'active',
  priorAssessmentId:f.initial.id,nextAssessmentId:next.id,priorHeadUnitId:unitId,nextHeadUnitId:unitId,
  priorHeadExposureState:'active',nextHeadExposureState:'active',expectedHeadVersion:4,resultingHeadVersion:5})
})
it('successful judgment replaces only the judgment limitation and an exact retry appends nothing',async()=>{
 const f=harness(),input={...request,state:'judged' as const,reason:'accepted'}
 expect(await appendMemoryWriteJudgmentAssessment(f.store,input)).toBe(true)
 expect(f.assessments[1]!.limitations).toEqual(['CURRENT_POLICY_LIMITATION','memory_write_judgment=judged'])
 expect(await appendMemoryWriteJudgmentAssessment(f.store,input)).toBe(false)
 expect(f.assessments).toHaveLength(2);expect(f.transitions).toHaveLength(2)
})

it.each(['foreign', 'misbound_subject'])('retains the active assertion with unverified authorship after %s', async reason => {
  const f = harness()
  f.initial.confirmationState = 'user_confirmed'
  f.initial.authorityClass = 'user_confirmed'
  const original = structuredClone(f.unit)
  const input = { ...request, reason, state: 'judged' as const, sourceAuthorshipUnverified: true }
  expect(await appendMemoryWriteJudgmentAssessment(f.store, input)).toBe(true)
  const assessment = f.assessments[1]!
  expect(assessment).toMatchObject({
    authorityClass: 'source_explicit',
    confirmationState: 'unreviewed',
    limitations: ['CURRENT_POLICY_LIMITATION', 'memory_write_judgment=judged', MEMORY_SOURCE_AUTHORSHIP_UNVERIFIED],
  })
  expect(f.initial).toMatchObject({ authorityClass: 'user_confirmed', confirmationState: 'user_confirmed' })
  expect(f.unit).toEqual(original)
  expect(f.getHead()).toMatchObject({ currentUnitId: unitId, currentAssessmentId: assessment.id, exposureState: 'active' })
  expect(await appendMemoryWriteJudgmentAssessment(f.store, input)).toBe(false)
  expect(f.assessments).toHaveLength(2)
  expect(f.transitions).toHaveLength(2)
})

it('a headless retracted unit retains its inactive lifecycle while its metadata is appended',async()=>{
 const f=harness();f.headless()
 expect(await appendMemoryWriteJudgmentAssessment(f.store,request)).toBe(true)
 expect(f.transitions).toHaveLength(1)
 expect(f.transitions[0]).toMatchObject({previousState:'inactive',nextState:'inactive',transitionType:'reassessed'})
 expect(f.tx.compareAndSetHead).not.toHaveBeenCalled()
})
it('a different tenant cannot append assessment history',async()=>{
 const f=harness();await expect(appendMemoryWriteJudgmentAssessment(f.store,{...request,tenantId:'other'})).rejects.toThrow('outside its tenant')
 expect(f.assessments).toHaveLength(1);expect(f.transitions).toHaveLength(0)
})
it('an assessment changed since the current head is rejected rather than copied over',async()=>{
 const f=harness();vi.mocked(f.tx.getLatestAssessment!).mockResolvedValue({...f.initial,id:'concurrently-reassessed'})
 await expect(appendMemoryWriteJudgmentAssessment(f.store,request)).rejects.toThrow('assessment/head fence')
 expect(f.assessments).toHaveLength(1);expect(f.transitions).toHaveLength(0)
})
it('a head changed after discovery is rejected before appending',async()=>{
 const f=harness();vi.mocked(f.tx.getHead!).mockResolvedValue({...f.originalHead,headVersion:5})
 await expect(appendMemoryWriteJudgmentAssessment(f.store,request)).rejects.toThrow('assessment/head fence')
 expect(f.assessments).toHaveLength(1)
})
it('CAS loss rolls back the appended metadata and transition with the caller transaction',async()=>{
 const f=harness();vi.mocked(f.tx.compareAndSetHead!).mockResolvedValue(undefined)
 await expect(appendMemoryWriteJudgmentAssessment(f.store,request)).rejects.toThrow('head version fence')
 expect(f.assessments).toHaveLength(1);expect(f.transitions).toHaveLength(0);expect(f.getHead()!.headVersion).toBe(4)
})
it('an invalid attempt is rejected before opening the store transaction',async()=>{
 const f=harness();await expect(appendMemoryWriteJudgmentAssessment(f.store,{...request,attempt:0})).rejects.toThrow('attempt is invalid')
 expect(f.tx.getUnit).not.toHaveBeenCalled()
})
