import {describe,it,expect} from 'vitest'
import {resolveDataChangeHandles} from './dataChangeHandles'
import {rememberRecordChangeReferences} from '../tools/executor/recordChangeReferences'
import type {CanonicalAgentExecutorInput} from '../tools/executor/shared'
const contact='33333333-3333-4333-8333-333333333333'
const company='44444444-4444-4444-8444-444444444444'
const ctx = ():CanonicalAgentExecutorInput => ({tenantId:'tenant',userId:'owner',agentId:'agent',toolName:'workspace_read',payload:{domain:'contact'},
 runtime:{runId:'run',chatTurnId:'turn',sessionId:'session'}})
// Authored for Demo-first deployment. No writes: only broker-held state and canonical decoding.
describe('data.change handle admission',()=>{
 it('uses held read version and resolves contact/company names without model IDs',()=>{
  const input=ctx()
  rememberRecordChangeReferences(input,JSON.stringify({records:[{id:contact,first_name:'TEST',last_name:'1.78',record_version:7,company_id:company}]}))
  const out=resolveDataChangeHandles({entity:'contact',reference:'TEST 1.78',fields:{phone:'+431234'}},input)
  expect(out.change.reference).toBe(`contact:${contact}`)
  expect(out.contactVersion).toBe(7)
  // Same store can be held externally by the executor; name resolution above proves capture.
  expect(()=>resolveDataChangeHandles({entity:'contact',reference:contact,fields:{phone:'+431234'}},input)).toThrow()
  expect(()=>resolveDataChangeHandles({entity:'contact',reference:'TEST 1.78',fields:{record_version:8,phone:'+431234'}},input)).toThrow()
 })
 it('refuses stale/foreign targets and write receipts without a read version',()=>{
  const input=ctx();input.toolName='crm_contact_create'
  rememberRecordChangeReferences(input,JSON.stringify({id:contact,first_name:'TEST',last_name:'1.78',record_version:1}))
  expect(()=>resolveDataChangeHandles({entity:'contact',reference:'TEST 1.78',fields:{phone:'+431234'}},input)).toThrow()
  input.runtime!.runId='other'
  expect(()=>resolveDataChangeHandles({entity:'contact',reference:'TEST 1.78',fields:{phone:'+431234'}},input)).toThrow()
 })
 it('preserves only the trusted current employee ID for child self-assignment',()=>{
  const input=ctx();input.agentId=company
  rememberRecordChangeReferences(input,JSON.stringify({records:[{id:contact,first_name:'TEST',last_name:'7.13',record_version:1}]}))
  const out=resolveDataChangeHandles({entity:'task',fields:{title:'TEST child',contact_id:'TEST 7.13',assigned_agent_id:company}},input)
  expect(out.change.fields).toEqual({title:'TEST child',contact_id:contact,assigned_agent_id:company})
  expect(()=>resolveDataChangeHandles({entity:'task',fields:{title:'TEST child',assigned_agent_id:contact}},input))
   .toThrow('task_delegate_employee')
  expect(()=>resolveDataChangeHandles({entity:'task',fields:{title:'TEST child',contact_id:contact,assigned_agent_id:company}},input)).toThrow()
 })
 it('keeps literal prose and rejects foreign-key UUIDs',()=>{
  const input=ctx()
  const out=resolveDataChangeHandles({entity:'note',fields:{title:'TEST',initial_markdown:'Owner literal text with contact:33333333-3333-4333-8333-333333333333 inside.'}},input)
  expect(out.change.fields.initial_markdown).toContain('contact:33333333')
  expect(()=>resolveDataChangeHandles({entity:'company',fields:{name:'TEST',contact_id:contact}},input)).toThrow()
 })
})
