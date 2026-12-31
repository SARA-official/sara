import { beforeEach, describe, expect, it, vi } from 'vitest'
const fake=vi.hoisted(()=>({setting:vi.fn(),candidates:vi.fn(),board:vi.fn(),duplicate:vi.fn(),identity:vi.fn(),agent:vi.fn(),team:vi.fn(),policy:vi.fn()}))
vi.mock('./MailInquiryLeadSetting',()=>({readMailInquiryLeadSetting:fake.setting,admitMailInquiryLeadCreation:fake.setting}))
vi.mock('./MailInquiryCandidates',()=>({listMailInquiryCandidates:fake.candidates,readMailInquiryCandidate:vi.fn()}))
vi.mock('./LeadBoard',()=>({resolveLeadBoard:fake.board,findExistingInquiryLead:fake.duplicate,leadInquiryCanonicalKey:vi.fn()}))
vi.mock('./MailInquiryIdentity',()=>({resolveMailInquiryIdentity:fake.identity}))
vi.mock('../../coreengine/registry/teamRegistry',()=>({selectAgentForRoute:fake.agent}))
vi.mock('./MailInquiryDataChange',()=>({preflightMailInquiryActor:fake.team,executeMailInquiryDataChange:vi.fn(),mailInquiryClassificationHash:vi.fn()}))
import {dryRunMailInquiryLeads,intakeMailInquiries,mailInquiryLeadPayload} from '../LeadIntakeService'
import {runWithDatabaseTenantContext} from '../DatabaseTenantContext'
const scope={tenantId:'tenant',userId:'owner'}
const mail={emailMessageId:'mail',threadId:'thread',sourceRef:'email_message:mail',sourceHash:'hash',receivedAt:'2026-11-10T13:00:00Z',sender:'test@example.test',subject:'TEST',inquiryConfidence:0.8}
const plan={boardId:'board',entityTypeId:'type',fields:{status:{key:'status'},origin:{key:'origin'},source:{key:'source'},contact:{key:'contact'},company:{key:'company',field_type:'text'}},statusValue:'Neu',sourceValue:'Mail',originValue:'SARA aus Mail'}
beforeEach(()=>{vi.clearAllMocks();fake.setting.mockResolvedValue(false);fake.candidates.mockResolvedValue({asOf:'now',windowStartedAt:'start',examined:1,candidates:[mail],excluded:[]});fake.board.mockResolvedValue(plan);fake.duplicate.mockResolvedValue(null);fake.identity.mockResolvedValue({contactId:'contact',displayName:'TEST'});fake.agent.mockResolvedValue('agent');fake.team.mockResolvedValue({});fake.policy.mockResolvedValue({id:'policy'})})
describe('mail inquiry lead admission',()=>{
 it('missing/OFF setting avoids scans and every creation effect',async()=>{
  const result=await runWithDatabaseTenantContext({...scope,tenantRole:'worker',isPlatformAdmin:false},()=>intakeMailInquiries({} as never,scope,{workerId:'worker'}))
  expect(result).toMatchObject({enabled:false,created:0})
  expect(fake.candidates).not.toHaveBeenCalled();expect(fake.identity).not.toHaveBeenCalled()
 })
 it('does not hide a company/policy denial behind an already resolved person',async()=>{
  fake.identity.mockResolvedValue({contactId:'contact',displayName:'TEST',reason:'company_identity_policy_withheld'})
  const result=await dryRunMailInquiryLeads({} as never,scope)
  expect(result.decisions).toMatchObject([{decision:'deferred',reason:'company_identity_policy_withheld'}])
  expect(fake.identity).toHaveBeenCalledWith(expect.anything(),scope,mail,{create:false,agentId:null})
 })
 it('checks exact duplicates before identity work and never writes in a dry-run',async()=>{
  fake.duplicate.mockResolvedValue({reason:'same_thread',recordId:'existing'})
  expect((await dryRunMailInquiryLeads({} as never,scope)).decisions).toMatchObject([{decision:'duplicate',recordId:'existing'}])
  expect(fake.identity).not.toHaveBeenCalled()
 })
 it('uses the existing data.change carrier for every field and leaves notes empty',()=>{
  const payload=mailInquiryLeadPayload(plan as never,mail as never,{contactId:'contact',displayName:'TEST',companyName:'Recorded company'})
  expect(payload.arguments.entity).toBe('custom_entity_record')
  expect(payload.arguments.fields).toMatchObject({status:'Neu',source:'Mail',contact:'contact:contact',company:'Recorded company'})
  expect(payload.arguments.fields).not.toHaveProperty('notes')
  expect(Object.values(payload.arguments.field_provenance).every(value=>value.source_ref==='email_message:mail'&&value.quote_or_reason==='aus Mail erkannt')).toBe(true)
 })
})
