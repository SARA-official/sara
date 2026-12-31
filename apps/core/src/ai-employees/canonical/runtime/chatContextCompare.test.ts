import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import * as memory from '../sources/chat/ChatMemoryRuleContext'
import { KnowledgeAtomicReadGateway } from '../../../services/read-adapters/KnowledgeAtomicReadGateway'
import { readComparisonSnapshot } from './chatComparisonSnapshotReader'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { captureComparison, comparisonReads, runComparison } from './chatContextCompare'
import { renderChatMemoryForModel } from '../sources/chat/chatMemoryModelView'

import * as sessions from '../../../db/repositories/agentSession'
import * as database from '../../../config/database'
import * as gateway from './serverEnvelopeNeutralization'
import * as dispatch from './tool-execution/canonicalToolDispatch'
import * as profiles from '../../../ai-runtime/gateway/adapterFeatureFlags'
import * as services from '../../../services/AIService'
import { AIModelRuntimeResolver } from '../../../services/AIModelRuntimeResolver'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { runWithChatTurnSnapshot } from '../../../services/chat/ChatTurnSnapshot'
import { CHAT_RUNTIME_CONTRACT } from '../sharedVoice'

describe('chat context comparisons', () => {
  it('only exposes authorized reads, excluding send, delivery, write and generic dispatch', () => {
    const tools = ['workspace_read', 'email_send', 'memory_commit', 'task_create', 'chat_message_create',
      'knowledge_remember', 'knowledge_correct', 'artifact_create', 'email_draft_create', 'my_topics',
      'execute', 'unknown'].map(name => ({ name, inputSchema: {}, description: name }))
    expect(comparisonReads(tools).map(tool => tool.name)).toEqual(['workspace_read'])
    expect(comparisonReads(tools.slice(1))).toEqual([])
  })

  it('replaces knowledge without losing the rule guidance or leaking old questions', () => {
    const memory = { mode: 'snapshot', rule_authorities: true, items: [
      { part: 'open_questions', ref: 'a', line: 'previous question' },
      { part: 'facts', ref: 'b', line: 'legacy fact' },
    ], question_package: { markdown: '# Could match\n\nCurrent match' } }
    const text = renderChatMemoryForModel(JSON.stringify(memory) + '\n{}', { handles: true })
    expect(text).toContain('Fixed Owner rules')
    expect(text).toContain('Current match')
    expect(text).not.toMatch(/previous question|legacy fact/u)
  })
})

afterEach(() => { vi.restoreAllMocks() })

const version = '11111111-1111-4111-8111-111111111111'
const ref = 'atomic_unit:' + version
const actor = { tenantId: 'tenant', userId: 'owner' }
const tool = { id: 'read', name: 'workspace_read', arguments: {
  domain: 'knowledge', read_mode: 'detail', answer_contract: 'fact', record_ref: ref,
} }

function fixture() {
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
    createIntrospector: connection => new PostgresIntrospector(connection), createQueryCompiler: () => new PostgresQueryCompiler() } })
  vi.spyOn(database, 'getDatabase').mockReturnValue(db)
  vi.spyOn(sessions, 'agentSessionScope').mockReturnValue({} as never)
  const insert = vi.spyOn(sessions, 'loopLifecycleInsertRun').mockResolvedValue(undefined as never)
  const finish = vi.spyOn(sessions, 'finishRunForSessionService').mockResolvedValue(undefined as never)
  vi.spyOn(profiles, 'rebindResolvedProfileToModel').mockReturnValue({ capability: { provider: 'tokenplan' } } as never)
  vi.spyOn(AIModelRuntimeResolver.prototype, 'resolveCredentialForModel').mockResolvedValue({ provider_name: 'tokenplan' } as never)
  vi.spyOn(services, 'createAIService').mockReturnValue({} as never)
  const execute = vi.spyOn(dispatch, 'dispatchCanonicalNativeTool').mockRejectedValue(new Error('unexpected dispatch'))
  const message = { role: 'user' as const, content: 'visible', __sara_server_envelope_view: { provenance: 'runtime_context' } }
  const tools = ['workspace_read', 'chat_message_create'].map(name => ({ name, description: name, inputSchema: {} }))
  const input = runWithDatabaseTenantContext({ tenantId: 'tenant', userId: 'owner' }, () =>
    runWithChatTurnSnapshot({ tenantId: 'tenant', turnId: 'turn', threadId: 'thread', sessionId: 'session',
      knowledge: { params: { context_mode: 'package_dynamic', context_package_version: 'v1',
        knowledge_context_tokens: 1, knowledge_context_tokens_method: 'chars_div3' },
        compare: { visible: 'visible', legacy: 'legacy', package_top10: 'top10', top10Markdown: 'top10', selected: [version], shown: [version] } },
    }, () => {
      const result = captureComparison({ run: { id: 'parent', session_id: 'session' }, session: { id: 'session' },
        context: { chat_turn_id: 'turn' }, messages: [], messageCompactionMetadata: new WeakMap() } as never, {
        messages: [message], systemPrompt: CHAT_RUNTIME_CONTRACT, tools,
        runtimeContext: { tenant_id: 'tenant', user_id: 'owner', thread_id: 'thread', agent_id: 'agent',
          runtime_key: 'chat', lane: 'chat', trace_id: 'parent' },
      }, tools, null, {} as never)
      message.content = 'next visible step'
      tools.length = 0
      return result
    }))
  return { db, input: input!, insert, finish, execute }
}

it('captures without a model call and runs alternatives serially without executing forbidden sends', async () => {
  const { input, insert, finish, execute } = fixture()
  let release!: () => void
  const slow = new Promise<void>(resolve => { release = resolve })
  const model = vi.spyOn(gateway, 'dispatchNeutralizedServerEnvelopes').mockImplementation(async (_, __, ___, request) => {
    if (request.messages[0]?.content === 'legacy') {
      await slow
      throw new Error('provider timeout')
    }
    return { provider: 'openai', content: '', toolCalls: [{ id: 'send', name: 'chat_message_create', arguments: {} }] }
  })
  expect(insert).not.toHaveBeenCalled()
  const pending = runComparison(input, 'legacy')
  try {
    await vi.waitFor(() => expect(model).toHaveBeenCalledTimes(1))
    expect(finish).not.toHaveBeenCalled()
  } finally { release() }
  await pending
  await runComparison(input, 'package_top10')
  expect(finish.mock.calls.map(call => call[3].stop_reason)).toEqual(['COMPARE_TIMEOUT', 'COMPARE_UNOFFERED_CALL'])
  expect(model).toHaveBeenCalledTimes(2)
  for (const [, , , request] of model.mock.calls) {
    expect(request.tools.map(tool => tool.name)).toEqual(['workspace_read'])
    expect(request.systemPrompt).toContain('plain text')
    expect(request.systemPrompt).not.toContain('chat_message_create')
  }
  expect(execute).not.toHaveBeenCalled()
})

it.each([true, false])('checks access before reading and returns only the captured version (allowed=%s)', async allowed => {
  const { db, input, finish, execute } = fixture()
  vi.spyOn(memory, 'withChatMemoryReadSnapshot').mockImplementation((connection, work) => work(connection))
  vi.spyOn(memory, 'readChatMemoryReceiver').mockResolvedValue('owner')
  db.getExecutor().executeQuery = async () => ({ rows: allowed ? [{ id: version }] : [] }) as never
  const payload = vi.spyOn(KnowledgeAtomicReadGateway.prototype, 'readUnitVersions')
    .mockResolvedValueOnce({ records: [{ ref, lifecycle_notice: true, status: 'superseded' }] } as never)
    .mockResolvedValueOnce({ records: [{ ref, source_state: 'active', value: 'original fact',
      current: { value: 'later change' }, history: [{ value: 'new note' }] }] } as never)
  const model = vi.spyOn(gateway, 'dispatchNeutralizedServerEnvelopes')
    .mockResolvedValueOnce({ provider: 'openai', content: '', toolCalls: [tool] })
    .mockResolvedValueOnce({ provider: 'openai', content: 'Plain answer', toolCalls: [] })
  await runWithDatabaseTenantContext(actor, () => runComparison(input, 'legacy'))
  expect(execute).not.toHaveBeenCalled()
  expect(finish.mock.calls[0]?.[3].stop_reason).toBe(allowed ? 'comparison_completed' : 'COMPARE_ACCESS_REVOKED')
  if (!allowed) {
    expect(payload).not.toHaveBeenCalled()
    expect(model).toHaveBeenCalledTimes(1)
    return
  }
  expect(payload).toHaveBeenLastCalledWith(expect.objectContaining({ unitRefs: [ref], includeHistory: true }))
  expect(model).toHaveBeenCalledTimes(2)
  const transcript = JSON.stringify(model.mock.calls[1]![3].messages)
  expect(transcript).toContain('original fact')
  expect(transcript).not.toMatch(/later change|new note|next visible step/)
})

it('continues the arm with an explicit error for a page outside the frozen snapshot', async () => {
  const { input, finish, execute } = fixture()
  const next = { ...tool, arguments: { domain: 'knowledge', read_mode: 'about_me', answer_contract: 'list', page: 'next' } }
  const model = vi.spyOn(gateway, 'dispatchNeutralizedServerEnvelopes')
    .mockResolvedValueOnce({ provider: 'openai', content: '', toolCalls: [next] })
    .mockResolvedValueOnce({ provider: 'openai', content: 'No further page available.', toolCalls: [] })

  await runWithDatabaseTenantContext(actor, () => runComparison(input, 'legacy'))

  expect(execute).not.toHaveBeenCalled()
  expect(model).toHaveBeenCalledTimes(2)
  const batch = JSON.parse(model.mock.calls[1]![3].messages.at(-1)!.content)
  expect(batch.tool_results).toMatchObject([{ tool_use_id: next.id, status: 'error' }])
  expect(JSON.parse(batch.tool_results[0].result)).toEqual({
    status: 'unavailable', code: 'COMPARE_HISTORICAL_READ_UNAVAILABLE', reason: 'not in the frozen comparison snapshot',
  })
  expect(finish.mock.calls[0]?.[3]).toMatchObject({
    stop_reason: 'comparison_completed',
    tool_scope_snapshot_json: { historical_reads: 0, historical_reads_unavailable: 1, read_consistency: 'historical_read_partial' },
  })
})

it('rejects foreign scopes, later references and unoffered tools before accessing any payload', async () => {
  const { db, input } = fixture()
  const scope = input.sources.scope
  const open = vi.spyOn(memory, 'withChatMemoryReadSnapshot')
  await runWithDatabaseTenantContext(actor, async () => {
    for (const foreign of [{ tenantId: 'other' }, { userId: 'other' }, { threadId: 'other' }])
      await expect(readComparisonSnapshot(db, { ...scope, ...foreign }, input.sources, [tool.name], tool))
        .rejects.toThrow('COMPARE_ACCESS_REVOKED')
    await expect(readComparisonSnapshot(db, scope, input.sources, [], tool)).rejects.toThrow('COMPARE_UNOFFERED_CALL')
    await expect(readComparisonSnapshot(db, scope, input.sources, [tool.name], { ...tool, arguments: {
      ...tool.arguments, record_ref: ref.replace('11111111', '22222222') } })).rejects.toThrow('COMPARE_HISTORICAL_READ_UNAVAILABLE')
  })
  expect(open).not.toHaveBeenCalled()
})
