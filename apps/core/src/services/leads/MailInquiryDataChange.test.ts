import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../../config/database'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'

const state = vi.hoisted(() => ({ source: vi.fn(), access: vi.fn(), team: vi.fn(), policy: vi.fn(), setting: vi.fn(), execute: vi.fn() }))
vi.mock('./MailInquiryCandidates', () => ({ readMailInquiryCandidate: state.source }))
vi.mock('../TenantAccessService', () => ({ tenantAccessService: { resolveTenantContext: state.access } }))
vi.mock('../../coreengine/registry/teamRegistry', () => ({ resolveTeamAgentPrincipal: state.team, getEffectivePolicyForPrincipal: state.policy }))
vi.mock('./MailInquiryLeadSetting', () => ({ readMailInquiryLeadSetting: state.setting }))
vi.mock('../hat-context', () => ({ readUnassignedHatId: async()=>null }))
vi.mock('../../ai-employees/canonical/runtime/customRecordChange', () => ({ executeCustomRecordChange: state.execute }))
import { executeMailInquiryDataChange, mailInquiryClassificationHash, mailInquiryRecordChangeContext,
  type MailInquiryDataChangeInput } from './MailInquiryDataChange'
import type { MailInquiryCandidate } from './MailInquiryCandidates'
import type { CanonicalAgentExecutorInput } from '../../ai-employees/canonical/tools/executor/shared'

const tenant='11111111-1111-4111-8111-111111111111', user='22222222-2222-4222-8222-222222222222'
const mailId='33333333-3333-4333-8333-333333333333', thread='44444444-4444-4444-8444-444444444444'
const pipeline='55555555-5555-4555-8555-555555555555', agent='66666666-6666-4666-8666-666666666666'
const typeId='77777777-7777-4777-8777-777777777777', board='88888888-8888-4888-8888-888888888888'
const session='99999999-9999-4999-8999-999999999999'
const mail:MailInquiryCandidate={emailMessageId:mailId,sourceRef:`email_message:${mailId}`,sourceHash:'current-source',
  sourceAccountId:agent,threadId:thread,receivedAt:'2026-11-10T13:00:00.000Z',sender:'test@example.test',
  senderName:'TEST',subject:'TEST inquiry',inquiryConfidence:0.9,classificationReason:'Explicit request.',
  classificationUpdatedAt:'2026-11-10T13:01:00.000Z',classificationModel:'existing-classifier'}
function request():MailInquiryDataChangeInput{return {scope:{tenantId:tenant,userId:user},mail,pipelineRunId:pipeline,
  workerId:'worker-test',attempt:1,agentId:agent,canonicalKey:`mail-thread:${thread}`,boardId:board,leadEntityTypeId:typeId,
  payload:{operation:'data.change',arguments:{entity:'custom_entity_record',fields:{entity_type_id:typeId,title:'TEST inquiry'}}}}}
function fakeDb() {
  const queries:CompiledQuery[]=[]
  let claim=true
  const driver=new DummyDriver()
  const acquire=driver.acquireConnection.bind(driver)
  driver.acquireConnection=async()=>{
    const connection=await acquire()
    connection.executeQuery=async <Row>(query:CompiledQuery)=>{
      queries.push(query)
      let rows:unknown[]=[]
      if(query.sql.includes('from "pipeline_run"'))rows=claim?[{metadata:{purpose:'leads.from_mail_inquiries',user_id:user,source_hash:mail.sourceHash,thread_id:thread}}]:[]
      else if(query.sql.includes('from "agent"'))rows=[{id:agent}]
      else if(query.sql.includes('INSERT INTO public.agent_session\n'))rows=[{id:session}]
      else if(query.sql.includes('SELECT message.id FROM public.email_message'))rows=[{id:mailId}]
      return {rows:rows as Row[],numAffectedRows:1n}
    }
    return connection
  }
  return {queries,revoke:()=>{claim=false},db:new Kysely<Database>({dialect:{createDriver:()=>driver,
    createAdapter:()=>new PostgresAdapter(),createIntrospector:db=>new PostgresIntrospector(db),
    createQueryCompiler:()=>new PostgresQueryCompiler()}})}
}
const owner=<T>(fn:()=>T)=>runWithDatabaseTenantContext({tenantId:tenant,tenantRole:'worker',userId:null,isPlatformAdmin:false},fn)

// Authored only; no suites or database probes run before Demo.
describe('claimed mail inquiry data.change capability',()=>{
  beforeEach(()=>{
    state.setting.mockReset().mockResolvedValue(true)
    state.policy.mockReset().mockResolvedValue({id:agent,source:'default'})
    state.source.mockReset().mockResolvedValue(mail)
    state.access.mockReset().mockResolvedValue({tenantId:tenant,tenantRole:'user'})
    state.team.mockReset().mockResolvedValue({id:agent,is_enabled:true,status:'active'})
    state.execute.mockReset().mockImplementation(async(_db,input:CanonicalAgentExecutorInput)=>{
      const context=mailInquiryRecordChangeContext(input)!
      expect(context).not.toBeNull()
      expect(input.runtime?.chatThreadId).toBeUndefined()
      expect(input.runtime?.chatTurnId).toBeUndefined()
      expect(input.runtime?.runId).toMatch(/^[0-9a-f-]{36}$/)
      expect(context.boardId).toBe(board)
      expect(context.canonicalKey).toBe(`mail-thread:${thread}`)
      await context.runEffect(async()=>undefined)
      return JSON.stringify({status:'created',outcome:'executed',id:typeId,commands:[{intent:'boards.records.create'}],
        field_observations:{status:'committed'}})
    })
  })
  it('does not mint background authority from runtime/model flags',()=>{
    expect(mailInquiryRecordChangeContext({runtime:{dataChangeContract:true}} as CanonicalAgentExecutorInput)).toBeNull()
  })
  it('requires an actual worker/owner execution context before reading or writing',async()=>{
    const fake=fakeDb()
    const result=JSON.parse(await executeMailInquiryDataChange(fake.db,request()))
    expect(result.code).toBe('MAIL_INQUIRY_OWNER_CONTEXT_REQUIRED')
    expect(fake.queries).toHaveLength(0)
  })
  it('does not create a journal or any record while the setting is OFF',async()=>{
    const fake=fakeDb();state.setting.mockResolvedValue(false)
    const result=JSON.parse(await owner(()=>executeMailInquiryDataChange(fake.db,request())))
    expect(result.code).toBe('MAIL_INQUIRY_LEADS_DISABLED')
    expect(fake.queries.some(query=>query.sql.includes('INSERT'))).toBe(false)
    expect(state.execute).not.toHaveBeenCalled()
  })
  it('rechecks OFF immediately before an effect without acquiring another setting lock',async()=>{
    const fake=fakeDb();let effects=0
    state.execute.mockImplementation(async(_db,input)=>{
      state.setting.mockResolvedValue(false)
      await mailInquiryRecordChangeContext(input)!.runEffect(async()=>{effects++})
      return '{}'
    })
    const result=JSON.parse(await owner(()=>executeMailInquiryDataChange(fake.db,request())))
    expect(result.code).toBe('MAIL_INQUIRY_LEADS_DISABLED')
    expect(effects).toBe(0)
    expect(fake.queries.some(query=>query.sql.includes('pg_advisory'))).toBe(false)
  })
  it('refuses missing effective policy before creating identity or journal state',async()=>{
    const fake=fakeDb();state.policy.mockResolvedValue(null)
    const result=JSON.parse(await owner(()=>executeMailInquiryDataChange(fake.db,request())))
    expect(result.code).toBe('MAIL_INQUIRY_AGENT_POLICY_REQUIRED')
    expect(fake.queries.some(query=>query.sql.includes('INSERT'))).toBe(false)
    expect(state.execute).not.toHaveBeenCalled()
  })
  it('rejects missing/currently ineligible source before creating journal rows',async()=>{
    const fake=fakeDb();state.source.mockResolvedValue(null)
    const result=JSON.parse(await owner(()=>executeMailInquiryDataChange(fake.db,request())))
    expect(result.code).toBe('MAIL_INQUIRY_SOURCE_CHANGED_OR_INELIGIBLE')
    expect(fake.queries.some(query=>query.sql.includes('INSERT'))).toBe(false)
    expect(state.execute).not.toHaveBeenCalled()
  })
  it('does not borrow private Chat permission for an agent outside the active team',async()=>{
    const fake=fakeDb();state.team.mockRejectedValue(new Error('Agent is not part of the active team config'))
    const result=JSON.parse(await owner(()=>executeMailInquiryDataChange(fake.db,request())))
    expect(result.code).toContain('active team config')
    expect(fake.queries.some(query=>query.sql.includes('INSERT'))).toBe(false)
  })
  it('creates actual non-Chat journal rows and rechecks current claim/source around the governed effect',async()=>{
    const fake=fakeDb()
    const result=JSON.parse(await owner(()=>executeMailInquiryDataChange(fake.db,request())))
    expect(result.status).toBe('created')
    expect(result.journal).toMatchObject({session_id:session,pipeline_run_id:pipeline})
    const sessionWrite=fake.queries.find(query=>query.sql.includes('INSERT INTO public.agent_session\n'))!
    expect(sessionWrite.sql).toContain("'mail_pipeline','email_message'")
    expect(sessionWrite.sql).toContain("NULL,'idle'")
    expect(sessionWrite.parameters).toContain(mailId)
    const runWrite=fake.queries.find(query=>query.sql.includes('INSERT INTO public.agent_session_run'))!
    expect(runWrite.sql).toContain('chat_turn_id')
    expect(runWrite.sql).toContain('::jsonb,NULL')
    expect(runWrite.parameters).toContain(result.journal.run_id)
    const stepWrite=fake.queries.find(query=>query.sql.includes('INSERT INTO public.agent_session_step'))!
    expect(stepWrite.parameters).toContain(result.journal.step_id)
    expect(state.source.mock.calls.every(([,scope])=>scope.emailMessageId===mailId)).toBe(true)
    expect(fake.queries.some(query=>query.sql.includes('FOR SHARE OF message,classification'))).toBe(true)
    expect(fake.queries.some(query=>query.sql.includes('update "agent_session_step"'))).toBe(true)
  })
  it('stops a reclaimed pipeline before executing its business effect',async()=>{
    const fake=fakeDb();let effects=0
    state.execute.mockImplementation(async(_db,input)=>{
      fake.revoke()
      await mailInquiryRecordChangeContext(input)!.runEffect(async()=>{effects++})
      return '{}'
    })
    const result=JSON.parse(await owner(()=>executeMailInquiryDataChange(fake.db,request())))
    expect(result.code).toBe('MAIL_INQUIRY_PIPELINE_CLAIM_INVALID')
    expect(result.reconcile_required).toBe(true)
    expect(effects).toBe(0)
  })
  it('pins classification identity independently of the unchanged message content',()=>{
    expect(mailInquiryClassificationHash(mail)).not.toBe(mailInquiryClassificationHash({...mail,
      classificationUpdatedAt:'2026-11-10T13:02:00.000Z'}))
    expect(mailInquiryClassificationHash(mail)).toBe(mailInquiryClassificationHash({...mail}))
  })
})
