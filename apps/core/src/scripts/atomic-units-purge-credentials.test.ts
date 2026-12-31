import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { ProviderClientDispatcher } from '../ai-runtime/gateway/ProviderClientDispatcher'
import { AICallTraceService } from '../ai-runtime/traces/AICallTraceService'
import {
  assertCredentialRecordsAdmitted,
  credentialPurgeFailureCode,
  CredentialSourceAdmissionError,
  judgeCredentialRecords,
  parseCredentialJudgment,
  partitionCredentialScan,
  type CredentialScanRecord,
} from './atomic-units-purge-credentials'

const ID_A='29ac4649-0000-4000-8000-000000000001'
const ID_B='08b3988b-0000-4000-8000-000000000002'

describe('K0 credential purge judgment boundary', () => {
  it('retains only fixed failure classifications and never exception content', () => {
    expect(credentialPurgeFailureCode(new Error('K0_MODEL_OUTPUT_INVALID'))).toBe('K0_MODEL_OUTPUT_INVALID')
    expect(credentialPurgeFailureCode(Object.assign(new Error('synthetic private value'),{code:'42501'})))
      .toBe('K0_SQLSTATE_42501')
    expect(credentialPurgeFailureCode(new Error('synthetic private value'))).toBe('K0_INTERNAL_FAILURE')
  })

  it('accepts only opaque refs from the offered batch and never model prose', () => {
    const offered:CredentialScanRecord[]=[{kind:'atomic_unit',id:ID_A,content:{private:'canary-secret'}}]
    expect(parseCredentialJudgment(JSON.stringify({hit_refs:[`atomic_unit:${ID_A}`]}),offered))
      .toEqual([`atomic_unit:${ID_A}`])
    expect(()=>parseCredentialJudgment(JSON.stringify({hit_refs:[`atomic_unit:${ID_B}`]}),offered))
      .toThrow('K0_MODEL_RETURNED_UNKNOWN_REF')
    expect(()=>parseCredentialJudgment(JSON.stringify({hit_refs:[],reason:'canary-secret'}),offered))
      .toThrow('K0_MODEL_OUTPUT_INVALID')
  })

  it('reviews every record in bounded batches without dropping an oversized tail', () => {
    const records:CredentialScanRecord[]=[...Array.from({length:9},(_,index)=>({kind:'rag_chunk' as const,
      id:`00000000-0000-4000-8000-${String(index+1).padStart(12,'0')}`,content:'x'.repeat(12_000)}))
      ,{kind:'object_projection',id:'00000000-0000-4000-8000-000000000099',content:'y'.repeat(170_000)}]
    const batches=partitionCredentialScan(records)
    const reviewed=new Set(batches.flat().map((row)=>row.id))
    expect([...reviewed]).toEqual(records.map((row)=>row.id))
    expect(batches.flat().filter((row)=>row.id.endsWith('99')).length).toBeGreaterThan(1)
    expect(batches.every((batch)=>batch.length>0)).toBe(true)
  })

  it('keeps the canary only in memory and returns IDs only', async () => {
    const canary='K0-CANARY-DO-NOT-PERSIST-7319'
    const generate=vi.fn(async (input:any)=>{
      expect(JSON.stringify(input.messages)).toContain(canary)
      return {stop_reason:'final',final_text:JSON.stringify({hit_refs:[`atomic_unit:${ID_A}`]})}
    })
    const result=await judgeCredentialRecords({tenantId:'00000000-0000-4000-8000-000000000001',
      actorId:'00000000-0000-4000-8000-000000000002',records:[{kind:'atomic_unit',id:ID_A,content:canary}],
      gateway:{generate} as any})
    expect(result).toEqual([`atomic_unit:${ID_A}`])
    expect(JSON.stringify(result)).not.toContain(canary)
  })

  it('fails closed before egress for missing or denied canonical sources', async () => {
    const allowedRef='00000000-0000-4000-8000-000000000010'
    const deniedRef='00000000-0000-4000-8000-000000000011'
    const records:CredentialScanRecord[]=[
      {kind:'atomic_unit',id:ID_A,content:'allowed canary',sourceObjectRefIds:[allowedRef]},
      {kind:'rag_chunk',id:ID_B,content:'denied canary',sourceObjectRefIds:[deniedRef]},
    ]
    const readAdmission=vi.fn(async ({objectRefId}:{objectRefId:string})=>({admitted:objectRefId===allowedRef}))
    let rejected:unknown
    try {
      await assertCredentialRecordsAdmitted({db:{} as any,tenantId:'00000000-0000-4000-8000-000000000001',
        records,cache:new Map(),readAdmission})
    } catch (error) { rejected=error }
    expect(rejected).toBeInstanceOf(CredentialSourceAdmissionError)
    expect((rejected as CredentialSourceAdmissionError).recordIds).toEqual([ID_B])
    expect((rejected as CredentialSourceAdmissionError).priorHitIds).toEqual([])
    await expect(assertCredentialRecordsAdmitted({db:{} as any,
      tenantId:'00000000-0000-4000-8000-000000000001',records:[{...records[0],sourceObjectRefIds:[]}],
      cache:new Map(),readAdmission})).rejects.toMatchObject({recordIds:[ID_A]})
  })

  it('requires canonical owner/tenant thread access as well as semantic admission', async () => {
    const records:CredentialScanRecord[]=[{kind:'atomic_unit',id:ID_A,content:'synthetic',
      sourceObjectRefIds:[ID_B]}]
    const readAdmission=vi.fn(async()=>({admitted:true,
      object:{objectType:'chat_thread',objectId:ID_B}}))
    const assertThreadAccess=vi.fn(async():Promise<void>=>undefined)
    const input={db:{} as any,tenantId:ID_A,actorId:ID_B,records,readAdmission,assertThreadAccess}
    await assertCredentialRecordsAdmitted({...input,cache:new Map()})
    expect(assertThreadAccess).toHaveBeenCalledWith({tenant_id:ID_A,user_id:ID_B,thread_id:ID_B})
    assertThreadAccess.mockRejectedValueOnce(Object.assign(new Error('denied'),{code:'NOT_FOUND'}))
    await expect(assertCredentialRecordsAdmitted({...input,cache:new Map()}))
      .rejects.toMatchObject({recordIds:[ID_A]})
    assertThreadAccess.mockClear()
    await expect(assertCredentialRecordsAdmitted({...input,cache:new Map(),
      readAdmission:async()=>({admitted:false,object:{objectType:'chat_thread',objectId:ID_B}})}))
      .rejects.toMatchObject({recordIds:[ID_A]})
    expect(assertThreadAccess).not.toHaveBeenCalled()
    assertThreadAccess.mockRejectedValueOnce(new Error('database unavailable'))
    await expect(assertCredentialRecordsAdmitted({...input,cache:new Map()}))
      .rejects.toThrow('database unavailable')
  })

  it('uses the uncaptured canonical dispatcher and suppresses error details', () => {
    const source=readFileSync(resolve(process.cwd(),
      'apps/core/src/scripts/atomic-units-purge-credentials.ts'),'utf8')
    expect(source).toContain('new AIModelGateway(new ProviderClientDispatcher())')
    expect(source).not.toContain('createProviderClientDispatcher(')
    expect(source).not.toContain('beginProviderPayloadCapture(')
    expect(source).toContain('K0_CREDENTIAL_PURGE_FAILED (details suppressed)')
    expect(source).toContain("process.stderr.write('K0_SOURCE_ADMISSION_BLOCKED\\n')")
    expect(source).toContain('unexamined_ids:error instanceof CredentialSourceAdmissionError')
    expect(source).toContain('console.log=stderrConsole')
    expect(source).toContain('process.exitCode=2')
    expect(source).not.toContain('console.log(')
  })

  it('sends a canary through the real direct dispatcher while ledger and trace stay sanitized', async () => {
    const canary='K0-DIRECT-DISPATCH-CANARY-8441'
    const starts:any[]=[], outcomes:any[]=[]
    const dispatcher=new ProviderClientDispatcher({
      credentialResolver:{resolveCredentialForModel:vi.fn(async()=>({source:'operation_override',
        tenant_id:'00000000-0000-4000-8000-000000000001',user_id:'00000000-0000-4000-8000-000000000002',
        provider:'openai',provider_name:'openai',model:'gpt-4.1',credentialId:'00000000-0000-4000-8000-000000000003',
        apiKey:'provider-key-fixture',baseURL:'https://provider.example/v1',maxTokens:100,ignored_models:[]}))},
      ledger:{start:async(input:any)=>{starts.push(structuredClone(input));return {attemptId:input.attemptId,duplicate:false}},
        finish:async(input:any)=>{outcomes.push(structuredClone(input));return {duplicate:false}}},
      egressPolicyResolver:{resolveForTenant:vi.fn(async()=>null)},
      fetchProvider:vi.fn(async(_url:string,init:RequestInit)=>{
        expect(String(init.body)).toContain(canary)
        return new Response(JSON.stringify({id:'response_fixture',output:[],usage:{input_tokens:1,output_tokens:1}}))
      }),
      budget:{reserve:vi.fn(async()=>({configured:false,mode:'observe/warn',enforcementActive:false,
        wouldBlock:false,quality:'unconfigured',reservations:[]})),settleActual:vi.fn(async()=>[]),
        retainUnknownLiability:vi.fn(async()=>[]),releaseNotDelivered:vi.fn(async()=>[]),expireStale:vi.fn(async()=>0)},
      capacityAdmission:{acquire:vi.fn(async()=>({admitted:true,bypassed:false,waitMs:0,release:async()=>undefined}))},
      runtimeIdentity:()=>({runtimeEnvironment:'test',processName:'vitest'}),budgetRequired:()=>false,
    })
    const providerRequest:any={provider:'openai',protocol:'openai_responses',
      request:{model:'gpt-4.1',max_output_tokens:100,input:canary},
      sanitized_request_summary:{message_count:1,content_kind:'text'}}
    await dispatcher.call({providerRequest,runtime_context:{tenant_id:'00000000-0000-4000-8000-000000000001',
      user_id:'00000000-0000-4000-8000-000000000002',runtime_key:'canonical_knowledge.generation',
      lane:'admin.atomic-unit-credential-purge',trace_id:'00000000-0000-4000-8000-000000000004'}})
    const traceSummary=new AICallTraceService({} as any).requestSummary(providerRequest)
    expect(JSON.stringify({starts,outcomes,traceSummary})).not.toContain(canary)
    expect(traceSummary).toEqual({message_count:1,content_kind:'text'})
  })
})
