import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'
import { KnowledgeRetrievalService } from './KnowledgeRetrievalService'

const { flags, canonicalDense, oldRuntime } = vi.hoisted(() => ({
  flags: { KNOWLEDGE_CANONICAL_DENSE_ENABLED: false }, canonicalDense: vi.fn(), oldRuntime: vi.fn(),
}))
vi.mock('../config/env', () => ({ env: flags }))
vi.mock('./retrieval/RetrievalGatewayService', () => ({
  PreparedRetrievalBranchProvider: class {
    constructor(private db: any) {}
    async dense(input: any) {
      const result = await canonicalDense(input)
      await input.eligibleKnowledgeRecords.query.execute(this.db)
      return result
    }
  },
}))
vi.mock('./KnowledgeEmbeddingService', () => ({ getKnowledgeEmbeddingService: () => ({
  resolveEmbeddingRuntime: oldRuntime, generateEmbeddingVector: async () => { throw Error('OLD_PROVIDER_MUST_NOT_RUN') },
}) }))
vi.mock('./KnowledgeFragmentService', () => ({ KnowledgeFragmentService: class { constructor() { throw new Error('LEGACY_FRAGMENT_READER_MUST_NOT_RUN') } } }))
const tenant='10000000-0000-4000-8000-000000000001', user='20000000-0000-4000-8000-000000000002'
const candidate={ id:'canonical-one', record_type:'asset_digest', title:'Fixture', summary_short:'Summary',
  summary_long:'Canonical authorized content', status_text:null, language:null, importance_score:0.5, metadata_json:{} }
function fixture(lexical:any[]=[], vector:any[]=[candidate]) {
  const f=createRecordingKysely(index => {
    const sql=f.queries[index]!.sql
    if(sql.includes('FROM public.integration_account ia'))return [{id:'active'}]
    if(sql.includes('ts_rank'))return lexical
    if(sql.includes('and r.id in'))return vector
    return []
  })
  return {...f, service:new KnowledgeRetrievalService(f.db)}
}
beforeEach(() => { flags.KNOWLEDGE_CANONICAL_DENSE_ENABLED=false; canonicalDense.mockReset(); oldRuntime.mockReset(); oldRuntime.mockResolvedValue(null) })
describe('operator-controlled canonical knowledge Dense', () => {
  it('keeps prepared Dense off without the operator switch and never calls its embedding path', async () => {
    const {service}=fixture([candidate])
    const result=await service.retrieve({tenantId:tenant,userId:user,query:'Fixture',consumerType:'semantic_search'})
    expect(result.results.map(row=>row.knowledgeRecordId)).toEqual([candidate.id])
    expect(canonicalDense).not.toHaveBeenCalled()
    expect(oldRuntime).toHaveBeenCalledOnce()
  })
  it('uses the canonical workload only after opt-in and preserves complete source/record admission', async () => {
    flags.KNOWLEDGE_CANONICAL_DENSE_ENABLED=true
    canonicalDense.mockResolvedValue({branch:'dense',hits:[{candidate_ref:'knowledge_record:'+candidate.id,vector_distance:0.2}]})
    const {service,queries}=fixture()
    const result=await service.retrieve({tenantId:tenant,userId:user,query:'Fixture',consumerType:'semantic_search'})
    expect(oldRuntime).not.toHaveBeenCalled()
    expect(canonicalDense).toHaveBeenCalledOnce()
    const call=canonicalDense.mock.calls[0]![0]
    expect(call.eligibleKnowledgeRecords.excludedSourceTypes).toContain('email_message')
    expect(call.eligibleKnowledgeRecords).toMatchObject({userId:user,mailboxAccess:{tenantId:tenant,mailboxOwnerUserId:user}})
    const eligibility=queries.find(q=>q.sql.includes('as knowledge_record_id'))!
    expect(eligibility.sql).toContain('personal_asset.id = "object_ref"."object_id"')
    expect(eligibility.sql).toContain('personal_asset.no_ai_usage = FALSE')
    expect(eligibility.sql).toContain('public.integration_account readable_mailbox')
    expect(eligibility.sql).toContain('evidence.source_entity_id IS DISTINCT FROM r.primary_entity_id')
    expect(eligibility.sql).not.toMatch(/limit\s+\$\d+\s*$/i)
    const reread=queries.find(q=>q.sql.includes('and r.id in'))!
    expect(reread.sql).toContain('personal_asset.id::text = r.primary_entity_id')
    expect(result.results.map(row=>row.knowledgeRecordId)).toEqual([candidate.id])
  })
  it('keeps missing canonical configuration lexical-only, without falling back to old query settings', async () => {
    flags.KNOWLEDGE_CANONICAL_DENSE_ENABLED=true
    canonicalDense.mockRejectedValue(new Error('No valid embedding runtime binding for prepared.embedding.query.'))
    const {service}=fixture([candidate])
    expect((await service.retrieve({tenantId:tenant,userId:user,query:'Fixture',consumerType:'semantic_search'})).results).toHaveLength(1)
    expect(oldRuntime).not.toHaveBeenCalled()
  })
  it('does not hide policy or database failures as an unavailable profile', async () => {
    flags.KNOWLEDGE_CANONICAL_DENSE_ENABLED=true; canonicalDense.mockRejectedValue(new Error('POLICY_DENIED'))
    const {service}=fixture()
    await expect(service.retrieve({tenantId:tenant,userId:user,query:'Fixture',consumerType:'semantic_search'})).rejects.toThrow('POLICY_DENIED')
  })
  it('replaces weak lexical Chat candidates within the existing five slots, never adding raw chunks', async () => {
    flags.KNOWLEDGE_CANONICAL_DENSE_ENABLED=true
    const vectors=Array.from({length:5},(_,i)=>({...candidate,id:'vector-'+i}))
    canonicalDense.mockResolvedValue({branch:'dense',hits:vectors.map(row=>({candidate_ref:'knowledge_record:'+row.id,vector_distance:0.1,chunk_text:'RAW_CHUNK_MUST_NOT_ENTER_CONTEXT'}))})
    const lexical=Array.from({length:5},(_,i)=>({...candidate,id:'lexical-'+i,lexical_score:0.01}))
    const {service}=fixture(lexical,vectors)
    const result=await service.retrieve({tenantId:tenant,userId:user,query:'Fixture',consumerType:'chat',maxResults:5})
    expect(result.results.map(row=>row.knowledgeRecordId)).toEqual(vectors.map(row=>row.id))
    expect(result.results).toHaveLength(5)
    expect(canonicalDense.mock.calls[0]![0].limit).toBe(10)
    expect(JSON.stringify(result.results)).not.toContain('RAW_CHUNK_MUST_NOT_ENTER_CONTEXT')
  })
})
