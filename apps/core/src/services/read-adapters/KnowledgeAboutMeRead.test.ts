import { describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../../config/database'

const state = vi.hoisted(() => ({ authorized: true, admitted: true }))
vi.mock('../TenantAccessService', () => ({ TenantAccessService: class {
  resolveTenantContextFresh = async (input: {requestedTenantId:string}) => ({
    tenantId: input.requestedTenantId, tenantRole: state.authorized ? 'user' : null,
    memberships: state.authorized ? [{tenant_id: input.requestedTenantId}] : [],
  })
} }))
vi.mock('../semantic-memory/admission/KyselySemanticSourceAdmissionReadRepository', () => ({
  createKyselySemanticSourceAdmissionReadRepository: () => ({ readCurrentRules: async () => [] }),
}))
vi.mock('../semantic-memory/admission/SemanticSourceAdmissionService', () => ({ SemanticSourceAdmissionService: class {
  read = async () => ({ admitted: state.admitted, object: { sourceVersion: '1', sourceHash: 'aa' } })
} }))
import { KnowledgeAtomicReadGateway } from './KnowledgeAtomicReadGateway'
import { KnowledgeReadAdapter, type KnowledgeWorkspaceReadInput } from './KnowledgeReadAdapter'

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '10000000-0000-4000-8000-000000000001'
const subjectId = '20000000-0000-4000-8000-000000000001'
const sourceId = '30000000-0000-4000-8000-000000000001'
const input = {tenantId, userId, objectType:'user' as const, objectId:userId}
function fixture() {
  state.authorized = true; state.admitted = true
  const queries: CompiledQuery[] = []
  const unit = (id: string, extra: Record<string,unknown> = {}) => ({ id, subject_object_ref_id:subjectId,
    primary_scope_object_ref_id:subjectId, label_key:'user.communication_preference', unit_type:'preference',
    value_type:'structured', schema_version:1, qualifier_schema_version:1, sensitivity:'normal',
    value_json:{type:'structured',schema_id:'preference.v1',fields:{preference:'Mein wörtlicher Satz.'}},
    qualifiers_json:{}, value_ciphertext:null, qualifiers_ciphertext:null,
    assessment:{support_state:'supported',confirmation_state:'user_confirmed'}, observed_at:'2026-10-20T10:00:00Z',
    lifecycle_state:'active', exposure_state:'active', lifecycle_at:'2026-10-20T10:00:00Z', ...extra })
  let rows = [unit('active'), unit('retracted',{lifecycle_state:'inactive',exposure_state:null,transition_type:'user_retract'}),
    unit('expired',{valid_until:'2020-01-01T00:00:00Z'}),
    unit('weekly',{label_key:'user.weekly_priority'}), unit('unassessed',{assessment:null})]
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.startsWith('select "id" from "object_ref"')) return {rows:[{id:subjectId}]}
    if (query.sql.includes('lifecycle.next_state AS lifecycle_state')) return {rows}
    if (query.sql.includes("'source'::text AS kind")) return {rows:rows.map(row => ({
      unit_id:row.id,source_object_ref_id:sourceId,source_version:'1',source_hash:'aa',kind:'source',
    }))}
    if (query.sql.includes('SELECT ref.*')) return {rows:[
      {id:subjectId,object_type:'user',object_id:userId}, {id:sourceId,object_type:'chat_message',object_id:sourceId},
    ]}
    return {rows:[]}
  } }) as never
  const db = new Kysely<Database>({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,
    createIntrospector:instance=>new PostgresIntrospector(instance),createQueryCompiler:()=>new PostgresQueryCompiler()}})
  return {gateway:new KnowledgeAtomicReadGateway(db),db,queries,setRows:(next:typeof rows)=>{rows=next}}
}

describe('own-user stored knowledge lifecycle', () => {
  it('includes literal preferences, weekly focus and withdrawn/expired units, retaining unassessed units as unknown', async () => {
    const {gateway,db,queries} = fixture()
    const result = await gateway.read(input)
    expect(result?.records.map(row=>[row.ref,row.status])).toEqual([
      ['atomic_unit:active','active'],['atomic_unit:retracted','retracted'],
      ['atomic_unit:expired','expired'],['atomic_unit:weekly','active'],['atomic_unit:unassessed','unknown'],
    ])
    expect(result?.records[0]?.value).toMatchObject({fields:{preference:'Mein wörtlicher Satz.'}})
    expect(result?.omittedCount).toBe(0)
    expect(result?.records[4]).toMatchObject({assessment_available:false,support_state:'unknown',confirmation_state:'unreviewed'})
    const units = queries.find(query=>query.sql.includes('lifecycle.next_state AS lifecycle_state'))!
    expect(units.parameters).toContain(tenantId)
    expect(units.parameters).toContain(subjectId)
    expect(units.sql).toContain('ORDER BY t.unit_sequence DESC LIMIT 1')
    expect(units.sql).not.toContain("exposure_state IN ('active'")
    expect(units.sql).not.toMatch(/JOIN chat_messages|m\.content/)
    const refs=queries.find(query=>query.sql.includes('SELECT ref.*'))!
    expect(refs.parameters).toContain(userId)
    expect(refs.sql).toContain('t.owner_user_id =')
    expect(refs.sql).toContain('m.ai_context_enabled = true')
    expect(refs.sql).toContain('ref.no_ai_usage = false')
    await db.destroy()
  })

  it('denies actor substitution/missing membership and omits lineage denied by current admission', async () => {
    const {gateway,db,queries} = fixture()
    await expect(gateway.read({...input,objectId:sourceId})).rejects.toThrow('ABOUT_ME_ACTOR_REQUIRED')
    state.authorized=false
    await expect(gateway.read(input)).rejects.toThrow('ABOUT_ME_WORKSPACE_ACCESS_DENIED')
    expect(queries).toHaveLength(0)
    state.authorized=true;state.admitted=false
    const result=await gateway.read(input)
    expect(result?.records).toEqual([])
    expect(result?.omittedCount).toBe(5)
    await db.destroy()
  })

  it('binds the adapter to its acting user, preserves complete overflow, and rejects subject selectors', async () => {
    const records=Array.from({length:90},(_,index)=>({ref:`atomic_unit:${index}`,label_key:'user.weekly_priority',
      status:index===0?'retracted':index===1?'expired':'active',observed_at:'2026-10-20T10:00:00Z',sources:[],
      value:{type:'string',value:`Literal ${index} ${'x'.repeat(1000)}`}}))
    const read=vi.fn(async ()=>({records,revision:'own-v1',examinedCount:90,omittedCount:0,
      participation:{considered:0,without_units:0,unresolved:0}}))
    const adapter=new KnowledgeReadAdapter({} as never,{} as never,{atomic:{read}})
    const request:KnowledgeWorkspaceReadInput={domain:'knowledge',readMode:'about_me',tenantId,userId,
      answerContract:'list',count:3}
    const seen:string[]=[]
    let cursor:string|undefined
    do {
      const result=await adapter.read({...request,cursor})
      seen.push(...result.records.map(row=>String(row.ref)))
      expect(result.meta.query_shape).toBe('knowledge.about_me')
      expect(result.meta.limitations.join(' ')).toContain('No old chat transcript')
      expect(result.meta.limitations.join(' ')).toContain('do not supplement this answer with old chat lists or transcripts')
      expect(result.meta.answerability?.reason_code).not.toBe('unknown_executed_shape')
      for (const record of result.records) {
        const claim=JSON.parse(String(record.assertion_json))
        const original=records.find(row=>row.ref===record.ref)!
        expect(claim.value).toEqual(original.value)
        if (original.status==='retracted'||original.status==='expired') {
          expect(claim.section).toBe('history')
          expect(claim.applicability).toContain('Gilt nicht mehr')
        } else expect(claim.applicability).toBeUndefined()
      }
      cursor=result.meta.continuation.token??undefined
    } while(cursor)
    expect(seen).toEqual(records.map(row=>row.ref))
    expect(read).toHaveBeenCalledWith({tenantId,userId,objectType:'user',objectId:userId,signal:undefined})
    await expect(adapter.read({...request,name:'Another user'})).rejects.toMatchObject({code:'invalid_request'})
  })

  it('allows an answer from complete own memory and discloses admission gaps without an old-chat fallback', async () => {
    for (const omittedCount of [0, 15]) {
      const read=vi.fn(async ()=>({records:[{ref:'atomic_unit:withdrawn',section:'current',
        status:'retracted',value:{type:'string',value:'Antworte mit einem Emoji am Ende.'},sources:[]}],
        revision:'own-withdrawn-v1',examinedCount:1+omittedCount,omittedCount,
        participation:{considered:0,without_units:0,unresolved:0}}))
      const adapter=new KnowledgeReadAdapter({} as never,{} as never,{atomic:{read}})
      const result=await adapter.read({domain:'knowledge',readMode:'about_me',tenantId,userId,answerContract:'explain'})
      expect(result.meta.answerability).toMatchObject({answerability:'USEFUL_PARTIAL',directive:null})
      // Interpretive answers retain their existing partial ceiling even with complete source coverage.
      expect(result.meta.coverage.complete_for_request).toBe(false)
      const list=await adapter.read({domain:'knowledge',readMode:'about_me',tenantId,userId,answerContract:'list'})
      expect(list.meta.answerability?.answerability).toBe(omittedCount===0?'AUTHORITATIVE':'USEFUL_PARTIAL')
      expect(list.meta.coverage.complete_for_request).toBe(omittedCount===0)
      if (omittedCount) expect(result.meta.limitations.join(' ')).toContain('15 units were withheld')
      const claim=JSON.parse(String(result.records[0]?.assertion_json))
      expect(claim).toMatchObject({section:'history',status:'retracted',
        value:{value:'Antworte mit einem Emoji am Ende.'},applicability:expect.stringContaining('Gilt nicht mehr')})
      const meta=result.meta as typeof result.meta & {atomic_window:{full_record_cursor_prefix:string}}
      const cursor=meta.atomic_window.full_record_cursor_prefix+String(result.records[0]?.full_record_cursor_suffix??'')
      const detail=await adapter.read({domain:'knowledge',readMode:'about_me',tenantId,userId,answerContract:'explain',cursor})
      expect(detail.records[0]).toMatchObject({section:'history',applicability:claim.applicability})
    }
  })
})
