vi.mock('../../ai-employees/canonical/chatBehavior', () => ({ loadChatBehavior: async () => ({ instruction: { effective_text: 'Shared custom voice for all Chat prose.' } }) }))
vi.mock('../../ai-employees/canonical/promptContext', async importOriginal => ({ ...await importOriginal<any>(), loadCanonicalPromptPreferences: async () => ({ user_language: { primary_language: 'de', ui_locale: 'en' } }) }))
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const ports = vi.hoisted(() => ({
  begin: vi.fn(), retain: vi.fn(), settle: vi.fn(), context: vi.fn(), resolve: vi.fn(), generate: vi.fn(),
}))
vi.mock('./ChatTurnLifecycleService', () => ({ ChatTurnLifecycleService: class {
  beginKnowledgeSupplement = ports.begin
  retainKnowledgeContinuation = ports.retain
  settleKnowledgeSupplement = ports.settle
  readKnowledgeSupplementContext = ports.context
} }))
vi.mock('../atomic-units/ObjectWikiProjectionRuntime', () => ({ KyselyObjectWikiSubjectResolver: class { resolve = ports.resolve } }))
vi.mock('../../ai-runtime/workloads', () => ({
  getAIWorkloadDefinition: () => ({ runtime_key: 'canonical_agent.chat', default_max_tokens: 256 }),
  persistentAIWorkloadResolver: { resolve: async () => ({ execution: { maxTokens: 256 } }) },
}))
vi.mock('../../ai-runtime/RuntimeProfileResolverFacade', () => ({ resolveRuntimeProfile: async () => ({ profile: {} }) }))
vi.mock('../../ai-runtime/gateway/AIModelGateway', () => ({ AIModelGateway: class { generate = ports.generate } }))
vi.mock('../TenantEffectiveAISettingsResolver', () => ({ TenantEffectiveAISettingsResolver: { forDatabase: () => ({ resolveAIRuntimeSettings: async () => ({}) }) } }))
vi.mock('../../ai-runtime/messages', () => ({ fromCanonicalAgentMessages: (value: unknown) => ({ value }), validateCanonicalMessages: () => ({ ok: true }) }))
vi.mock('../../config/env', () => ({ env: new Proxy({ SARA_CORE_API_ONLY: true }, { get: (target, key) => target[key as keyof typeof target] ?? false }), DEMO_ASSET_PROCESSING_TENANT_ID: '00000000-0000-4000-8000-000000000001' }))
import { executedMailDetail } from '../atomic-units/ExactMailContextSource'
import { buildReadAdapterResult } from '../read-adapters/ReadAdapter'
import { createChatKnowledgeSupplement, selectedKnowledgeSubject, knowledgeSupplementOriginGone } from './ChatKnowledgeSupplement'
import { knowledgeSupplementDeadlineAt } from './knowledgeSupplementWindow'
beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => { vi.restoreAllMocks() })
const ref = 'contact:11111111-1111-4111-8111-111111111111'
const tool = (outcome: 'unambiguous' | 'ambiguous' = 'unambiguous') => {
  const read = buildReadAdapterResult({ records: [{ ref }], sourceRefs: [ref], examinedCount: 1,
    hasMore: false, predicateExhausted: true, negativeClaimsAllowed: true,
    authority: { entity: 'contact', source_of_truth: 'contact', tenant_scoped: true, read_path: 'canonical_domain_service' },
    queryShape: 'contact.list', answerContract: 'fact', resolution: { input_kind: 'name', method: 'person_book',
      outcome, matched_person_count: 1, address_count: 0, alternatives_count: outcome === 'unambiguous' ? 0 : 1 } })
  return { toolName: 'workspace_read', payload: { domain: 'contact', read_mode: 'list', name: 'named by model' }, failed: false,
    result: JSON.stringify({ result: { records: read.records, provenance: { source_refs: read.meta.source_refs }, read_adapter_meta: read.meta } }) }
}
function fixture() {
  for (const port of Object.values(ports)) port.mockReset()
  ports.resolve.mockResolvedValue({ object_ref_id: 'subject' })
  ports.begin.mockResolvedValue('pending')
  ports.settle.mockResolvedValue('dropped')
  ports.context.mockResolvedValue({ request: 'question', final: 'persisted answer', finalMessageId: 'final' })
  ports.generate.mockResolvedValue({ stop_reason: 'stop', final_message: {}, final_text: JSON.stringify({ useful: true, content: 'model-written addition' }) })
  const query: any = { selectFrom: () => query, select: () => query, where: () => query,
    executeTakeFirstOrThrow: async () => ({ user_message_id: 'message' }), executeTakeFirst: async () => ({ content: 'question' }) }
  let complete!: (value: any) => void
  const deferred = new Promise(resolve => { complete = resolve })
  const host = { load: vi.fn(() => deferred) }
  const flow = createChatKnowledgeSupplement({ db: query, host: host as never, tenantId: 'tenant', userId: 'user',
    agentId: 'agent', threadId: 'thread', turnId: 'turn', sessionId: 'session', runId: 'main-run',
    promptBudgetChars: 10000, deadlineAt: new Date(Date.now() + 60000) })
  return { host, flow, complete }
}
describe('item1.4 retained knowledge completion', () => {
  it('trusts only successful explicit canonical selection, not a single spelling candidate', () => {
    expect(selectedKnowledgeSubject(tool())).toEqual({ objectType: 'contact', objectId: ref.slice(8) })
    expect(selectedKnowledgeSubject(tool('ambiguous'))).toBeNull()
    expect(selectedKnowledgeSubject({ ...tool(), failed: true })).toBeNull()
    expect(selectedKnowledgeSubject({ ...tool(), result: JSON.stringify({ result: { records: [{ ref }] } }) })).toBeNull()
    expect(selectedKnowledgeSubject({ ...tool(), payload: { domain: 'contact', read_mode: 'detail', record_ref: ref } })).toEqual({ objectType: 'contact', objectId: ref.slice(8) })
    expect(selectedKnowledgeSubject({ ...tool(), payload: { domain: 'contact', read_mode: 'detail', record_ref: ref + 'x' } })).toBeNull()
  })
  it('does not await retrieval before foreground continuation; retains exactly one promise even with concurrent calls', async () => {
    const { flow, host, complete } = fixture()
    await Promise.all([flow.observe(tool()), flow.observe(tool()), flow.ensureForFinal()])
    expect(host.load).toHaveBeenCalledTimes(1)
    expect(host.load).toHaveBeenCalledWith(expect.objectContaining({ query: 'question', subject_refs: [{ object_ref_id: 'subject', selection_reason: 'selected_object' }], agent_session_run_id: 'main-run' }))
    expect(ports.context).toHaveBeenCalledWith(expect.objectContaining({ allowRunning: true, pendingId: 'pending' }))
    const finishing = flow.finish('completed')
    expect(ports.generate).not.toHaveBeenCalled()
    complete({ enabled: true, items: [{ content: 'authorized knowledge' }], revalidateDisclosure: async () => true })
    await finishing
    expect(ports.generate).toHaveBeenCalledTimes(1)
    expect(ports.generate.mock.calls[0][0].messages[0].content).toContain('Shared custom voice for all Chat prose.')
    expect(ports.generate.mock.calls[0][0].messages[0].content).toContain('<primary_language>de</primary_language>')
    expect(ports.generate.mock.calls[0][0].messages[0].content).toContain('<ui_locale>en</ui_locale>')
    expect(ports.generate.mock.calls[0][0].runtime_context).toMatchObject({ metadata: { workload: 'chat.utility', utility: 'knowledge_supplement', origin_run_id: 'main-run' } })
    expect(ports.generate.mock.calls[0][0].runtime_context).not.toHaveProperty('run_id')
    expect(ports.settle).toHaveBeenCalledWith(expect.objectContaining({ content: 'model-written addition', expectedFinalMessageId: 'final' }))
    await flow.finish('completed'); expect(ports.generate).toHaveBeenCalledTimes(1)
  })
  it('drops a revoked completion before model egress', async () => {
    const { flow, complete } = fixture(); await flow.observe(tool())
    complete({ enabled: true, items: [{ content: 'revoked' }], revalidateDisclosure: async () => false })
    await flow.finish('completed'); expect(ports.generate).not.toHaveBeenCalled()
    expect(ports.settle).toHaveBeenCalledWith(expect.objectContaining({ reason: 'disclosure_denied' }))
  })
  it('handles source rejection without an unhandled rejection or provider call', async () => {
    const { flow, host } = fixture(); host.load.mockImplementationOnce(() => Promise.reject(new Error('private source failure')))
    await flow.observe(tool()); await flow.finish('completed')
    expect(ports.generate).not.toHaveBeenCalled()
    expect(ports.settle).toHaveBeenCalled()
    expect(console.warn).toHaveBeenCalledWith('[Chat knowledge]', expect.objectContaining({ event: 'failure', phase: 'source_load', reason: 'source_load_failed', run_id: 'main-run', turn_id: 'turn', pending_id: 'pending' }))
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('private source failure')
    expect(console.info).toHaveBeenLastCalledWith('[Chat knowledge]', expect.objectContaining({ event: 'terminal', reason: 'source_unavailable' }))
  })
  it('checks cancellation/access again immediately before egress and rejects clipped prose', async () => {
    const { flow, complete } = fixture(); await flow.observe(tool())
    ports.context.mockResolvedValueOnce({ request: 'q', final: 'a', finalMessageId: 'final' }).mockResolvedValueOnce(null)
    complete({ enabled: true, items: [{ content: 'authorized' }], revalidateDisclosure: async () => true })
    await flow.finish('completed'); expect(ports.generate).not.toHaveBeenCalled()
  })
})

it('uses exact queue ownership and the existing request execution deadline for lost completions', async () => {
  const scope = { deadline_at: new Date(2000).toISOString(), queue_owned: true, queue_job_id: 'exact-job' }
  const getJob = vi.fn().mockResolvedValue({ getState: async () => 'active' })
  expect(await knowledgeSupplementOriginGone(scope, 1000, { getJob })).toBe(false)
  expect(getJob).toHaveBeenCalledWith('exact-job')
  getJob.mockResolvedValueOnce(undefined)
  expect(await knowledgeSupplementOriginGone(scope, 1000, { getJob })).toBe(true)
  getJob.mockResolvedValueOnce({ getState: async () => 'completed' })
  expect(await knowledgeSupplementOriginGone(scope, 1000, { getJob })).toBe(true)
  getJob.mockClear()
  expect(await knowledgeSupplementOriginGone({ ...scope, queue_owned: false }, 1000, { getJob })).toBe(false)
  expect(await knowledgeSupplementOriginGone({ ...scope, queue_owned: false }, 2000, { getJob })).toBe(true)
  expect(getJob).not.toHaveBeenCalled()
})

it('keeps a null deadline alive only while its exact queue-owned job remains active', async () => {
  const scope = { deadline_at: null, queue_owned: true, queue_job_id: 'exact-job' }
  const getJob = vi.fn().mockResolvedValue({ getState: async () => 'active' })
  expect(await knowledgeSupplementOriginGone(scope, Number.MAX_SAFE_INTEGER, { getJob })).toBe(false)
  expect(getJob).toHaveBeenCalledWith('exact-job')
  getJob.mockResolvedValueOnce({ getState: async () => 'completed' })
  expect(await knowledgeSupplementOriginGone(scope, Number.MAX_SAFE_INTEGER, { getJob })).toBe(true)
  getJob.mockResolvedValueOnce(undefined)
  expect(await knowledgeSupplementOriginGone(scope, Number.MAX_SAFE_INTEGER, { getJob })).toBe(true)
  getJob.mockClear()
  expect(await knowledgeSupplementOriginGone({ deadline_at: null, queue_owned: false }, Number.MAX_SAFE_INTEGER, { getJob })).toBe(false)
  expect(getJob).not.toHaveBeenCalled()
  expect(await knowledgeSupplementOriginGone({ deadline_at: 'invalid', queue_owned: false }, 0, { getJob })).toBe(true)
})

it('keeps the supplement window after an answer that used 4:20 of the 5:00 run', async () => {
  const now = Date.now()
  const startedAt = new Date(now - (4 * 60 + 20) * 1000)
  const oldDeadline = new Date(startedAt.getTime() + 5 * 60 * 1000) // 40 s left today
  const deadline = knowledgeSupplementDeadlineAt(oldDeadline, startedAt, now)!
  expect(deadline.getTime() - now).toBe(5 * 60 * 1000)
  // The old deadline no longer discards the pending supplement; the same window starts at the answer.
  expect(await knowledgeSupplementOriginGone({ deadline_at: deadline.toISOString(), queue_owned: false },
    oldDeadline.getTime() + 1000, { getJob: vi.fn() } as any)).toBe(false)
  expect(await knowledgeSupplementOriginGone({ deadline_at: deadline.toISOString(), queue_owned: false },
    deadline.getTime(), { getJob: vi.fn() } as any)).toBe(true)
})

it('hands a late read to MAIN once when completion is repeated after the foreground answer', async () => {
  const { flow, host, complete } = fixture()
  await flow.observe(tool())
  const first = flow.finish('completed')
  const duplicate = flow.finish('completed')
  const revalidateDisclosure = vi.fn().mockResolvedValue({ allowed: true, deniedUnitRefs: [] })
  complete({ enabled: true, items: [{ content: 'late fact', kind: 'fact', refs: ['atomic_unit:u'] }],
    revalidateDisclosure, recovery_ref: 'collection:original' })
  await Promise.all([first, duplicate])
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(host.load).toHaveBeenCalledTimes(1)
  expect(revalidateDisclosure).toHaveBeenCalledTimes(1)
  expect(ports.retain).toHaveBeenCalledTimes(1)
  expect(ports.retain).toHaveBeenCalledWith(expect.objectContaining({
    tenantId: 'tenant', pendingId: 'pending', recoveryRefs: ['collection:original'],
  }))
  expect(ports.settle).not.toHaveBeenCalled()
})

it('consumes already-ready authorized context without waiting and records actual use once', async () => {
  const { flow, host, complete } = fixture(); await flow.observe(tool())
  expect(host.load).toHaveBeenCalledTimes(1)
  expect(await flow.readyItems()).toBeNull()
  const items = [{ content: 'whole authorized fact', kind: 'fact', refs: ['atomic_unit:u'] }]
  const revalidate = vi.fn().mockResolvedValue(true); const recordDelivery = vi.fn().mockResolvedValue('receipt')
  complete({ enabled: true, items, revalidateDisclosure: revalidate, recordDelivery })
  expect(await host.load.mock.results[0].value).toMatchObject({ enabled: true, items })
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(await flow.readyItems()).toEqual(items)
  flow.notePromptItems(items)
  revalidate.mockResolvedValueOnce(false)
  expect(await flow.readyItems()).toEqual([])
  ports.generate.mockResolvedValueOnce({ stop_reason: 'stop', final_message: {}, final_text: '{"useful":false}' })
  await flow.finish('completed')
  expect(ports.generate).not.toHaveBeenCalled()
  expect(recordDelivery).toHaveBeenCalledTimes(1)
  expect(recordDelivery).toHaveBeenCalledWith(items)
  await flow.finish('completed')
  const events = vi.mocked(console.info).mock.calls.map(call => call[1])
  expect(events).toEqual([
    { event: 'started', phase: 'coordinator', reason: 'created', run_id: 'main-run', turn_id: 'turn', pending_id: null },
    { event: 'terminal', phase: 'finish', reason: 'consumed_in_main', run_id: 'main-run', turn_id: 'turn', pending_id: 'pending' },
  ])
  expect(console.warn).not.toHaveBeenCalled()
  expect(JSON.stringify(events)).not.toContain('whole authorized fact')
})

it('uses producer-resolved knowledge identity, never a related assertion subject', () => {
  const result = { result: { records: [{ subject_ref: 'contact:22222222-2222-4222-8222-222222222222' }],
    read_adapter_meta: { answerability: { resolution: { outcome: 'unambiguous', method: 'person_book', resolved_ref: ref } } } } }
  const call = { toolName: 'workspace_read', payload: { domain: 'knowledge', read_mode: 'object', object_type: 'contact', name: 'model name' }, failed: false, result }
  expect(selectedKnowledgeSubject(call)).toEqual({ objectType: 'contact', objectId: ref.slice(8) })
  result.result.read_adapter_meta.answerability.resolution.outcome = 'ambiguous'
  expect(selectedKnowledgeSubject(call)).toBeNull()
  expect(selectedKnowledgeSubject({ ...call, payload: { domain: 'knowledge', read_mode: 'object', object_type: 'contact', record_ref: ref } })).toEqual({ objectType: 'contact', objectId: ref.slice(8) })
  expect(selectedKnowledgeSubject({ ...call, result: { result: { records: result.result.records } } })).toBeNull()
})

it('does not start the host when current original-request access was revoked', async () => {
  const { flow, host } = fixture()
  ports.context.mockResolvedValueOnce(null)
  await flow.observe(tool())
  expect(host.load).not.toHaveBeenCalled()
  expect(ports.settle).toHaveBeenCalledWith(expect.objectContaining({ reason: 'request_unavailable' }))
})


it('distinguishes a legitimate usefulness skip from swallowed utility/cleanup errors without logging private content', async () => {
  const run = async (finalText: string) => {
    const f = fixture(); await f.flow.observe(tool())
    ports.generate.mockResolvedValueOnce({ stop_reason: 'stop', final_message: {}, final_text: finalText })
    f.complete({ enabled: true, items: [{ content: 'private fact' }], revalidateDisclosure: async () => true })
    await f.flow.finish('completed')
  }
  await run('{"useful":false}')
  expect(console.warn).not.toHaveBeenCalled()
  expect(console.info).toHaveBeenLastCalledWith('[Chat knowledge]', expect.objectContaining({ reason: 'no_useful_authorized_addition' }))
  await run('private malformed provider response')
  expect(console.warn).toHaveBeenCalledWith('[Chat knowledge]', expect.objectContaining({ phase: 'utility_response', reason: 'invalid_json' }))
  const f = fixture(); ports.resolve.mockRejectedValueOnce(new Error('private resolver error'))
  await f.flow.observe(tool()); await f.flow.finish('completed')
  expect(console.warn).toHaveBeenCalledWith('[Chat knowledge]', expect.objectContaining({ phase: 'start', reason: 'start_failed' }))
  expect(console.info).toHaveBeenLastCalledWith('[Chat knowledge]', expect.objectContaining({ reason: 'subject_or_start_unavailable' }))
  const g = fixture(); await g.flow.observe(tool())
  ports.settle.mockRejectedValueOnce(new Error('private DB error'))
  g.complete({ enabled: true, items: [], recordDelivery: async () => { throw new Error('private receipt error') } })
  await expect(g.flow.finish('completed')).resolves.toBeUndefined()
  expect(console.warn).toHaveBeenCalledWith('[Chat knowledge]', expect.objectContaining({ phase: 'receipt', reason: 'delivery_receipt_failed' }))
  expect(console.warn).toHaveBeenCalledWith('[Chat knowledge]', expect.objectContaining({ phase: 'cleanup', reason: 'settlement_failed' }))
  const logs = JSON.stringify([vi.mocked(console.info).mock.calls, vi.mocked(console.warn).mock.calls])
  expect(logs).not.toContain('private')
})

it('logs the actual append result while preserving the existing settlement reason and idempotence', async () => {
  const { flow, complete } = fixture(); await flow.observe(tool())
  ports.settle.mockResolvedValueOnce('delivered')
  complete({ enabled: true, items: [{ content: 'private knowledge' }], revalidateDisclosure: async () => true })
  await flow.finish('completed'); await flow.finish('completed')
  expect(ports.generate).toHaveBeenCalledTimes(1)
  expect(ports.settle).toHaveBeenCalledWith(expect.objectContaining({ content: 'model-written addition', reason: 'late_fence_refused' }))
  expect(ports.settle).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'no_useful_authorized_addition' }))
  expect(console.info).toHaveBeenLastCalledWith('[Chat knowledge]', expect.objectContaining({ event: 'terminal', reason: 'delivered' }))
  expect(vi.mocked(console.info).mock.calls).toHaveLength(2)
})

function mailDetailTool(id = '22222222-2222-4222-8222-222222222222') {
  const ref = 'email_message:' + id
  const record = { ref, message_id: id, body_preview: 'exact canonical body', body_source: 'body_clean_text',
    body_chars: 20, body_truncated: true, attachments: [], attachments_has_more: false }
  return { toolName: 'workspace_read', failed: false, payload: { domain: 'email', read_mode: 'detail', record_ref: ref },
    result: { result: { records: [record], provenance: { source_refs: [ref] }, read_adapter_meta: {
      query_shape: 'email.message_detail', disclosure_receipt: { message_ref: ref, source_revision: 'source',
        content_revision: 'content', attachment_graph_revision: 'attachments' } } } } }
}
describe('exact executed mail detail supplement', () => {
  it('accepts a partial cleaned-body detail without treating list/snippet/failed/guessed IDs as reads', () => {
    const tool = mailDetailTool()
    expect(executedMailDetail(tool)).not.toBeNull()
    expect(executedMailDetail({ ...tool, failed: true })).toBeNull()
    expect(executedMailDetail({ ...tool, payload: { ...tool.payload, read_mode: 'list' } })).toBeNull()
    expect(executedMailDetail({ ...tool, result: { result: { records: [] } } })).toBeNull()
    tool.result.result.records[0].body_source = 'snippet'
    expect(executedMailDetail(tool)).toBeNull()
  })
  it('retains the contact pre-read then loads every durable detail read after main completion using the existing pending marker', async () => {
    const { flow, host, complete } = fixture()
    const first = { enabled: true, items: [{ content: 'contact knowledge' }], revalidateDisclosure: async () => true, recordDelivery: vi.fn().mockResolvedValue(null) }
    const second = { enabled: true, items: [{ content: 'exact mail knowledge' }], revalidateDisclosure: async () => true, recordDelivery: vi.fn().mockResolvedValue(null) }
    await flow.observe(tool())
    complete(first)
    await flow.observe(mailDetailTool())
    await flow.observe(mailDetailTool('33333333-3333-4333-8333-333333333333'))
    host.load.mockResolvedValueOnce(second)
    // The real lifecycle refuses begin after completion; a second begin must not be attempted.
    ports.begin.mockResolvedValue(null)
    await flow.finish('completed')
    expect(ports.begin).toHaveBeenCalledTimes(1)
    expect(host.load).toHaveBeenCalledTimes(2)
    expect(host.load.mock.calls[1][0]).toMatchObject({ exact_mail_run_id: 'main-run',
      subject_refs: [{ object_ref_id: 'subject', selection_reason: 'selected_object' }], prompt_budget_chars: 10000 })
    expect(first.recordDelivery).toHaveBeenCalledTimes(1)
    expect(second.recordDelivery).toHaveBeenCalledTimes(1)
    expect(ports.generate).toHaveBeenCalledTimes(1)
  })
  it('keeps original receipt and settles when the post-main exact-mail reload fails', async () => {
    const { flow, complete } = fixture()
    const first = { enabled: true, items: [{ content: 'original' }], revalidateDisclosure: async () => true, recordDelivery: vi.fn().mockResolvedValue(null) }
    await flow.observe(tool()); complete(first); await flow.observe(mailDetailTool())
    ports.context.mockRejectedValueOnce(new Error('private context failure'))
    await expect(flow.finish('completed')).resolves.toBeUndefined()
    expect(first.recordDelivery).toHaveBeenCalledTimes(1)
    expect(ports.settle).toHaveBeenCalled()
  })
})


it.each([false, true])('separates knowledge coverage from new action-state evidence while preserving model usefulness (%s)', async useful => {
  const { flow, complete } = fixture()
  const persisted = 'The requested secondary email was added and verified on the contact.'
  ports.context.mockResolvedValue({ request: 'Add the supplied secondary email.', final: persisted, finalMessageId: 'final' })
  ports.generate.mockResolvedValue({ stop_reason: 'stop', final_message: {},
    final_text: JSON.stringify(useful ? { useful: true, content: 'New action-state evidence from a later authorized read.' } : { useful: false }) })
  await flow.observe(tool())
  const coverage = { kind: 'coverage', trust: 'system_derived', refs: [],
    content: JSON.stringify({ lineage: 'partial', preparation: 'retrying', units: 0 }) }
  const items = useful ? [coverage, { kind: 'fact', trust: 'source_derived', refs: ['contact:fictional'],
    content: 'A later authorized contact read reports that the secondary address was removed after the original answer.' }] : [coverage]
  complete({ enabled: true, items, revalidateDisclosure: async () => true })
  await flow.finish('completed')
  expect(ports.generate).toHaveBeenCalledTimes(1)
  const messages = ports.generate.mock.calls[0][0].messages
  expect(messages[0].content).toContain('Coverage, lineage and preparation metadata in later_authorized_knowledge describes only that knowledge retrieval.')
  expect(messages[0].content).toContain('It is not a write receipt or a current action-state readback')
  expect(messages[0].content).toContain('Revise an action-state claim only from explicit new action-state evidence and identify that evidence.')
  const evidence = JSON.parse(messages[1].content)
  expect(evidence.persisted_main_answer).toBe(persisted)
  expect(evidence.later_authorized_knowledge.items).toEqual(items)
  if (useful) expect(ports.settle).toHaveBeenCalledWith(expect.objectContaining({
    content: 'New action-state evidence from a later authorized read.', expectedFinalMessageId: 'final',
  }))
  else expect(ports.settle.mock.calls.some(([call]) => Object.hasOwn(call, 'content'))).toBe(false)
})
