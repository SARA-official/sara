import { beforeEach, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../tests/recording-kysely'
const ports = vi.hoisted(() => ({ labels: vi.fn(), read: vi.fn(), register: vi.fn(), lockMail: vi.fn(), writer: vi.fn(), validate: vi.fn(), authority: vi.fn(), mail: vi.fn(), passMail: vi.fn(), preparedMail: vi.fn(), revalidateMail: vi.fn(), noteRegister: vi.fn(), terminal: vi.fn(), mailRejected: vi.fn(), record: vi.fn() }))
vi.mock('../chat/ChatAtomicUnitSourceRegistrationService', () => ({ readRunningToolArtifact: ports.read, registerRunningToolArtifact: ports.register, registerRunningRunSource: ports.writer,
  createChatAtomicUnitSourceRegistrationService: () => ({ registerMemoryPassChatNote: ports.noteRegister }) }))
vi.mock('../chat/memory-pass/ChatMemoryPassAuthority', () => ({ requireChatMemoryPassAuthority: ports.terminal }))
vi.mock('../atomic-units/EmailInboundGateVerdictReader', () => ({
  KyselyEmailInboundGateVerdictReader: class { readMailLabels = ports.labels },
}))
vi.mock('../atomic-units/KnowledgeRunAuthority', () => ({ requireKnowledgeRunAuthority: ports.authority }))
vi.mock('../chat/ProactiveMailEvidence', async original => ({ ...await original<any>(), readProactiveMailEvidence: ports.mail, revalidateProactiveMailSource: ports.lockMail, readMemoryPassMailEvidence: ports.passMail, prepareMemoryPassMailEvidence: ports.preparedMail, revalidatePreparedMemoryPassMailEvidence: ports.revalidateMail, readProactiveMailWriteRejection: ports.mailRejected }))
vi.mock('../atomic-units/AtomicUnitCandidateRecordFactory', async original => ({ ...await original<any>(),
  AtomicUnitCandidateRecordFactory: class { create = ports.record } }))
vi.mock('../atomic-units/AtomicUnitStore', async original => ({ ...await original<any>(), AtomicUnitStore: class {
  transaction = async (fn: any) => fn({ findEligibleUnitByFingerprint: async () => undefined })
} }))
vi.mock('../../settings/semantic-memory/SemanticMemoryLearningPolicy', () => ({ semanticMemoryLearningAllowed: vi.fn(async () => true) }))
vi.mock('../atomic-units/AtomicUnitRuntimeFactory', () => ({ createAtomicUnitFingerprintRuntime: () => ({ ensureTenantKey: async () => {}, fingerprints: { semanticFingerprint: async () => ({ value: 'a'.repeat(64) }) } }) }))
vi.mock('../atomic-units/AtomicUnitCandidateValidator', async original => ({ ...await original<any>(), validateAtomicUnitCandidate: ports.validate }))
vi.mock('../prepared-metadata/PreparedObjectMetadataService', () => ({ PreparedObjectMetadataService: class { createObjectRefIfMissing = async () => {} } }))
import { GovernedChatAtomicUnitMaterializer } from './PreparedAtomicUnitChatMaterializationPipelineService'
beforeEach(() => {
  vi.clearAllMocks()
  ports.read.mockReset()
  ports.authority.mockResolvedValue({ origin: 'chat', agentId: 'test-agent' })
  ports.lockMail.mockResolvedValue(undefined)
  ports.mailRejected.mockResolvedValue(undefined)
  ports.labels.mockImplementation(async ({ authorizedMessageIds }: { authorizedMessageIds: string[] }) =>
    new Map(authorizedMessageIds.map(id => [id, []])))
})
it.each(['plain', 'JSON-encoded', 'changed pinned receipt'])('handles %s web evidence from the original run and step', async encoding => {
  const tenantId = '11111111-1111-4111-8111-111111111111', userId = '22222222-2222-4222-8222-222222222222'
  const runId = '33333333-3333-4333-8333-333333333333', turnId = '44444444-4444-4444-8444-444444444444'
  const originalRun = '55555555-5555-4555-8555-555555555555', originalStep = '66666666-6666-4666-8666-666666666666'
  const quote = encoding === 'plain' ? 'TEST fictional business founded in 2019.' : 'RFC TEST "test."\nSpecial domain'
  const sourceText = `Before\n${quote}\nafter`
  const text = encoding === 'plain' ? sourceText : JSON.stringify({ text: sourceText })
  const { db } = createRecordingKysely(() => [{ id: originalRun, source_version: 9, source_hash: 'a'.repeat(64), updated_at: new Date(), deleted_at: null, no_ai_usage: false, privacy_flags: {}, visibility_scope: 'scope', source_kind: 'system_created' }])
  const artifact = { sourceRunId: originalRun, sourceScope: { tenantId, userId, runId: originalRun, turnId: originalRun, origin: 'chat' },
    stepId: originalStep, source: 'web', text, sourceText, createdAt: new Date(), sourceHash: 'a'.repeat(64), sourceVersion: '9' }
  const changed = encoding === 'changed pinned receipt'
  ports.read.mockResolvedValueOnce(artifact).mockResolvedValueOnce({ ...artifact, text: `Changed ${text}` })
  // The stale receipt reaches the pinned-step check, while the other cases inspect the candidate.
  if (changed) ports.validate.mockImplementation(candidate => ({ ok: true, candidate }))
  else ports.validate.mockReturnValue({ ok: false, reasons: ['TEST_CAPTURE'] })
  const materializer = new GovernedChatAtomicUnitMaterializer(db, {} as never, {} as never)
  ;(materializer as any).rollout = { isExecutionAllowed: async () => true }
  const scope = { tenantId, userId, runId, turnId, threadId: turnId, sessionId: runId, stepId: runId, leaseOwner: 'test', leaseGeneration: 1 }
  const result = await materializer.materializeRunToolStatement({ scope, proposal: { category: 'source_fact', labelKey: 'chat.source_fact', summary: quote, sourceQuote: quote, confidence: 0.9, assertionId: 'a1' }, classifier: { provider: 'test', model: 'test', promptVersion: 'test' } } as never)
  expect(result).toEqual({ status: 'rejected', reason: changed ? 'RUN_SOURCE_UNAVAILABLE' : 'RUN_STATEMENT_POLICY:TEST_CAPTURE' })
  const authority = { origin: 'chat', agentId: 'test-agent' }
  expect(ports.read).toHaveBeenNthCalledWith(1, db, scope, quote, undefined, db, authority)
  const transaction = ports.register.mock.calls[0]![0]
  expect(transaction.isTransaction).toBe(true)
  expect(ports.register).toHaveBeenCalledTimes(1)
  expect(ports.register).toHaveBeenCalledWith(transaction, scope, artifact)
  expect(ports.writer).toHaveBeenCalledTimes(1)
  expect(ports.writer).toHaveBeenCalledWith(transaction, scope, authority)
  expect(ports.authority.mock.calls).toEqual([[db, scope], [transaction, scope]])
  expect(ports.read.mock.invocationCallOrder[0]).toBeLessThan(ports.authority.mock.invocationCallOrder[1]!)
  if (changed) {
    expect(ports.read).toHaveBeenNthCalledWith(2, transaction, scope, quote, { sourceRunId: originalRun, stepId: originalStep }, db, authority)
    expect(ports.record).not.toHaveBeenCalled()
  }
  expect(ports.read).toHaveBeenCalledTimes(changed ? 2 : 1)
  const candidate = ports.validate.mock.calls[0]![0]
  expect(candidate.origin_run.object_id).toBe(runId)
  expect(candidate.origin_turn.object_id).toBe(turnId)
  expect(candidate.terminal_artifact.object_id).toBe(originalRun)
  expect(candidate.evidence_refs[0]).toMatchObject({ object: { object_id: originalRun }, locator: { type: 'tool_artifact', artifact_ref: { object_id: originalRun }, result_path: ['steps', `step-${originalStep}`, 'tool_result'] }, provenance: { source: 'web', origin: 'chat' }, source_version: '9' })
  await db.destroy()
})


it.each([
  ['native canonical span', undefined],
  ['mailbox access revoked at the write lock', 'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED'],
  ['mail policy changed at the write lock', 'MAIL_SOURCE_POLICY_CHANGED'],
])('B mail evidence: %s', async (_case, rejection) => {
  const tenantId = '81d0c5d3-fd55-4670-a4b7-6a6491dcac54', userId = '18dc33a9-2222-4222-8222-222222222222'
  const runId = '33333333-3333-4333-8333-333333333333', turnId = '44444444-4444-4444-8444-444444444444'
  const mailId = '55555555-5555-4555-8555-555555555555', quote = 'TEST Kurs am Freitag.'
  const at = new Date('2026-11-07T09:00:00Z')
  const { db } = createRecordingKysely(() => [{ id: mailId, source_version: 9, source_hash: 'a'.repeat(64), updated_at: at,
    deleted_at: null, no_ai_usage: false, privacy_flags: {}, visibility_scope: 'scope', source_kind: 'external' }])
  ports.authority.mockResolvedValue({origin:'proactive_wake',agentId:'test-agent'})
  const mail = { object:{tenant_id:tenantId,object_type:'email_message',object_id:mailId},
    sourceHash:'a'.repeat(64),sourceVersion:'9',createdAt:at,text:`Before ${quote}`,quoteStart:7,quoteEnd:7+quote.length,
    trustTier:'untrusted',senderEmail:'test@example.test',snapshot:{sender_authentication:'unavailable'} }
  ports.mail.mockResolvedValue({status:'ok',sources:[mail]})
  ports.lockMail.mockResolvedValue(rejection)
  ports.writer.mockResolvedValue({createdAt:at,sourceHash:'b'.repeat(64)})
  ports.validate.mockReturnValue({ok:false,reasons:['TEST_CAPTURE']})
  const materializer = new GovernedChatAtomicUnitMaterializer(db, {} as never, {} as never)
  ;(materializer as any).rollout = {isExecutionAllowed:async()=>true}
  const scope = {tenantId,userId,runId,turnId,threadId:turnId,sessionId:runId,stepId:runId,leaseOwner:'test',leaseGeneration:1}
  expect(await materializer.materializeRunToolStatement({scope,proposal:{category:'source_fact',labelKey:'chat.source_fact',
    summary:quote,sourceQuote:quote,confidence:0.9,assertionId:'a1'},classifier:{provider:'test',model:'test',promptVersion:'test'}} as never))
    .toEqual({status:'rejected',reason:rejection ? 'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED' : 'RUN_STATEMENT_POLICY:TEST_CAPTURE'})
  expect(ports.mail).toHaveBeenCalledTimes(1)
  expect(ports.mail).toHaveBeenCalledWith(db, { ...scope, quote }, db)
  const transaction = ports.lockMail.mock.calls[0]![0]
  expect(transaction.isTransaction).toBe(true)
  expect(ports.lockMail).toHaveBeenCalledTimes(1)
  expect(ports.lockMail).toHaveBeenCalledWith(transaction, scope, mail)
  expect(ports.authority.mock.calls).toEqual([[db, scope], [transaction, scope]])
  expect(ports.mail.mock.invocationCallOrder[0]).toBeLessThan(ports.authority.mock.invocationCallOrder[1]!)
  expect(ports.read).not.toHaveBeenCalled()
  expect(ports.register).not.toHaveBeenCalled()
  if (rejection) {
    expect(ports.writer).not.toHaveBeenCalled()
    expect(ports.validate).not.toHaveBeenCalled()
    await db.destroy()
    return
  }
  const candidate=ports.validate.mock.calls[0]![0]
  expect(candidate.terminal_artifact).toMatchObject({object_type:'chat_run',object_id:runId})
  expect(candidate.evidence_refs).toEqual([expect.objectContaining({object:{tenant_id:tenantId,object_type:'email_message',object_id:mailId},
    quote,locator:{type:'text_span',segment_ref:{tenant_id:tenantId,object_type:'email_message',object_id:mailId},start_offset:7,end_offset:7+quote.length},
    trust_tier:'untrusted',provenance:{source:'mail',form:'literal',origin:'proactive_wake'}})])
  await db.destroy()
})

it.each(['MAIL_IMPERSONATION_SUSPECT','MAIL_HARD_REJECTED','MAIL_QUARANTINED'])('B rejects %s before registering any source or validating a candidate', async reason => {
  const {db}=createRecordingKysely(()=>[])
  ports.authority.mockResolvedValue({origin:'proactive_wake',agentId:'test-agent'})
  ports.mail.mockResolvedValue({status:'rejected',reason})
  const materializer=new GovernedChatAtomicUnitMaterializer(db,{} as never,{} as never)
  ;(materializer as any).rollout={isExecutionAllowed:async()=>true}
  expect(await materializer.materializeRunToolStatement({scope:{tenantId:'81d0c5d3-fd55-4670-a4b7-6a6491dcac54'},
    proposal:{category:'source_fact',labelKey:'chat.source_fact',summary:'TEST Fakt',sourceQuote:'TEST Fakt'},classifier:{}} as never))
    .toEqual({status:'rejected',reason})
  expect(ports.writer).not.toHaveBeenCalled()
  expect(ports.register).not.toHaveBeenCalled()
  expect(ports.validate).not.toHaveBeenCalled()
  await db.destroy()
})

it.each(['available', 'no_mail_source', 'bad_quote', 'missing_quote', 'no_sources', 'forgery', 'hard_rejected', 'quarantine'])('enforces the B note source disposition %s without parsing note text', async status => {
  const tenantId='00000000-0000-4000-8000-000000000001', userId='84485db2-0c69-411a-bb35-39eeb31349f1'
  const runId='33333333-3333-4333-8333-333333333333', turnId='44444444-4444-4444-8444-444444444444'
  const mailId='55555555-5555-4555-8555-555555555555', at=new Date('2026-11-07T09:00:00Z')
  const {db}=createRecordingKysely(()=>[{id:runId,source_version:9,source_hash:'a'.repeat(64),updated_at:at,
    deleted_at:null,no_ai_usage:false,privacy_flags:{},visibility_scope:'scope',source_kind:'system_created',role:'system',
    ai_context_enabled:true,superseded_by_message_id:null,materialized_at:at}])
  Object.defineProperty(db,'isTransaction',{value:true})
  const source={tenantId,requestedByUserId:userId,sourceRunId:runId,turnId,threadId:turnId,sessionId:runId,userMessageId:turnId,replyMessageId:turnId}
  ports.terminal.mockResolvedValue({turn:{completed_at:at}})
  const rejection=({forgery:'MAIL_IMPERSONATION_SUSPECT',hard_rejected:'MAIL_HARD_REJECTED',quarantine:'MAIL_QUARANTINED'} as Record<string,string>)[status]
  ports.mailRejected.mockResolvedValue(rejection)
  ports.noteRegister.mockResolvedValue(true)
  ports.mail.mockResolvedValue({status:'ok',sources:[{object:{tenant_id:tenantId,object_type:'email_message',object_id:mailId},
    sourceHash:'a'.repeat(64),sourceVersion:'9',createdAt:at,text:'TEST mail',quoteStart:0,quoteEnd:9,trustTier:'untrusted',visibilityScope:'scope',senderEmail:'fixture@example.test',snapshot:{}}]})
  ports.revalidateMail.mockResolvedValue(rejection ? {status:'rejected',reason:rejection} : {status:'ok',sources:status!=='no_mail_source'?[{object:{tenant_id:tenantId,object_type:'email_message',object_id:mailId},
    sourceHash:'a'.repeat(64),sourceVersion:'9',createdAt:at,text:'TEST mail',quoteStart:0,quoteEnd:0,trustTier:'untrusted',visibilityScope:'scope',senderEmail:'fixture@example.test',snapshot:{}}]:[]})
  ports.validate.mockImplementation(candidate=>({ok:true,candidate}))
  let captured:any,context:any
  ports.record.mockImplementation(async input=>{captured=input;context=await input.resolveSourceContext(input.candidate.evidence_refs[0]);throw Error('TEST_FACTORY_STOP')})
  const materializer=new GovernedChatAtomicUnitMaterializer(db,{} as never,{} as never)
  ;(materializer as any).rollout={isExecutionAllowed:async()=>true}
  const sourceReadDb={} as never
  const action=materializer.materializeChatNote({authority:{source} as never,note:'TEST: Arbeit erledigt, keine offenen Punkte.',language:'de',sourceReadDb,
    selectedSources:status==='no_sources'?[]:[{source:{ref:'e0',id:mailId,type:'email_message',role:'mail',text:'TEST mail'},quote:status==='missing_quote'?'':status==='bad_quote'?'not in source':'TEST mail'}],preparedMailEvidence:{fixture:'TEST'} as never,classifier:{provider:'test',model:'test'}})
  const expected = rejection ?? ({no_mail_source:'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED',bad_quote:'CHAT_NOTE_QUOTE_NOT_IN_SOURCE',missing_quote:'CHAT_NOTE_SOURCE_QUOTE_REQUIRED',no_sources:'CHAT_NOTE_SOURCE_REQUIRED'} as Record<string,string>)[status]
  if(expected) {
    expect(await action).toEqual({status:'rejected',reason:expected})
    expect(ports.record).not.toHaveBeenCalled()
    if (rejection || status==='no_mail_source' || status==='bad_quote') expect(ports.revalidateMail).toHaveBeenCalledOnce()
    await db.destroy();return
  }
  await expect(action).rejects.toThrow('TEST_FACTORY_STOP')
  expect(ports.revalidateMail).toHaveBeenCalledWith(db,expect.objectContaining({source}),expect.any(Object))
  expect(ports.passMail).not.toHaveBeenCalled()
  expect(captured.inheritedPolicy.model_only).toBe(true)
  expect(captured.inheritedPolicy.mail_source).toEqual({status,run_id:runId,source_refs:status==='available'?[`email_message:${mailId}`]:[]})
  expect(context.policySnapshot.mail_source).toEqual(captured.inheritedPolicy.mail_source)
  expect(context.policySnapshot).not.toHaveProperty('mail')
  expect(captured.candidate.evidence_refs.map((ref:any)=>ref.object.object_type)).toEqual(['chat_run','email_message'])
  expect(captured.candidate.evidence_refs[1]).toMatchObject({quote:'TEST mail',role:'contextual',locator:{type:'text_span',start_offset:0,end_offset:9}})
  expect(ports.mail).toHaveBeenCalledWith(db,expect.objectContaining({selectedRefs:[`email_message:${mailId}`],quote:'TEST mail'}),sourceReadDb)
  expect(captured.candidate.source_refs.filter((ref:any)=>ref.object.object_type==='email_message')).toHaveLength(status==='available'?1:0)
  await db.destroy()
})

// The lower Core writer must not silently replace an omitted sentence with the complete source.
it('requires a per-unit quote at the memory source writer boundary',async()=>{
  const {db,queries}=createRecordingKysely(()=>[])
  Object.defineProperty(db,'isTransaction',{value:true})
  ports.terminal.mockResolvedValue({})
  const materializer=new GovernedChatAtomicUnitMaterializer(db,{} as never,{} as never)
  const id='11111111-1111-4111-8111-111111111111'
  const source={tenantId:id,requestedByUserId:id,threadId:id,turnId:id,sessionId:id,sourceRunId:id,userMessageId:id,replyMessageId:id}
  const outcome=await materializer.materializeMemorySourceStatement({authority:{source} as never,
    source:{} as never,proposal:{sourceQuote:''},classifier:{}} as never)
  expect(outcome).toEqual({status:'rejected',reason:'SOURCE_QUOTE_REQUIRED'})
  expect(ports.terminal).toHaveBeenCalledOnce()
  expect(queries).toHaveLength(0)
  await db.destroy()
})
