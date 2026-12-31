import { beforeEach, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../../tests/recording-kysely'
const m=vi.hoisted(()=>({wake:vi.fn(),known:vi.fn(),judge:vi.fn(),fallback:vi.fn(),ensure:vi.fn(),authority:vi.fn(),claim:vi.fn(),execute:vi.fn()}))
vi.mock('./ChatMemoryPassAuthority',()=>({requireChatMemoryPassAuthority:m.authority}))
vi.mock('./ChatMemoryPassNeighborJudgment',()=>({judgeMemoryPassNeighbor:m.judge}))
vi.mock('../../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService',()=>({readChatMemoryPassKnownMemory:m.known,judgeChatMemoryPassNeighbor:m.fallback}))
vi.mock('../../prepared-work/PreparedRetrievalPipelineService',()=>({wakePendingMemoryRepresentations:m.wake,PreparedRetrievalPipelineService:class{ensureRepresentations=m.ensure;executeClaimed=m.execute}}))
vi.mock('../../prepared-work/PreparedWorkLedgerService',()=>({PreparedWorkLedgerService:class{claim=m.claim}}))
import { finishChatMemoryPassRepresentations, isThreadBoundPredecessorTarget, type ChatMemoryPassNeighborCheck } from './ChatMemoryPassNeighbors'
const source={tenantId:'tenant',requestedByUserId:'owner',threadId:'thread',sessionId:'session',turnId:'turn',sourceRunId:'source',userMessageId:'user',replyMessageId:'reply'}
const authority={source,preparedJobId:'job',workerId:'worker',leaseGeneration:1}
const entry=(kind='fact',unit='anchor',extra={})=>({ref:unit,kind,unit_id:unit,outcome:'executed',activated:true,...extra}) as any
function port(pairs:unknown[]=[],prepare=true,representationStatus:string | (()=>string)='completed',saved?:unknown){
 const recording=createRecordingKysely(index=>{
  const sql=recording.queries[index]!.sql
  if(sql.includes('from "atomic_unit_derivation_source"'))return prepare?[{source_object_ref_id:'note-source'}]:[]
  if(sql.includes('from "agent_session_step"'))return [{result_json:{tool_result:saved}}]
  if(sql.includes('from "prepared_job"'))return[{status:typeof representationStatus==='function'?representationStatus():representationStatus}]
  if(sql.includes('from "chat_messages"'))return[{content:'Original source',created_at:new Date('2026-11-08T12:00Z')}]
  if(sql.includes('from atomic_unit_representation_binding n'))return pairs
  throw Error('Unexpected query: '+sql)
 })
 const checks:Array<{check:ChatMemoryPassNeighborCheck;judgments:unknown[]}>=[]
 const waits:string[][]=[]
 const run=(entries:any[],expectedJobs?:string[])=>recording.db.transaction().execute(trx=>finishChatMemoryPassRepresentations(trx,{authority,entries,objects:[],expectedJobs,onWait:w=>waits.push(w.jobs),onCheck:(check,judgments)=>checks.push({check,judgments:[...judgments]})}))
 return{...recording,checks,waits,run,last:()=>checks.at(-1)!.check}
}
beforeEach(()=>{
 vi.clearAllMocks();m.authority.mockResolvedValue({});m.ensure.mockResolvedValue({id:'representation-job'})
 m.known.mockResolvedValue([{unitId:'anchor'},{unitId:'other'}])
 m.judge.mockResolvedValue({judgment:'different',judgment_source:'jev',probability:0.1})
})
it('matches the writer target subject for thread-bound comparisons, regardless of thread scope',()=>{
 const threadScope={scope_type:'chat_thread',scope_object_id:'thread'}
 expect(isThreadBoundPredecessorTarget('owner_delegate','thread',{...threadScope,subject_type:'user',subject_object_id:'owner'})).toBe(false)
 expect(isThreadBoundPredecessorTarget('owner_delegate','thread',{...threadScope,subject_type:'chat_thread',subject_object_id:'other-thread'})).toBe(false)
 expect(isThreadBoundPredecessorTarget('owner_delegate','thread',{...threadScope,subject_type:'chat_thread',subject_object_id:'thread'})).toBe(true)
 expect(isThreadBoundPredecessorTarget('owner_delegate','thread',{...threadScope,subject_type:'topic',subject_object_id:'topic'})).toBe(false)
 expect(isThreadBoundPredecessorTarget('owner_attributed','thread',{...threadScope,subject_type:'topic',subject_object_id:'topic'})).toBe(false)
 expect(isThreadBoundPredecessorTarget('owner','thread',{...threadScope,subject_type:'user',subject_object_id:'owner'})).toBe(true)
})
it('distinguishes no new activated entry from an untested duplicate judgment',async()=>{
 const p=port();expect(await p.run([entry('fact','old',{outcome:'executed_no_effect'})])).toEqual([])
 expect(p.last()).toEqual({eligible_new_fact_anchors:0,status:'not_applicable',reason:'no_new_activated_entries',judgments:0})
 expect(p.queries).toHaveLength(0);expect(m.judge).not.toHaveBeenCalled()
})
it('keeps chat-note representation preparation and the original lookup, but explains zero fact anchors',async()=>{
 const p=port([],true);await p.run([entry('chat_note')])
 expect(m.ensure).toHaveBeenCalledWith({tenantId:'tenant',objectRefId:'note-source'})
 expect(m.known).toHaveBeenCalledTimes(1)
 expect(p.last()).toEqual({eligible_new_fact_anchors:0,status:'not_applicable',reason:'no_comparable_new_entry',judgments:0})
 expect(m.judge).not.toHaveBeenCalled()
})
it('defers inline representation races after enqueue and leaves committed entries intact',async()=>{
 const claimed={claimed:true,envelope:{leaseGeneration:2}}
 const cases=[
  {claim:claimed,error:Error('ATOMIC_REPRESENTATION_GENERATION_CHANGED')},
  {claim:claimed,error:Object.assign(Error('serialization failure'),{code:'40001'})},
  {claim:claimed,error:Object.assign(Error('transaction aborted'),{code:'25P02'})},
  {claim:claimed},
  {claim:{claimed:false,reason:'permanent_error'}},
 ]
 for (const [index,fixture] of cases.entries()) {
  m.claim.mockResolvedValueOnce(fixture.claim)
  if (fixture.claim.claimed) {
   if (fixture.error) m.execute.mockRejectedValueOnce(fixture.error)
   else m.execute.mockResolvedValueOnce({completed:false})
  }
  const p=port([],true,'pending')
  const committed=[entry()]
  expect(await p.run(committed)).toEqual([])
  expect(committed).toEqual([entry()])
  expect(p.last()).toEqual({eligible_new_fact_anchors:1,status:'deferred',reason:'representation_deferred',judgments:0})
  expect(m.ensure).toHaveBeenCalledTimes(index+1)
  expect(m.ensure).toHaveBeenLastCalledWith({tenantId:'tenant',objectRefId:'note-source'})
 }
 expect(m.execute).not.toHaveBeenCalled()
 expect(m.known).not.toHaveBeenCalled()
 expect(m.judge).not.toHaveBeenCalled()
})
it('counts unique executed fact/rule/preference anchors without including rejected or note entries',async()=>{
 const p=port();await p.run([entry(),entry(),entry('rule','rule'),entry('preference','pref'),entry('chat_note','note'),entry('fact','rejected',{activated:false})])
 expect(p.last()).toEqual({eligible_new_fact_anchors:3,status:'no_pair_met_predicates',reason:'no_pair_met_predicates',judgments:0})
})
it('explains an insufficient admitted-memory set without claiming Jev ran',async()=>{
 m.known.mockResolvedValue([{unitId:'anchor'}]);const p=port();await p.run([entry()])
 expect(p.last()).toMatchObject({eligible_new_fact_anchors:1,status:'no_pair_met_predicates',reason:'insufficient_known_memories',judgments:0})
 expect(m.judge).not.toHaveBeenCalled()
})
it('records a completed Jev judgment while preserving the existing returned judgment list',async()=>{
 const pair={unit_id:'anchor',other_id:'other',cosine:0.91};const p=port([pair]);const result=await p.run([entry()])
 expect(result).toEqual([{...pair,judgment:'different',judgment_source:'jev',probability:0.1}])
 expect(p.last()).toEqual({eligible_new_fact_anchors:1,status:'jev_ran',reason:'neighbor_judgments_completed',judgments:1})
 expect(m.judge).toHaveBeenCalledTimes(1)
})
it('preserves the existing native-to-pair fallback and truthful source metadata',async()=>{
 m.judge.mockImplementationOnce(async input=>{await input.fallback();return{judgment:'different',judgment_source:'pair_llm',fallback_reason:'uncertain'}})
 const p=port([{unit_id:'anchor',other_id:'other',cosine:0.9}]);const result=await p.run([entry()])
 expect(m.fallback).toHaveBeenCalledTimes(1);expect(m.judge).toHaveBeenCalledTimes(1)
 expect(result[0]).toMatchObject({judgment_source:'pair_llm',fallback_reason:'uncertain'})
 expect(p.last()).toMatchObject({status:'jev_ran',judgments:1})
})
it('keeps completed judgments if a later pair fails and rethrows the same error',async()=>{
 const error=Object.assign(Error('provider failure'),{code:'PROVIDER_ERROR'})
 m.known.mockResolvedValue([{unitId:'anchor'},{unitId:'other'},{unitId:'third'}])
 m.judge.mockResolvedValueOnce({judgment:'different',judgment_source:'jev'}).mockRejectedValueOnce(error)
 const p=port([{unit_id:'anchor',other_id:'other',cosine:0.91},{unit_id:'anchor',other_id:'third',cosine:0.9}])
 await expect(p.run([entry()])).rejects.toBe(error)
 expect(p.last()).toMatchObject({status:'jev_ran',reason:'neighbor_judgment_not_completed',judgments:1})
 expect(p.checks.at(-1)!.judgments).toHaveLength(1)
})
it('does not dispatch a pair whose units are absent from the admitted memory map',async()=>{
 m.known.mockResolvedValue([{unitId:'other'},{unitId:'third'}]);const p=port([{unit_id:'anchor',other_id:'other',cosine:0.91}]);await p.run([entry()])
 expect(p.last()).toMatchObject({status:'no_pair_met_predicates',reason:'pair_units_not_admitted',judgments:0})
 expect(m.judge).not.toHaveBeenCalled()
})


it('leaves the check unknown when lookup fails before any pair result rather than claiming no match',async()=>{
 const error=Object.assign(Error('lookup failed'),{code:'40001'});m.known.mockRejectedValueOnce(error)
 const p=port();await expect(p.run([entry()])).rejects.toBe(error)
 expect(p.checks).toEqual([]);expect(m.judge).not.toHaveBeenCalled()
})

it('binds the pending generation and judges once after its completion',async()=>{
 const pending=port([],true,'pending')
 await pending.run([entry()])
 expect(pending.waits).toEqual([['representation-job']])
 expect(m.judge).not.toHaveBeenCalled()
 const done=port([{unit_id:'anchor',other_id:'other',cosine:0.92}])
 await done.run([entry()],pending.waits[0])
 expect(done.waits).toEqual([])
 expect(done.last().reason).toBe('neighbor_judgments_completed')
 expect(m.judge).toHaveBeenCalledTimes(1)
})
it('reports missing lineage, failed indexing and changed generations before judgment',async()=>{
 const missing=port([],false)
 await missing.run([entry()])
 expect(missing.last().reason).toBe('source_missing')
 const failed=port([],true,'permanent_error')
 await failed.run([entry()])
 expect(failed.last().reason).toBe('representation_failed')
 const changed=port([{unit_id:'anchor',other_id:'other',cosine:0.92}])
 await changed.run([entry()],['prior-generation'])
 expect(changed.last().reason).toBe('representation_version_changed')
 expect(m.judge).not.toHaveBeenCalled()
})

it('returns the original result for a repeated completion of the same generation', async () => {
  vi.stubEnv('SARA_KNOWLEDGE_PREDECESSOR_JUDGE', 'jev')
  try {
    const check = { status: 'judge_ran', reason: 'neighbor_judgments_completed',
      eligible_new_fact_anchors: 1, judgments: 1, jobs: ['representation-job'] }
    const pair = { unit_id: 'anchor', other_id: 'other', relation: 'supersedes',
      action: 'supersede', head_version: '3', prior_head_version: '1' }
    const done = port([], true, 'completed', { pass: { neighbor_check: check }, neighbor_judgments: [pair] })
    expect(await done.run([entry()], check.jobs)).toEqual([pair])
    expect(done.last()).toEqual(check)
    expect(m.authority).toHaveBeenCalled()
    expect(m.ensure).not.toHaveBeenCalled()
    expect(m.known).not.toHaveBeenCalled()
  } finally { vi.unstubAllEnvs() }
})

it('searches admitted text before a failed index and reports the missing vector coverage', async () => {
  vi.stubEnv('SARA_KNOWLEDGE_PREDECESSOR_JUDGE', 'jev')
  try {
    m.known.mockResolvedValue([{ unitId: 'anchor' }])
    const failed = port([], true, 'permanent_error')
    await failed.run([entry()])
    expect(m.known).toHaveBeenCalledOnce()
    expect(failed.last()).toMatchObject({ status: 'deferred', reason: 'representation_failed',
      jobs: ['representation-job'], limitations: ['representation_failed'] })
  } finally { vi.unstubAllEnvs() }
})

it.each(['completed', 'pending', 'replaced'])('checks the vector generation after admission and before matching (%s)', async status => {
  vi.stubEnv('SARA_KNOWLEDGE_PREDECESSOR_JUDGE', 'jev')
  try {
    let ready = false
    const p = port([], true, () => ready && status !== 'pending' ? 'completed' : 'pending')
    m.known.mockImplementationOnce(async () => {
      ready = true
      if (status === 'replaced') m.ensure.mockResolvedValueOnce({ id: 'changed-generation' })
      return [{ unitId: 'anchor' }, { unitId: 'other' }]
    })
    // An empty admitted vector set still takes the combined text and vector path.
    if (status === 'completed') {
      m.known.mockReset().mockImplementationOnce(async () => { ready = true; return [{ unitId: 'anchor' }] })
    }
    await p.run([entry()])
    expect(m.ensure).toHaveBeenCalledTimes(2)
    expect(p.waits).toEqual(status === 'pending' ? [['representation-job']] : [])
    expect(p.last().reason).toBe(status === 'completed' ? 'insufficient_known_memories'
      : status === 'pending' ? 'representation_deferred' : 'representation_version_changed')
    expect(m.judge).not.toHaveBeenCalled()
  } finally { vi.unstubAllEnvs() }
})

it.each([true, false])('does not judge a generation replaced during admission (resume %s)', async resume => {
  vi.stubEnv('SARA_KNOWLEDGE_PREDECESSOR_JUDGE', 'jev')
  try {
    const p = port()
    m.known.mockImplementationOnce(async () => {
      m.ensure.mockResolvedValueOnce({ id: 'later-generation' })
      return [{ unitId: 'anchor' }, { unitId: 'other' }]
    })
    await p.run([entry()], resume ? ['representation-job'] : undefined)
    expect(p.last().reason).toBe('representation_version_changed')
    expect(p.waits).toEqual([])
    expect(m.judge).not.toHaveBeenCalled()
  } finally { vi.unstubAllEnvs() }
})

it.each([
  ['foss', 'EMBEDDING_PROVIDER_CREDENTIAL_MISSING', true],
  ['foss', 'EMBEDDING_PROVIDER_CREDENTIAL_CHANGED', false],
  ['foss', 'EMBEDDING_PROVIDER_ENDPOINT_UNAVAILABLE', false],
  ['hosted', 'EMBEDDING_PROVIDER_CREDENTIAL_MISSING', true],
  ['hosted', 'EMBEDDING_PROVIDER_CREDENTIAL_CHANGED', false],
  ['hosted', 'EMBEDDING_PROVIDER_ENDPOINT_UNAVAILABLE', false],
] as const)('reports a missing optional embedding key on %s for %s', async (mode, code, missing) => {
  vi.stubEnv('SARA_DEPLOYMENT_MODE', mode)
  try {
    const p = port()
    m.ensure.mockRejectedValueOnce(new Error(code))
    await p.run([entry('chat_note')])
    expect(p.last()).toMatchObject({ status: 'deferred', judgments: 0,
      reason: missing ? 'representation_deferred' : 'representation_lookup_failed',
      ...(missing && { limitations: [code] }) })
    expect(p.waits).toEqual(missing ? [[]] : [])
    expect(m.judge).not.toHaveBeenCalled()
  } finally { vi.unstubAllEnvs() }
})

it('retains the bound generation if the embedding key is removed during a FOSS review', async () => {
  vi.stubEnv('SARA_DEPLOYMENT_MODE', 'foss')
  try {
    const p = port()
    m.ensure.mockRejectedValueOnce(new Error('EMBEDDING_PROVIDER_CREDENTIAL_MISSING'))
    await p.run([entry()], ['bound-job'])
    expect(p.waits).toEqual([['bound-job']])
    expect(p.last()).toMatchObject({ status: 'deferred', judgments: 0 })
    expect(m.judge).not.toHaveBeenCalled()
  } finally { vi.unstubAllEnvs() }
})
