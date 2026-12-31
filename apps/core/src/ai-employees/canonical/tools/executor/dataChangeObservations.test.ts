import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../../config/env',()=>({env:{}}))
vi.mock('../../../../config/env-loader',()=>({loadEnv:()=>({NODE_ENV:'test'})}))
import { finishDataChangeObservations } from './dataChangeObservations'
import type { CanonicalAgentExecutorInput, Db } from './shared'
const input = (toolName:string,entity='task',fields:Record<string,unknown>={description:'TEST',status:'done'}):CanonicalAgentExecutorInput => ({
  tenantId:'tenant',agentId:'agent',userId:'owner',toolName:toolName as never,payload:{},
  runtime:{sessionId:'session',runId:'run',stepId:'step',toolCallId:'call',
    dataChangeContract:{schema:'sara.data-change-observations.v1',entity:entity as never,reference:`${entity}:id`,fields}},
})
const db={} as Db
const persist = vi.fn<typeof import('../../../../services/data-change/fieldObservations').persistDataChangeObservations>(async()=>({count:1,sourced:0,noSource:1}))
describe('data.change confirmed field observations',()=>{
  it('records each split command only after its own confirmed write and labels no_source per field',async()=>{
    persist.mockClear()
    const first=JSON.parse(await finishDataChangeObservations(db,input('task_update'),JSON.stringify({status:'updated',record_ref:'task:id'}),persist))
    expect(persist.mock.calls[0][1].fields).toEqual({description:'TEST'})
    expect(first.field_observations.fields).toEqual({description:{source_status:'no_source'}})
    await finishDataChangeObservations(db,input('task_status_move'),JSON.stringify({status:'success',task:{id:'id'}}),persist)
    expect(persist.mock.calls[1][1].fields).toEqual({status:'done'})
  })
  it('does not claim observations for a rejected, failed or deduplicated write',async()=>{
    persist.mockClear()
    for(const status of ['rejected','failed','existing_contact','existing_contact_candidates','preview','executed_no_effect']){
      const raw=JSON.stringify({status,record_ref:'contact:id'})
      expect(await finishDataChangeObservations(db,input('crm_contact_create','contact',{first_name:'TEST'}),raw,persist)).toBe(raw)
    }
    expect(persist).not.toHaveBeenCalled()
  })
  it('does not record mail-enrichment fields the governed source checker skipped',async()=>{
    persist.mockClear()
    await finishDataChangeObservations(db,input('crm_contact_enrich_from_mail','contact',{address:'TEST',salutation:'Sie'}),JSON.stringify({status:'formality_selection_pending',contactId:'id',filled:[{field:'address',value:'TEST normalized'}],skipped:[{field:'formality',reason:'no author proof'}]}),persist)
    expect(persist.mock.calls[0][1].fields).toEqual({address:'TEST normalized'})
  })
  it('records only the server-confirmed subset of a partial contact write and keeps the original error',async()=>{
    persist.mockClear()
    const raw=JSON.stringify({error_code:'EXECUTION_ERROR',message:'Address failed after identity commit',
      detected:{contact_ref:'contact:id',committed_fields:{gender:'male'},outcome:'contact_partially_saved_address_write_failed'}})
    const result=JSON.parse(await finishDataChangeObservations(db,input('crm_contact_update','contact',{gender:'male',postal_addresses:[{value_raw:'TEST'}]}),raw,persist))
    expect(result.error_code).toBe('EXECUTION_ERROR')
    expect(result.field_observations.partial_business_write).toBe(true)
    expect(persist.mock.calls[0][1]).toMatchObject({recordRef:'contact:id',fields:{gender:'male'},toolCallId:expect.stringMatching(/^call:partial:/)})
  })
  it('retains only confirmed custom-record commands when a later command fails',async()=>{
    persist.mockClear()
    const raw=JSON.stringify({status:'rejected',error_code:'DATA_CHANGE_ENGINE_REJECTED',message:'Later cell failed',committed_fields:{title:'TEST title'},commands:[{intent:'boards.records.update',action_log_id:'action'}]})
    const result=JSON.parse(await finishDataChangeObservations(db,input('board_create','custom_entity_record',{title:'TEST title',value:123}),raw,persist))
    expect(result.error_code).toBe('DATA_CHANGE_ENGINE_REJECTED')
    expect(persist.mock.calls[0][1].fields).toEqual({title:'TEST title'})
  })
  it('records an actual company link ID with the supplied company-record evidence',async()=>{
    persist.mockClear()
    const writeInput=input('crm_contact_update','contact',{company_record:{name:'TEST company'}})
    if(typeof writeInput.runtime!.dataChangeContract==='object') writeInput.runtime!.dataChangeContract.fieldProvenance={company_record:{source_ref:'https://example.test/employer',quote_or_reason:'TEST company'}}
    await finishDataChangeObservations(db,writeInput,JSON.stringify({status:'updated',record_ref:'contact:id',company_link:{id:'link-id',company_id:'company-id'}}),persist)
    expect(persist.mock.calls[0][1].fields).toEqual({'companies.link-id.company_id':'company-id'})
    expect(persist.mock.calls[0][1].fieldProvenance?.['companies.link-id.company_id']).toEqual({source_ref:'https://example.test/employer',quote_or_reason:'TEST company'})
  })
  it('never records a preserved owner role as a newly applied field', async () => {
    persist.mockClear()
    const writeInput = input('crm_contact_update', 'contact', {
      company_record: { name: 'TEST company' }, role_title: 'Later source role',
    })
    if (typeof writeInput.runtime!.dataChangeContract === 'object') writeInput.runtime!.dataChangeContract.fieldProvenance = {
      company_record: { source_ref: 'https://example.test/employer', quote_or_reason: 'TEST company' },
      role_title: { source_ref: 'https://example.test/employer', quote_or_reason: 'Later source role' },
    }
    const result = JSON.parse(await finishDataChangeObservations(db, writeInput, JSON.stringify({
      status: 'updated', record_ref: 'contact:id', company_link: { id: 'link-id', company_id: 'company-id' },
      skipped_fields: ['role_title'],
    }), persist))
    expect(persist.mock.calls[0][1].fields).toEqual({ 'companies.link-id.company_id': 'company-id' })
    expect(result.field_observations.fields).not.toHaveProperty('role_title')
  })
  it('records Company provenance through the same generic writer and skips deduplicated creates',async()=>{
    persist.mockClear()
    const request=input('company_create','company',{name:'TEST company'})
    const result=JSON.parse(await finishDataChangeObservations(db,request,JSON.stringify({status:'created',company_id:'new-company',record_ref:'company:new-company'}),persist))
    expect(persist.mock.calls[0][1]).toMatchObject({entity:'company',recordRef:'company:new-company',fields:{name:'TEST company'}})
    expect(result.field_observations.fields.name.source_status).toBe('no_source')
    persist.mockClear()
    const reused=JSON.stringify({status:'existing_company',outcome:'executed_no_effect',company_id:'same-company'})
    expect(await finishDataChangeObservations(db,request,reused,persist)).toBe(reused)
    expect(persist).not.toHaveBeenCalled()
  })
  it('preserves a committed effect and explicitly refuses blind replay if observations fail',async()=>{
    const failed=JSON.parse(await finishDataChangeObservations(db,input('task_update'),JSON.stringify({status:'updated',record_ref:'task:id'}),async()=>{throw new Error('DB unavailable')}))
    expect(failed.status).toBe('updated')
    expect(failed.field_observations).toMatchObject({status:'failed',business_write:'committed',automatic_retry:false})
  })
})
