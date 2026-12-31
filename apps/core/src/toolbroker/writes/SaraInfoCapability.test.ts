import { beforeEach, describe, expect, it, vi } from 'vitest'
vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })
import type { CanonicalAgentExecutorContext } from '../../ai-employees/canonical/tools/executor/shared'

const mocks = vi.hoisted(() => ({
  principal: vi.fn(), binding: vi.fn(), notify: vi.fn(), task: vi.fn(), calendar: vi.fn(), mail: vi.fn(), contact: vi.fn(), company: vi.fn(),
  outputViaC: vi.fn(), store: vi.fn(), authority: vi.fn(), preference: vi.fn(), source: vi.fn(),
}))
vi.mock('../../services/ProactivePolicy', () => ({ PROACTIVE_KEY: 'sara.proactive', verifiedProactiveOperationPrincipal: mocks.principal, readProactiveBinding: mocks.binding }))
vi.mock('../../services/NotificationService', () => ({ NotificationService: class { notifySaraInfo = mocks.notify } }))
vi.mock('../../services/BResultService', () => ({ BResultService: class { outputViaCEnabled = mocks.outputViaC; storeAndRoute = mocks.store } }))
vi.mock('../../services/read-adapters/CanonicalTaskReadGateway', () => ({ CanonicalTaskReadGateway: class { directLookup = mocks.task } }))
vi.mock('../../services/read-adapters/CanonicalCalendarReadGateway', () => ({ CanonicalCalendarReadGateway: class { detail = mocks.calendar } }))
vi.mock('../../services/retrieval/EmailRetrievalGatewayService', () => ({
  parseEmailMessageRef: (ref: string) => ref.split(':')[1], parseEmailThreadRef: (ref: string) => ref.split(':')[1],
  EmailRetrievalGatewayService: class { readSourceTitleMetadata = mocks.mail },
}))
vi.mock('../../services/retrieval/ContactReadGatewayService', () => ({
  parseContactRecordRef: (ref: string) => ref.split(':')[1], ContactReadGatewayService: class { detail = mocks.contact },
}))
vi.mock('../../services/retrieval/CompanyReadGatewayService', () => ({
  parseCompanyRecordRef: (ref: string) => ref.split(':')[1], CompanyReadGatewayService: class { detail = mocks.company },
}))
vi.mock('../../services/atomic-units/KnowledgeRunAuthority', () => ({
  KnowledgeRunAuthorityError: class extends Error {}, requireKnowledgeRunAuthority: mocks.authority,
}))
vi.mock('../../services/read-adapters/BackgroundWorkReadAdapter', () => ({ readBackgroundSourceObject: mocks.source }))
import { executeSaraInfoCapability, saraInfoCapabilityEntry } from './SaraInfoCapability'
import { canonicalToolDispatchSchema, workspaceReadBatchSchema } from '../../ai-employees/canonical/tools/schemas'
import { routinePrepareDraftCapabilityEntry } from './RoutineCapabilities'
import { thoughtCapabilityEntry } from './ThoughtCapability'
import { projectModelMetadata } from '../../ai-employees/canonical/glossary/modelView'

const id = '12345678-1234-4234-8234-123456789abc'
const messageId = '12345678-1234-4234-8234-123456789def'
function context() {
  const tables: string[] = []
  let withdrawn = false
  const db = { selectFrom(table: string) {
    tables.push(table)
    const query: any = { select: () => query, where: () => query, orderBy: () => query, limit: () => query,
      executeTakeFirst: async () => table === 'object_ref' ? withdrawn ? {id: 'withdrawn'} : undefined
        : table === 'email_message' ? {id: messageId} : table === 'user_settings'
          ? { value: { notify: mocks.preference() } } : { message_params: {proactive_wake_id: 'wake'} } }
    return query
  }, get isTransaction() { return true } }
  return { tables, setWithdrawn: () => { withdrawn = true },
    ctx: { db, input: { tenantId: 'tenant', userId: 'owner', agentId: 'agent', toolName: 'user_info_send', payload: {},
      runtime: {sessionId:'session',runId:'run',chatThreadId:'thread',chatTurnId:'turn',sourceMessageId:'carrier',stepId:'step',runLeaseOwner:'lease',runLeaseGeneration:1} },
      parsed: {data:{title:'Eine wichtige Frist',message:'Ich habe eine Frist gefunden.',source_ref:`task:${id}`,urgency:'time_critical',needs_decision:false}} } as unknown as CanonicalAgentExecutorContext }
}
const execute = async (ctx: CanonicalAgentExecutorContext) => JSON.parse((await executeSaraInfoCapability(ctx))!)

describe('user_info_send registered background write', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.authority.mockResolvedValue({ agentId: 'agent', origin: 'background_run' })
    mocks.preference.mockReturnValue('important')
    mocks.principal.mockResolvedValue(true)
    mocks.binding.mockResolvedValue({ userId: 'owner', settings: { session_id: 'session', agent_id: 'agent' } })
    mocks.notify.mockResolvedValue({created:true,created_at:'2026-11-03T00:00:00.000Z',id:'notification'})
    mocks.outputViaC.mockResolvedValue(false)
    mocks.store.mockResolvedValue({created:true,created_at:'2026-11-11T06:00:00Z',id:'stored-result',state:'neu'})
    mocks.task.mockResolvedValue({records:[{ref:`task:${id}`,title:'Eine Testaufgabe'}]})
    mocks.calendar.mockResolvedValue({records:[{ref:`calendar_event:${id}`,title:'Ein Termin'}]})
    mocks.mail.mockImplementation(async ({recordRefs}: {recordRefs:string[]}) => recordRefs.map(ref => ({ref,subject:'Eine Nachricht',timestamp:'2026-11-03T00:00:00Z'})))
    mocks.contact.mockResolvedValue({contacts:[{ref:`person:${id}`,display_name:'Eine Person'}]})
    mocks.company.mockResolvedValue({companies:[{ref:`company:${id}`,name:'Eine Firma'}]})
  })
  it('declares only fixed internal routing and strict narrow arguments', () => {
    const entry = saraInfoCapabilityEntry()
    expect(entry).toMatchObject({name:'user_info_send',scopes:['chat','task','routine'],handlerKind:'broker_internal_write',metadata:{effect:'write_internal',idempotent:true}})
    expect(entry.schema.safeParse(context().ctx.parsed.data).success).toBe(true)
    for (const name of ['tenant_id','user_id','href','source_label','recipient','origin'])
      expect(entry.schema.safeParse({...context().ctx.parsed.data,[name]:'untrusted'}).success).toBe(false)
  })
  it('passes the complete 2,000-character message to notification storage', async () => {
    const { ctx } = context()
    const message = 'Start. ' + 'x'.repeat(1989) + ' End'
    const { name, schema } = saraInfoCapabilityEntry()
    ctx.parsed.data = canonicalToolDispatchSchema(name, schema).parse({
      ...ctx.parsed.data, message, status_message: 'Reporting a finding.',
    })
    expect(message).toHaveLength(2000)
    expect(await execute(ctx)).toMatchObject({ outcome: 'executed' })
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ message }))
  })

  it('stores the original result when routing via C is enabled and returns no storage identifiers', async () => {
    mocks.outputViaC.mockResolvedValue(true)
    mocks.binding.mockResolvedValue({ userId: 'owner', settings: { session_id: 'session', agent_id: 'agent', notify: 'never' } })
    const { ctx } = context()
    const result = await execute(ctx)
    expect(result).toEqual({outcome:'executed',what:'note',id:'stored-result',where:'b_result:stored-result',canonical_receipt:true,message:'I stored the result for editorial processing.'})
    expect(mocks.store).toHaveBeenCalledWith(expect.objectContaining({
      tenantId:'tenant',userId:'owner',sourceRef:`task:${id}`,subjectObjectType:'task',subjectObjectId:id,
      title:ctx.parsed.data.title,originalSentence:ctx.parsed.data.message,urgency:'time_critical',needsDecision:false,
    }), {href:`/tasks?task=${id}`,notify:'never'})
    expect(mocks.notify).not.toHaveBeenCalled()
  })
  it('refuses to confirm a result whose store did not return a persisted row', async () => {
    mocks.outputViaC.mockResolvedValue(true)
    mocks.store.mockResolvedValue({created:false,id:null,created_at:null})
    expect(await execute(context().ctx)).toMatchObject({outcome:'rejected',error_code:'EXECUTION_ERROR',canonical_receipt:false})
    expect(mocks.notify).not.toHaveBeenCalled()
  })
  it('reports EXECUTION_ERROR with a message when storing the result throws', async () => {
    mocks.outputViaC.mockResolvedValue(true)
    mocks.store.mockRejectedValue(new Error('result store write failed'))
    const result = await execute(context().ctx)
    expect(result).toMatchObject({outcome:'rejected',error_code:'EXECUTION_ERROR',canonical_receipt:false})
    expect(typeof result.message).toBe('string')
    expect(result.message.length).toBeGreaterThan(0)
    expect(mocks.notify).not.toHaveBeenCalled()
  })
  it('reports EXECUTION_ERROR with a message when the notification write throws', async () => {
    mocks.notify.mockRejectedValue(new Error('notification write failed'))
    const result = await execute(context().ctx)
    expect(result).toMatchObject({outcome:'rejected',error_code:'EXECUTION_ERROR',canonical_receipt:false})
    expect(typeof result.message).toBe('string')
    expect(result.message.length).toBeGreaterThan(0)
    expect(mocks.store).not.toHaveBeenCalled()
  })
  it('9.8 never sends an Info when the current validated B preference is never', async () => {
    mocks.binding.mockResolvedValue({ userId: 'owner', settings: { session_id: 'session', agent_id: 'agent', notify: 'never' } })
    expect(await execute(context().ctx)).toMatchObject({ error_code: 'POLICY_DENIED', reason: 'proactive_notify_off', canonical_receipt: false })
    expect(mocks.notify).not.toHaveBeenCalled()
    expect(mocks.binding).toHaveBeenCalledWith(expect.anything(), 'tenant', 'thread', 'owner')
  })
  it('keeps the switch for findings and for general questions', async () => {
    mocks.binding.mockResolvedValue({ userId: 'owner', settings: { session_id: 'session', agent_id: 'agent', notify: 'waiting_only' } })
    expect(await execute(context().ctx)).toMatchObject({ error_code: 'POLICY_DENIED', reason: 'proactive_notify_waiting_only' })
    const { ctx } = context()
    ctx.parsed.data = { ...ctx.parsed.data, needs_decision: true, decision_question: 'Welche Gepflogenheit gilt?' }
    mocks.preference.mockReturnValue('waiting_only')
    expect(await execute(ctx)).toMatchObject({ outcome: 'executed', canonical_receipt: true })
    mocks.preference.mockReturnValue('never')
    expect(await execute(ctx)).toMatchObject({ error_code: 'POLICY_DENIED', reason: 'proactive_notify_off' })
    expect(mocks.notify).toHaveBeenCalledOnce()
  })
  it('delivers the full question from a task without an object and binds its run', async () => {
    const { ctx } = context()
    const question = 'Wie soll ich ohne diese Angabe weiterarbeiten? '.repeat(8).trim()
    Object.assign(ctx.input.runtime!, { chatThreadId: null, chatTurnId: null, sourceMessageId: null, readSurface: 'task' })
    ctx.parsed.data = { ...ctx.parsed.data, source_ref: undefined, needs_decision: true, decision_question: question }
    expect(await execute(ctx)).toMatchObject({ outcome: 'executed' })
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'tenant', userId: 'owner', sourceKey: null, decisionQuestion: question,
      decisionOrigin: { session_id: 'session', run_id: 'run', step_id: 'step', thread_id: null, source_ref: null },
    }))
  })
  it('delivers the full Proactive question about an appointment with editorial routing enabled', async () => {
    const { ctx } = context()
    const question = 'Welche Angabe soll ich bei der Vorbereitung dieses Termins berücksichtigen? '.repeat(5).trim()
    mocks.authority.mockResolvedValue({ agentId: 'agent', origin: 'proactive_wake' })
    mocks.outputViaC.mockResolvedValue(true)
    ctx.parsed.data = { ...ctx.parsed.data, source_ref: `calendar_event:${id}`, needs_decision: true, decision_question: question }

    expect(await execute(ctx)).toMatchObject({ outcome: 'executed', what: 'notification' })
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({
      sourceKey: `calendar_event:${id}`, decisionQuestion: question,
      decisionOrigin: expect.objectContaining({ thread_id: 'thread' }),
    }))
    expect(mocks.store).not.toHaveBeenCalled()
  })
  it('uses the admitted thought reference and rejects an unreadable one', async () => {
    const { ctx } = context()
    ctx.parsed.data = { ...ctx.parsed.data, source_ref: 'T4', needs_decision: true, decision_question: 'Welches Ziel gilt hier?' }
    mocks.source.mockResolvedValueOnce({ ref: 'topic:4', title: 'TEST thought', href: null }).mockResolvedValueOnce(null)
    expect(await execute(ctx)).toMatchObject({ outcome: 'executed' })
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ sourceKey: 'topic:4',
      decisionOrigin: expect.objectContaining({ thread_id: 'thread', source_ref: 'topic:4' }) }))
    expect(await execute(ctx)).toMatchObject({ error_code: 'PERMISSION_DENIED' })
    expect(mocks.notify).toHaveBeenCalledOnce()
  })
  it('9.8 rejects a changed B binding instead of applying another session’s notification settings', async () => {
    mocks.binding.mockResolvedValue({ userId: 'owner', settings: { session_id: 'a-replacement-session', agent_id: 'agent', notify: 'important' } })
    expect(await execute(context().ctx)).toMatchObject({ error_code: 'POLICY_DENIED', canonical_receipt: false })
    expect(mocks.notify).not.toHaveBeenCalled()
  })
  it('confirms only the actual notification receipt, and reports duplicate without another effect', async () => {
    const {ctx} = context()
    const first = await execute(ctx)
    expect(first).toMatchObject({outcome:'executed',what:'notification',where:'notification:notification',id:'notification',canonical_receipt:true})
    const {message: _message, ...metadata} = first
    expect(metadata).toEqual({...projectModelMetadata(metadata)})
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({tenantId:'tenant',userId:'owner',sourceKey:`task:${id}`,
      sourceLabel:'Eine Testaufgabe',entityType:'task',entityId:id,provenance:{actor:'sara_background',requested_by_user_id:'owner',session_id:'session',run_id:'run',step_id:'step',wake_id:'wake'}}))
    mocks.notify.mockResolvedValue({created:false,created_at:'2026-11-03T00:00:00.000Z',id:'notification'})
    expect(await execute(ctx)).toMatchObject({outcome:'executed_no_effect',canonical_receipt:true,state_after:null,transition:null,message:'already informed at 2026-11-03T00:00:00.000Z'})
    expect(mocks.task).toHaveBeenCalledWith(expect.objectContaining({userId:'owner',sourceDisclosure:true}))
  })
  it.each(['UUID 12345678-1234-4234-8234-123456789abc','task:12345678-1234-4234-8234-123456789abc','source_ref'])('rejects internal identifiers before any source read: %s', async title => {
    const {ctx,tables} = context(); ctx.parsed.data = {...ctx.parsed.data,title}
    expect(await execute(ctx)).toMatchObject({error_code:'SCHEMA_VALIDATION_FAILED',message:'Remove internal identifiers from title and message.',canonical_receipt:false})
    expect(tables).toEqual([]); expect(mocks.notify).not.toHaveBeenCalled()
  })
  it('refuses a normal Chat or stale background lease without writing', async () => {
    const {ctx,tables} = context()
    mocks.principal.mockResolvedValue(false)
    expect(await execute(ctx)).toMatchObject({error_code:'POLICY_DENIED',canonical_receipt:false})
    expect(tables).toEqual([]); expect(mocks.notify).not.toHaveBeenCalled()
    mocks.principal.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await execute(ctx)).toMatchObject({error_code:'POLICY_DENIED',canonical_receipt:false})
    expect(mocks.notify).not.toHaveBeenCalled()
  })
  it('does not deliver a withdrawn or unreadable source', async () => {
    const {ctx,setWithdrawn} = context(); setWithdrawn()
    expect(await execute(ctx)).toMatchObject({error_code:'PERMISSION_DENIED',canonical_receipt:false})
    expect(mocks.task).not.toHaveBeenCalled(); expect(mocks.notify).not.toHaveBeenCalled()
    const fresh = context(); mocks.task.mockResolvedValue({records:[]})
    expect(await execute(fresh.ctx)).toMatchObject({error_code:'PERMISSION_DENIED',canonical_receipt:false})
    expect(mocks.notify).not.toHaveBeenCalled()
  })
  it('distinguishes explicit source denial from an unavailable reader', async () => {
    mocks.task.mockRejectedValueOnce(Object.assign(new Error('Not found'),{code:'not_found'}))
    expect(await execute(context().ctx)).toMatchObject({error_code:'PERMISSION_DENIED',where:null,id:null,state_after:null,transition:null})
    mocks.task.mockRejectedValueOnce(new Error('Database unavailable'))
    expect(await execute(context().ctx)).toMatchObject({error_code:'EXECUTION_ERROR',canonical_receipt:false})
    expect(mocks.notify).not.toHaveBeenCalled()
  })
  it.each(['email_message','email_thread','calendar_event','person','contact','company'])('resolves %s with its existing current reader and a server label', async kind => {
    const {ctx} = context(); ctx.parsed.data = {...ctx.parsed.data,source_ref:`${kind}:${id}`}
    expect(await execute(ctx)).toMatchObject({outcome:'executed'})
    const called = mocks.notify.mock.calls[0][0]
    expect(called.sourceLabel).toBeTruthy()
    if (kind === 'email_thread') {
      expect(called).toMatchObject({entityType:'email_message',entityId:messageId,sourceKey:`email_message:${messageId}`})
      expect(mocks.mail).toHaveBeenCalledWith({tenantId:'tenant',userId:'owner',recordRefs:[`email_message:${messageId}`]})
    }
  })
  it('requires a real question for a decision and never claims a suppressed delivery', async () => {
    const {ctx}=context(); ctx.parsed.data={...ctx.parsed.data,needs_decision:true,decision_question:undefined}
    expect(await execute(ctx)).toMatchObject({error_code:'SCHEMA_VALIDATION_FAILED'})
    mocks.notify.mockResolvedValue({created:false,created_at:null,id:null})
    expect(await execute(context().ctx)).toMatchObject({error_code:'POLICY_DENIED',canonical_receipt:false})
  })
  it('10.78 forwards explicit decision choices as data without selecting or executing an action',async()=>{
    const {ctx}=context(),options=[{label:'Weiterarbeiten',action_kind:'continue'},{label:'Besprechen',action_kind:'discuss'}]
    ctx.parsed.data={...ctx.parsed.data,needs_decision:true,decision_question:'Soll ich fortfahren?',options}
    expect(await execute(ctx)).toMatchObject({outcome:'executed'})
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({needsDecision:true,options}))
    const entry=saraInfoCapabilityEntry()
    expect(entry.name).toBe('user_info_send');expect(entry.schema.safeParse(ctx.parsed.data).success).toBe(true)
    expect(JSON.stringify(entry.inputSchema)).toContain('action_kind')
  })
  it('10.78 carries no options for information-only or open-ended decisions and never guesses them from prose',async()=>{
    const {ctx}=context()
    expect(await execute(ctx)).toMatchObject({outcome:'executed'})
    expect(mocks.notify.mock.calls.at(-1)[0].options).toBeNull()
    ctx.parsed.data={...ctx.parsed.data,needs_decision:false,options:[{label:'Weiterarbeiten',action_kind:'continue'}]}
    expect(await execute(ctx)).toMatchObject({outcome:'executed'})
    expect(mocks.notify.mock.calls.at(-1)[0]).toMatchObject({needsDecision:false,options:null})
  })
  it('10.78 rejects option execution envelopes and internal identifiers before reading a source',async()=>{
    for(const option of [{label:'Weiterarbeiten',action_kind:'continue',tool:'task_update'},
      {label:' ',action_kind:'continue'},{label:'Wahl',action_kind:' '},
      {label:id,action_kind:'continue'}]){
      const {ctx,tables}=context();ctx.parsed.data={...ctx.parsed.data,options:[option]}
      expect(await execute(ctx)).toMatchObject({error_code:'SCHEMA_VALIDATION_FAILED',canonical_receipt:false})
      expect(tables).toEqual([])
    }
    expect(mocks.notify).not.toHaveBeenCalled()
  })

})

describe('tool activity metadata at dispatch', () => {
  const fixtures = [
    { ...saraInfoCapabilityEntry(), args: context().ctx.parsed.data },
    { ...thoughtCapabilityEntry(), args: { title: 'TEST thought' } },
    { ...routinePrepareDraftCapabilityEntry(), args: { action: 'update', routine_ref: `routine:${id}`, name: 'TEST routine' } },
  ]
  it.each(fixtures)('uses the same strict business arguments for $name with and without activity', ({ name, schema, args }) => {
    const input = { ...args, status_message: 'Working on this.' }
    const dispatch = canonicalToolDispatchSchema(name, schema)
    expect(dispatch.parse(input)).toEqual(dispatch.parse(args))
    expect(input.status_message).toBe('Working on this.')
    expect(dispatch.safeParse({ ...input, user_id: 'another' }).success).toBe(false)
  })

  it('removes activity at the root and from every workspace read leaf', () => {
    const read = { domain: 'my_background_work', read_mode: 'topics', answer_contract: 'list' }
    const input = { reads: [{ ...read, status_message: 'Reading thoughts.' }, read], status_message: 'Reading.' }
    const dispatch = canonicalToolDispatchSchema('workspace_read', workspaceReadBatchSchema)
    expect(dispatch.parse(input)).toEqual(dispatch.parse({ reads: [read, read] }))
    expect(input.reads[0]).toHaveProperty('status_message')
    expect(dispatch.safeParse({ reads: [{ ...read, status_message: 'Reading.', user_id: 'another' }] }).success).toBe(false)
  })
})
