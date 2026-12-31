import {beforeEach,describe,expect,it,onTestFinished,vi} from 'vitest'
const mocks=vi.hoisted(()=>({mail:vi.fn(),thread:vi.fn(),document:vi.fn(),gatewayDb:vi.fn(),tenant:vi.fn()}))
vi.mock('../../../db/connection',()=>({resolveTenantConnection:mocks.tenant}))
vi.mock('../../retrieval/EmailRetrievalGatewayService',()=>({EmailRetrievalGatewayService:class{constructor(db:unknown){mocks.gatewayDb(db)};messageDetail=mocks.mail;threadConversation=mocks.thread}}))
vi.mock('../../read-adapters/WorkspaceDocumentReadGateway',()=>({WorkspaceDocumentReadGateway:class{detail=mocks.document}}))
import {readMemoryPassExternalSource} from './ChatMemoryPassExternalSource'
import {requireAtomicLabelDefinition} from '../../atomic-units/AtomicLabelRegistry'
import { createRecordingKysely } from '../../../tests/recording-kysely'
const source={tenantId:'11111111-1111-4111-8111-111111111111',requestedByUserId:'22222222-2222-4222-8222-222222222222',
  turnId:'33333333-3333-4333-8333-333333333333',threadId:'44444444-4444-4444-8444-444444444444',sessionId:'55555555-5555-4555-8555-555555555555',
  sourceRunId:'66666666-6666-4666-8666-666666666666',userMessageId:'77777777-7777-4777-8777-777777777777',replyMessageId:'88888888-8888-4888-8888-888888888888'}
const id='99999999-9999-4999-8999-999999999999'
beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset()
})
// Outside a transaction agentSessionScope uses the tenant resolver, including
// the second query for the broker receipts. Keep the actual repository SQL.
function bindTenant(db: ReturnType<typeof createRecordingKysely>['db']) {
  mocks.tenant.mockImplementation((tenantId: string) => {
    expect(tenantId).toBe(source.tenantId)
    return db
  })
}
function database(refs:string[]) {
  const created_at = new Date('2026-11-01')
  const { db } = createRecordingKysely(index => [
    [{created_at}], [{id, created_at}], [{id, created_at, result_json:{result:{provenance:{source_refs:refs}}}}],
  ][index % 3]!)
  bindTenant(db)
  onTestFinished(() => db.destroy())
  return db
}
const mail={ref:'e1',type:'email_message' as const,role:'mail' as const,id,text:'TEST mail'}
describe('memory pass fresh native source boundary',()=>{
 it('never opens an ID absent from the server receipt of this conversation',async()=>{
  expect(await readMemoryPassExternalSource(database([]),source,mail,'TEST')).toBeNull()
  expect(mocks.mail).not.toHaveBeenCalled()
 })
 it('retains the whole-object preview without offering it as evidence for a source fact',async()=>{
  mocks.mail.mockResolvedValueOnce({message:{subject:'TEST',body_preview:'first page'},continuation_token:'next'})
  const result=await readMemoryPassExternalSource(database([`email_message:${id}`]),source,mail)
  expect(result).toMatchObject({source:'mail',objectId:id,text:'TEST\nfirst page',locator:{type:'whole_object'}})
  expect(requireAtomicLabelDefinition('chat.source_fact',3).evidence_policy.allowed_locator_types).not.toContain(result!.locator.type)
  expect(mocks.mail).toHaveBeenCalledOnce()
 })
 it('reopens mail as the current actor and follows pages until the exact quote is reached',async()=>{
  mocks.mail.mockResolvedValueOnce({message:{subject:'TEST',body_preview:'first page',effective_at:'2026-11-01'},continuation_token:'next'})
    .mockResolvedValueOnce({message:{subject:'TEST',body_preview:'second TEST quote',effective_at:'2026-11-01'},continuation_token:null})
  const result=await readMemoryPassExternalSource(database([`email_message:${id}`]),source,mail,'second TEST quote')
  expect(result).toMatchObject({source:'mail',objectId:id,text:'first pagesecond TEST quote',locator:{
    type:'text_span',segment_ref:{tenant_id:source.tenantId,object_type:'email_message',object_id:id},
    start_offset:'first page'.length,end_offset:'first pagesecond TEST quote'.length}})
  expect(requireAtomicLabelDefinition('chat.source_fact',3).evidence_policy.allowed_locator_types).toContain(result!.locator.type)
  expect(mocks.mail).toHaveBeenNthCalledWith(1,{tenantId:source.tenantId,userId:source.requestedByUserId,messageRef:`email_message:${id}`,continuationToken:undefined})
  expect(mocks.mail).toHaveBeenNthCalledWith(2,expect.objectContaining({continuationToken:'next'}))
 })
 it('locates an exact quote across body pages without inserting the subject or a newline',async()=>{
  const prefix='📫 ', quote='TEST message'
  mocks.mail.mockResolvedValueOnce({message:{subject:'Repeated header',body_preview:prefix+'TEST ',body_truncated:true},continuation_token:'next'})
    .mockResolvedValueOnce({message:{subject:'Repeated header',body_preview:'message ends here',body_truncated:false}})
  const result=await readMemoryPassExternalSource(database([`email_message:${id}`]),source,mail,quote)
  expect(result).toMatchObject({text:prefix+quote+' ends here',locator:{type:'text_span',
    start_offset:prefix.length,end_offset:prefix.length+quote.length}})
 })
 it('keeps subject coordinates separate and rejects synthetic subject/body joins and blank quotes',async()=>{
  const db=database([`email_message:${id}`])
  const page={message:{subject:'Re: TEST',body_preview:'body text'}}
  mocks.mail.mockResolvedValueOnce(page).mockResolvedValueOnce(page)
  expect(await readMemoryPassExternalSource(db,source,mail,'TEST')).toMatchObject({
    text:'Re: TEST',locator:{type:'text_span',start_offset:4,end_offset:8}})
  expect(await readMemoryPassExternalSource(db,source,mail,'TEST\nbody')).toBeNull()
  expect(await readMemoryPassExternalSource(db,source,mail,'')).toBeNull()
  expect(await readMemoryPassExternalSource(db,source,mail,'  ')).toBeNull()
  expect(mocks.mail).toHaveBeenCalledTimes(2)
 })
 it('turns current permission loss into an unreadable source and propagates infrastructure failures',async()=>{
  mocks.mail.mockRejectedValueOnce(Object.assign(new Error('permission revoked'),{statusCode:403}))
  expect(await readMemoryPassExternalSource(database([`email_message:${id}`]),source,mail,'TEST')).toBeNull()
  mocks.mail.mockRejectedValueOnce(new Error('database unavailable'))
  await expect(readMemoryPassExternalSource(database([`email_message:${id}`]),source,mail,'TEST')).rejects.toThrow('database unavailable')
 })
 it('reopens documents with the current actor and follows the native continuation',async()=>{
  const document={...mail,ref:'d1',type:'document' as const,role:'document' as const}
  mocks.document.mockResolvedValueOnce({records:[{text:'first page'}],continuation:{token:'next'}})
    .mockResolvedValueOnce({records:[{text:'second TEST quote'}],continuation:{token:null}})
  expect(await readMemoryPassExternalSource(database([`asset:${id}`]),source,document,'second TEST quote'))
    .toMatchObject({source:'document',objectType:'asset',objectId:id,locator:{type:'text_span',
      segment_ref:{tenant_id:source.tenantId,object_type:'asset',object_id:id},
      start_offset:'first page'.length,end_offset:'first pagesecond TEST quote'.length}})
  expect(mocks.document).toHaveBeenNthCalledWith(1,expect.objectContaining({tenantId:source.tenantId,userId:source.requestedByUserId,recordRef:`asset:${id}`,cursor:undefined}))
  expect(mocks.document).toHaveBeenNthCalledWith(2,expect.objectContaining({cursor:'next'}))
 })
 it('binds only the requested document text stream across pages, never metadata or mixed fields',async()=>{
  const document={...mail,ref:'d1',type:'document' as const,role:'document' as const}
  const db=database([`asset:${id}`])
  const page={records:[{ref:`asset:${id}`,title:'Title only',extracted_text:'📄 pre',content:'other'}],continuation:{token:null}}
  mocks.document.mockResolvedValueOnce({...page,continuation:{token:'more'}})
    .mockResolvedValueOnce({records:[{ref:`asset:${id}`,extracted_text:'fix rest'}],continuation:{token:null}})
    .mockResolvedValueOnce(page).mockResolvedValueOnce(page)
    .mockResolvedValueOnce({records:[{ref:`asset:${source.threadId}`,extracted_text:'prefix'}],continuation:{token:null}})
  expect(await readMemoryPassExternalSource(db,source,document,'prefix')).toMatchObject({
    text:'📄 prefix rest',locator:{type:'text_span',start_offset:3,end_offset:9}})
  expect(await readMemoryPassExternalSource(db,source,document,'Title only')).toBeNull()
  expect(await readMemoryPassExternalSource(db,source,document,'pre\nother')).toBeNull()
  expect(await readMemoryPassExternalSource(db,source,document,'prefix')).toBeNull()
 })
 it('rejects an unavailable document and fails a repeated continuation instead of claiming completeness',async()=>{
  const document={...mail,ref:'d1',type:'document' as const,role:'document' as const}
  mocks.document.mockRejectedValueOnce(Object.assign(new Error('no longer readable'),{statusCode:403}))
  expect(await readMemoryPassExternalSource(database([`asset:${id}`]),source,document,'TEST')).toBeNull()
  mocks.document.mockResolvedValue({records:[{text:'page without the quote'}],continuation:{token:'repeat'}})
  await expect(readMemoryPassExternalSource(database([`asset:${id}`]),source,document,'missing TEST'))
    .rejects.toThrow('MEMORY_PASS_SOURCE_CONTINUATION_INVALID')
 })
})

import { authorizeHistoricalToolArtifact } from './ChatMemoryPassExternalSource'

describe('historical tool native authorization without a fabricated memory-pass reply', () => {
  const before = new Date('2026-11-04T09:00:00Z')
  const input = { tenantId: source.tenantId, requestedByUserId: source.requestedByUserId,
    sourceRunId: source.sourceRunId, before, toolKey: 'workspace_read', args: { domain: 'email' },
    text: JSON.stringify({ result: { provenance: { source_refs: [`email_message:${id}`] } } }), quote: 'TEST historical quote' }
  const refs = [`email_message:${id}`, `asset:${source.threadId}`]
  function twoSources(quote: string) {
    const result = { provenance: { source_refs: refs } }
    const { db } = createRecordingKysely(() => [{ result_json: result }])
    onTestFinished(() => db.destroy())
    return authorizeHistoricalToolArtifact(db, { ...input, quote, text: JSON.stringify({ result }) })
  }
  it.each(['Subject\nBody', 'Metadata only'])('rejects a synthetic or metadata quote %j across two native sources', async quote => {
    mocks.mail.mockResolvedValueOnce({ message: { ref: refs[0], subject: 'Subject', body_preview: 'Body' } })
    mocks.document.mockResolvedValueOnce({ records: [{ ref: refs[1], title: 'Metadata only', extracted_text: 'Original' }],
      continuation: { token: null } })
    expect(await twoSources(quote)).toBe(false)
    expect(mocks.mail).toHaveBeenCalledOnce()
    expect(mocks.document).toHaveBeenCalledOnce()
  })
  it('accepts a quote in the second source without re-opening the first source or the first page', async () => {
    mocks.mail.mockResolvedValueOnce({ message: { ref: refs[0], subject: 'Subject', body_preview: 'Body' } })
    mocks.document.mockResolvedValueOnce({ records: [{ ref: refs[1], extracted_text: 'First ' }], continuation: { token: 'next' } })
      .mockResolvedValueOnce({ records: [{ ref: refs[1], extracted_text: 'page continued' }], continuation: { token: null } })
    expect(await twoSources('First page')).toBe(true)
    expect(mocks.mail).toHaveBeenCalledOnce()
    expect(mocks.document.mock.calls.map(([request]) => request.cursor)).toEqual([undefined, 'next'])
  })
  it('still requires current permission for the second source after an exact match in the first', async () => {
    mocks.mail.mockResolvedValueOnce({ message: { ref: refs[0], subject: 'Subject', body_preview: 'Body' } })
    mocks.document.mockRejectedValueOnce(Object.assign(new Error('revoked'), { status: 403 }))
    expect(await twoSources('Body')).toBe(false)
    expect(mocks.mail).toHaveBeenCalledOnce()
    expect(mocks.document).toHaveBeenCalledOnce()
  })
  it('does not combine a thread subject and body into a quote', async () => {
    const ref = `email_thread:${id}`
    const result = { provenance: { source_refs: [ref] } }
    const { db } = createRecordingKysely(() => [{ result_json: result }])
    onTestFinished(() => db.destroy())
    mocks.thread.mockResolvedValue({ readable: true, selected_thread_ref: ref,
      records: [{ thread_context: { subjects: ['Subject'] }, body_text: 'Body' }] })
    const thread = { ...input, text: JSON.stringify({ result }) }
    expect(await authorizeHistoricalToolArtifact(db, { ...thread, quote: 'Subject\nBody' })).toBe(false)
    expect(await authorizeHistoricalToolArtifact(db, { ...thread, quote: 'Subject' })).toBe(true)
    expect(await authorizeHistoricalToolArtifact(db, { ...thread, quote: 'Body' })).toBe(true)
  })
  it('requires the original run owner receipt before reopening a current private source', async () => {
    const denied = createRecordingKysely(() => [])
    expect(await authorizeHistoricalToolArtifact(denied.db, input)).toBe(false)
    expect(mocks.mail).not.toHaveBeenCalled()
    const query = denied.queries[0]!
    expect(query.sql).toContain('"broker"."agent_session_run_id" =')
    expect(query.sql).toContain('"broker"."requested_by" =')
    expect(query.sql).toContain('"broker"."tenant_id" =')
    expect(query.sql).toContain('"broker"."created_at" <=')
    expect(query.parameters).toEqual(expect.arrayContaining([source.tenantId, source.requestedByUserId, source.sourceRunId, before]))
    await denied.db.destroy()
  })
  it('uses one native quote search, retains the current actor and rejects permission loss', async () => {
    const admitted = createRecordingKysely(() => [{ result_json: { provenance: { source_refs: [`email_message:${id}`] } } }])
    mocks.mail.mockResolvedValueOnce({ message: { subject: 'TEST', body_preview: 'TEST historical quote', effective_at: '2026-11-01' }, continuation_token: null })
    expect(await authorizeHistoricalToolArtifact(admitted.db, input)).toBe(true)
    expect(mocks.mail).toHaveBeenCalledOnce()
    expect(mocks.mail).toHaveBeenCalledWith(expect.objectContaining({ tenantId: source.tenantId, userId: source.requestedByUserId, messageRef: `email_message:${id}` }))
    mocks.mail.mockRejectedValueOnce(Object.assign(new Error('revoked'), { status: 403 }))
    expect(await authorizeHistoricalToolArtifact(admitted.db, input)).toBe(false)
    await admitted.db.destroy()
  })
})

it('admits web_browse through the shared candidate/evidence allowlist and retains tenant/session/cutoff fences',async()=>{
  const before=new Date('2026-11-05T07:20:00Z')
  const recording=createRecordingKysely(i=>i===0?[{created_at:before}]:[{
   result_json:{tool_result:{text:'Testfirma R24B0712-3 wurde 2019 gegründet.'}},run_id:source.sourceRunId,
   created_at:before,tool_key:'web_browse',input_json:{url:'https://httpbingo.org/base64/TEST'},
  }])
  bindTenant(recording.db)
  try {
   const r=await readMemoryPassExternalSource(recording.db,source,{ref:'t1',id,type:'agent_session_step',role:'tool',text:'web_browse'},'Testfirma R24B0712-3 wurde 2019 gegründet.')
   expect(r).toMatchObject({source:'web',objectId:source.sourceRunId,locator:{type:'tool_artifact'}})
   expect(recording.queries[1]!.parameters).toEqual(expect.arrayContaining([source.tenantId,source.sessionId,id,'success',before,'web_browse']))
   expect(recording.queries[1]!.sql).toContain('chat_memory_pass')
  } finally {await recording.db.destroy()}
})

  it('reauthorizes an original email-thread receipt through the current thread gateway', async () => {
    const db = createRecordingKysely(() => [{ result_json: { provenance: { source_refs: [`email_thread:${id}`] } } }])
    const text = JSON.stringify({ result: { provenance: { source_refs: [`email_thread:${id}`] } } })
    const sourceReadDb = { transaction: () => { throw new Error('gateway mock must not start transaction') } } as never
    mocks.thread.mockResolvedValueOnce({ readable: true, selected_thread_ref: `email_thread:${id}`, records: [{ text: 'TEST thread quote' }] })
    expect(await authorizeHistoricalToolArtifact(db.db, { tenantId: source.tenantId, requestedByUserId: source.requestedByUserId,
      sourceRunId: source.sourceRunId, before: new Date(), toolKey: 'connected_system_read', args: { domain: 'email' }, text, quote: 'TEST thread quote' }, sourceReadDb)).toBe(true)
    expect(mocks.gatewayDb).toHaveBeenCalledWith(sourceReadDb)
    expect(mocks.thread).toHaveBeenCalledWith(expect.objectContaining({ tenantId: source.tenantId, userId: source.requestedByUserId }))
    await db.db.destroy()
  })
