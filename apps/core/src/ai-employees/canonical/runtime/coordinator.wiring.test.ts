// What arrives at a tool when a whole chat turn runs. coordinator.test.ts replaces the broker and the operations; here
// both are real, because everything lost on 22.12.2026 was lost between them: the parts and their tests stayed green,
// only nobody passed them on. Replaced are the model, the database and the tools themselves.
import { beforeEach, expect, it, vi } from 'vitest'

type Seen = { toolName: string; payload: Record<string, unknown>; runtime: Record<string, any> }
const ports = vi.hoisted(() => ({
  ask: vi.fn(), tool: vi.fn(), scope: vi.fn(), stopped: false, failure: undefined as unknown,
}))
const key = { tenantId: 'tenant', agentId: 'agent', actorId: 'actor', threadId: 'thread', messageId: 'message', turnId: 'turn', sessionId: 'session' }

vi.mock('../../../config/database', async original => ({ ...await original<object>(), getDatabase: () => ({}) }))
vi.mock('../start/prepareChatStart', async () => {
  const { runWithChatTurnSnapshot } = await import('../../../services/chat/ChatTurnSnapshot')
  const schema = { type: 'object', properties: {} }
  const availableTools = ['workspace_read', 'get_my_capabilities', 'connected_system_operations_list', 'calculate', 'routine_set_state', 'company_create']
  return {
    withChatStartScope: (_: unknown, run: () => unknown) => runWithChatTurnSnapshot(
      { tenantId: 'tenant', threadId: 'thread', sessionId: 'session', turnId: 'turn' }, run as () => Promise<unknown>),
    prepareChatStart: async () => ({ key, system: '', input: { userText: 'Hi' }, source: { sentAt: '2026-12-29T18:00:00Z' },
      wireTools: ['execute', 'workspace_read', 'get_my_capabilities', 'chat_message_create', 'web_browse', 'web_page_read', 'connected_system_read', 'knowledge_correct', 'task_status_move'].map(name => ({ name, description: '', inputSchema: schema })),
      authorizedTools: availableTools.map(name => ({ name, description: '', inputSchema: schema })), availableTools, originals: [], revalidate: async () => {}, foreignRuleChanges: 0 }),
  }
})
vi.mock('../session', () => ({ openChatRun: async () => ({
  runId: 'run', run: { id: 'run', tenant_id: 'tenant', tool_scope_hash: 'first', tool_scope_snapshot_json: { model_requested_native_schema_names: ['workspace_read', 'get_my_capabilities'] } },
  sessionId: 'session', sessionVersion: 1, leaseOwner: 'worker', leaseGeneration: 1, capabilityGraphSnapshotId: null, input: {},
  signal: new AbortController().signal, assertActive: async () => { if (ports.stopped) throw new Error('STOPPED') }, close: () => {},
  fail: async (error: Error) => { ports.failure = error; return { status: 'failed', error: error.message } },
  complete: async (text: string, options: { beforeCommit: () => Promise<void> }) => {
    await options.beforeCommit(); return { status: 'completed', text }
  },
}) }))
vi.mock('../round/dispatch', () => ({ createDispatch: () => ({ messages: [], saveMemory: async () => {}, keepRequest: async () => {}, dropRequest: async () => {}, ask: ports.ask, thinkingText: async () => null, linesStored: async () => {},
  quotes: { capture: (_: unknown, build: (quotes: undefined) => unknown) => build(undefined) } }) }))
vi.mock('../round/model', () => ({ bindChatModel: async () => ({ modelId: 'm' }), answerIdentity: () => null }))
vi.mock('../round/workspacePin', () => ({ prepareWorkspacePin: async () => {} }))
vi.mock('../../../toolbroker/ToolBrokerSessionService', async original => ({ ...await original<object>(),
  ToolBrokerSessionService: class { startOrReuse = async () => ({ session: { id: 'broker-session' } }) } }))
vi.mock('../tools/executor/capabilityTools', async original => ({ ...await original<object>(), resolveCatalogOperationHandles: async () => new Map() }))
vi.mock('../../../onboarding/onboardingChatRuntime', async original => ({ ...await original<object>(), checkOnboardingToolCall: async () => null }))
vi.mock('./runTerminalGuards', async original => ({ ...await original<object>(), writeRunToolScopeSnapshot: ports.scope }))
vi.mock('./stepRecovery', async original => ({ ...await original<object>(),
  beginStepRecord: async (step: { toolCallId: string }) => 'step-' + step.toolCallId, settleStepRecord: async () => {} }))
vi.mock('../sdk/sdkHost', async original => ({ ...await original<object>(),
  bindDirectReadEvidence: () => undefined, assertTurnEvidenceCurrent: async () => new Map(),
  // The real one asks the database for the member first and hands on the same request.
  dispatchDirectRead: (_: unknown, input: unknown, __: unknown, dispatch: (request: unknown) => unknown) => dispatch(input) }))
vi.mock('../tools/executor', async original => ({ ...await original<object>(), executeCanonicalAgentTool: ports.tool }))

import { cachedQueryEmbedding, rememberQueryEmbedding } from '../../../services/prepared-work/queryEmbeddingReuse'
import { runCanonicalTurn } from './coordinator'

const run = () => runCanonicalTurn({} as never) as Promise<{ status: string }>
/** A turn that has to end well. Otherwise the real reason, not a status, is what the test shows. */
async function completed() {
  const result = await run()
  if (result.status !== 'completed') throw ports.failure
}
const read = (id: string) => ({ id, name: 'workspace_read', arguments: { domain: 'email', read_mode: 'list', answer_contract: 'list' } })
const lookup = { id: 'lookup', name: 'get_my_capabilities', arguments: { query: 'browser' } }
const move = { task_ids: ['11111111-1111-4111-8111-111111111111'], status: 'done' }
const answer = { content: 'Answer', toolCalls: [] }
const seen = () => ports.tool.mock.calls.map(call => call[0] as Seen)
const vector = { vector: [1], dimensions: 1, tokenCount: 1, provider: 'p', model: 'm' }

beforeEach(() => {
  ports.failure = undefined
  ports.stopped = false
  ports.scope.mockReset().mockResolvedValue(true)
  ports.ask.mockReset()
  ports.tool.mockReset().mockResolvedValue(JSON.stringify({ status: 'success' }))
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

it('gives two reads and a lookup of one response everything of the fast way, at the same time', async () => {
  let open = 0, most = 0
  ports.tool.mockImplementation(async () => {
    most = Math.max(most, ++open)
    await new Promise(resolve => setTimeout(resolve, 20))
    open--
    return JSON.stringify({ status: 'success' })
  })
  ports.ask.mockResolvedValueOnce({ content: '', toolCalls: [read('one'), lookup, read('two')] }).mockResolvedValue(answer)
  await completed()
  // From here on the run counts as stopped. Every tool has to be able to ask.
  ports.stopped = true
  expect(seen().map(request => request.toolName).sort()).toEqual(['get_my_capabilities', 'workspace_read', 'workspace_read'])
  expect(most).toBe(3)
  const [first] = seen()
  for (const { runtime } of seen()) {
    // One owner per turn. The type demands the field, this demands that it is the same one and knows the run:
    // without that every read asks the database for the row this turn wrote itself.
    expect(runtime.toolBrokerRunConstants).toBe(first!.runtime.toolBrokerRunConstants)
    expect(runtime.toolBrokerRunConstants.factsOf('tenant', 'run')).toMatchObject({ id: 'run', tool_scope_hash: 'first' })
    await expect(runtime.throwIfStopped()).rejects.toThrow('STOPPED')
    expect(runtime).toMatchObject({ runId: 'run', stepId: 'step-' + runtime.toolCallId, runLeaseOwner: 'worker', readSurface: 'chat' })
  }
})

it('runs three different reading tools at once, the change after them and the next read after the change', async () => {
  const log: string[] = []
  ports.tool.mockImplementation(async (request: Seen) => {
    log.push('+' + request.toolName)
    await new Promise(resolve => setTimeout(resolve, 20))
    log.push('-' + request.toolName)
    return JSON.stringify({ status: 'success' })
  })
  const call = (name: string, args = {}) => ({ id: name, name, arguments: args })
  ports.ask.mockResolvedValueOnce({ content: '', toolCalls: [read('workspace_read'), call('web_browse', { url: 'https://example.com' }),
    call('connected_system_read'), call('task_status_move'), lookup] }).mockResolvedValue(answer)
  await completed()
  const reads = ['connected_system_read', 'web_browse', 'workspace_read']
  expect(log.slice(0, 3).sort()).toEqual(reads.map(name => '+' + name))
  expect(log.slice(3, 6).sort()).toEqual(reads.map(name => '-' + name))
  expect(log.slice(6)).toEqual(['+task_status_move', '-task_status_move', '+get_my_capabilities', '-get_my_capabilities'])
})

it('loads only the exact authorized calls, including a direct name missing from the wire, under the same lease', async () => {
  const operation = { operation: 'arithmetic', expression: '2+2' }
  ports.ask.mockResolvedValueOnce({ content: '', toolCalls: [
    { id: 'one', name: 'connected_system_operations_list', arguments: {} },
    { id: 'two', name: 'execute', arguments: { operation: 'calculate', arguments: operation } },
    { id: 'three', name: 'execute', arguments: { operation: 'email_draft_create', arguments: {} } },
    { id: 'four', name: 'company_create', arguments: {} },
    { id: 'five', name: 'routine_set_state', arguments: {} },
    { id: 'six', name: 'unknown', arguments: {} },
  ] }).mockResolvedValue(answer)
  await completed()
  expect(seen().map(r => r.toolName).sort()).toEqual(['calculate', 'connected_system_operations_list'])
  expect(seen().find(r => r.toolName === 'calculate')?.payload).toEqual(operation)
  expect(ports.scope).toHaveBeenLastCalledWith(expect.objectContaining({
    leaseFence: { owner: 'worker', generation: 1 }, sessionId: 'session', runId: 'run', tenantId: 'tenant',
    toolScopeSnapshot: { model_requested_native_schema_names: ['calculate', 'connected_system_operations_list', 'get_my_capabilities', 'workspace_read'] },
  }))
})

it('takes a screenshot before the read that follows it, not beside it', async () => {
  const log: string[] = []
  ports.tool.mockImplementation(async (request: Seen) => {
    log.push('+' + request.toolName)
    await new Promise(resolve => setTimeout(resolve, 20))
    log.push('-' + request.toolName)
    return JSON.stringify({ status: 'success' })
  })
  ports.ask.mockResolvedValueOnce({ content: '', toolCalls: [
    { id: 'shot', name: 'web_browse', arguments: { url: 'https://example.com', operation: 'screenshot' } }, read('files')] }).mockResolvedValue(answer)
  await completed()
  expect(log).toEqual(['+web_browse', '-web_browse', '+workspace_read', '-workspace_read'])
})

it('keeps the vector of a question over all rounds of a turn, and not into the next one', async () => {
  const found: unknown[] = []
  ports.tool.mockImplementation(async () => {
    found.push(cachedQueryEmbedding('question'))
    rememberQueryEmbedding('question', vector)
    return JSON.stringify({ status: 'success' })
  })
  ports.ask.mockResolvedValueOnce({ content: '', toolCalls: [read('one')] })
    .mockResolvedValueOnce({ content: '', toolCalls: [read('two')] }).mockResolvedValue(answer)
  await completed()
  ports.ask.mockReset().mockResolvedValueOnce({ content: '', toolCalls: [read('three')] }).mockResolvedValue(answer)
  await completed()
  expect(found).toEqual([undefined, vector, undefined])
})

it('repairs broken JSON with one possible reading and asks the model about any other', async () => {
  const broken = (id: string, rawArgumentsText: string) => ({ id, name: 'workspace_read', arguments: {}, rawArgumentsText,
    validationError: { code: 'TOOL_ARGUMENTS_INVALID_JSON', message: 'broken' } })
  ports.ask.mockResolvedValueOnce({ content: '', toolCalls: [
    broken('fixed', '{"domain":"email","read_mode":"list","answer_contract":"list",}'), broken('open', '{"domain":') ] }).mockResolvedValue(answer)
  await completed()
  expect(seen().map(request => request.runtime.toolCallId)).toEqual(['fixed'])
  expect(seen()[0]!.payload).toMatchObject({ domain: 'email', read_mode: 'list' })
})

it.each([[1, 0], [0, 1]])('does not run a change whose text stops %i character early, %i runs', async (missing, runs) => {
  ports.ask.mockResolvedValueOnce({ content: '', toolCalls: [{ id: 'cut', name: 'task_status_move', arguments: {},
    rawArgumentsText: missing ? JSON.stringify(move).slice(0, -1) : JSON.stringify(move).replace(/}$/, ',}'), validationError: { code: 'TOOL_ARGUMENTS_INVALID_JSON', message: 'broken' } }] }).mockResolvedValue(answer)
  await completed()
  expect(ports.tool).toHaveBeenCalledTimes(runs)
})

it.each([
  ['web_browse', { url: 'https://example.com' }, true], ['web_page_read', { url: 'https://example.com' }, true],
  ['connected_system_read', {}, true], ['workspace_read', read('x').arguments, true], ['knowledge_correct', {}, false],
])('after %s the run %j counts as having read text of others: %s', async (name, args, foreign) => {
  ports.ask.mockResolvedValueOnce({ content: '', toolCalls: [{ id: 'one', name, arguments: args }],
    servedRuntime: { provider: 'p', model: 'm', promptVersion: 'v' } }).mockResolvedValue(answer)
  await completed()
  // The writer of a note without the user's words asks exactly this before it saves.
  await expect(seen()[0]!.runtime.knowledgeWriteContext.readRunSafety()).resolves.toEqual({ runId: 'run', foreignContentRead: foreign })
})

it('reports a failed schema write and keeps later loads on the last persisted snapshot', async () => {
  const { createChatBroker } = await import('../round/broker')
  const { withChatStartScope, prepareChatStart } = await import('../start/prepareChatStart')
  const { openChatRun } = await import('../session')
  const input = {} as never
  await withChatStartScope(input, async () => {
    const start = await prepareChatStart({} as never, input)
    const active = await openChatRun({} as never)
    if (active.inactive) throw new Error('Inactive fixture')
    const broker = createChatBroker(start, active)
    ports.scope.mockRejectedValueOnce(new Error('write failed'))
    const first = broker.loadSchema('calculate')
    const second = broker.loadSchema('connected_system_operations_list')
    await expect(first).rejects.toThrow('write failed')
    await second
    expect(ports.scope).toHaveBeenLastCalledWith(expect.objectContaining({
      toolScopeSnapshot: { model_requested_native_schema_names: ['connected_system_operations_list', 'get_my_capabilities', 'workspace_read'] },
    }))
    await broker.loadSchema('calculate')
    expect(ports.scope).toHaveBeenCalledTimes(3)
  })
})

it('delivers only a valid complete reply inside arguments', async () => {
  const wrapped = { content: 'Full reply', details: 'Exact detail' }
  ports.ask.mockResolvedValueOnce({ content: '', toolCalls: [
    { name: 'chat_message_create', id: 'answer', arguments: { arguments: JSON.stringify(wrapped) } },
  ] }).mockResolvedValue(answer)
  expect(await run()).toMatchObject({ status: 'completed', text: wrapped.content })
  expect(ports.ask).toHaveBeenCalledTimes(1)
})
