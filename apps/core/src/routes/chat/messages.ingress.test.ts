import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'

const state = vi.hoisted(() => ({ execute: vi.fn(), thread: vi.fn(), admission: vi.fn(),
  authTenantId: null as string | null, authUserId: null as string | null,
  platformAdmin: false, resolveSettings: vi.fn(), readTurnSettings: vi.fn(), createTurn: vi.fn(), dispatch: vi.fn(), feedback: vi.fn(), start: vi.fn(), db: null as any }))
vi.mock('../../coreengine', () => ({ coreEngine: { execute: state.execute } }))
vi.mock('../../config/database-runtime', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config/database-runtime')>(),
  getDatabase: () => state.db,
}))
vi.mock('../../ai-employees/registry', () => ({ getDefaultNewChatAgentLoopVersionId: () => 'canonical' }))
vi.mock('../../middleware/auth', () => ({ isTenantAdmin: () => false, isPlatformAdmin: () => state.platformAdmin,
  requireAuth: async (request: any) => { request.tenantId = state.authTenantId ?? tenantId;
    request.user = { id: state.authUserId ?? userId, tenant_role: 'admin' } } }))
vi.mock('../../middleware/request-context', () => ({ getRequestActorContext: () => ({ traceId: 'ingress-test' }) }))
vi.mock('../../services/ChatService', async (importOriginal) => {
  const { CHAT_MESSAGE_PAGE_MAX_LIMIT } = await importOriginal<typeof import('../../services/ChatService')>()
  return { CHAT_MESSAGE_PAGE_MAX_LIMIT, chatService: { getThreadById: state.thread } }
})
vi.mock('../../services/chat/ChatAdmissionService', async (original) => ({ ...await original<object>(),
  chatAdmissionService: { preflight: state.admission } }))
vi.mock('../../services/chat/ChatTurnLifecycleService', () => ({ chatTurnLifecycleService: {
  createOrGet: state.createTurn, dispatchNext: state.dispatch, runTurnFeedback: state.feedback,
} }))
vi.mock('../../services/chat/DemoRequestChatExecutor', () => ({ demoRequestChatExecutor: { start: state.start } }))
vi.mock('../../services/CompanionContextNotice', () => ({ CompanionContextNotice: class {
  async appendPendingHandoffs() { return { written: false } }
} }))
vi.mock('./chatEnginePresets', () => ({ resolveChatSettings: state.resolveSettings, readChatEnginePresetSelection: vi.fn() }))
vi.mock('../../ai-runtime/profiles/chatThreadThinking', async original => ({ ...await original<object>(),
  readChatTurnSettings: state.readTurnSettings }))

// These belong to other route handlers and must not start their runtime import graphs here.
vi.mock('../../services/EvidenceResearchRunService', () => ({ evidenceResearchRunService: {} }))
vi.mock('../../workplanner/WorkPlannerBrokerCancellationService', () => ({ cancelWorkPlannerRunsForBrokerRun: vi.fn() }))
vi.mock('../../toolbroker/ToolBrokerRunService', () => ({ ToolBrokerRunService: class {} }))
vi.mock('../../toolbroker/ToolBrokerSessionService', () => ({ ToolBrokerSessionService: class {} }))
vi.mock('../../toolbroker/BrokerRunAbortRegistry', () => ({ toolBrokerRunAbortRegistry: {} }))

import { OperationError } from '../../utils/errors'
import { messageRoutes } from './messages'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const threadId = '33333333-3333-4333-8333-333333333333'
const agentId = '44444444-4444-4444-8444-444444444444'
const message = { id: '55555555-5555-4555-8555-555555555555', thread_id: threadId,
  role: 'user', content: 'Was weißt du über mich?', created_at: new Date() }
const result = () => ({ data: [{ type: 'chat.message.create.result', message }] })
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.clearAllMocks()
  state.resolveSettings.mockReset().mockResolvedValue(null)
  state.readTurnSettings.mockReset().mockResolvedValue(null)
  state.platformAdmin = false
  state.authTenantId = null
  state.authUserId = null
  state.thread.mockResolvedValue({ id: threadId, tenant_id: tenantId, owner_user_id: userId, assigned_agent_id: agentId,
    agent_loop_version: 'canonical' })
  state.admission.mockResolvedValue({ agentId })
  state.createTurn.mockResolvedValue({ id: 'turn', status: 'queued' })
  state.feedback.mockReset().mockResolvedValue({ kind: 'skip', research_requested: false, comparison_requested: false })
  state.dispatch.mockResolvedValue({ turnId: 'turn' })
  state.execute.mockResolvedValue(result())
  state.db = { selectFrom: (table: string) => { const q: any = { executeTakeFirst: async () =>
      table === 'agent_session' ? { id: 'session', status: 'active' } : undefined }
    for (const key of ['selectAll', 'select', 'innerJoin', 'where', 'orderBy', 'limit']) q[key] = () => q
    return q } }
})

async function request(
  run: (pending: Promise<any>) => Promise<void>,
  payload: Record<string, unknown> = { content: message.content },
  headers?: Record<string, string>,
  logLines?: string[],
) {
  const app = Fastify({
    logger: logLines ? { stream: { write: (line: string) => { logLines.push(line) } } } : false,
  })
  await app.register(messageRoutes, { prefix: '/api/chat' })
  try {
    await runWithDatabaseTenantContext({ tenantId: state.authTenantId ?? tenantId,
      userId: state.authUserId ?? userId, tenantRole: 'admin' }, () =>
        run(app.inject({ method: 'POST', url: `/api/chat/threads/${threadId}/messages`,
          payload, headers }).then(response => response)))
  } finally { await app.close() }
}

describe('committed user-message ingress before synchronous arrival', () => {
  it('logs each header-key POST once with its host and commit or replay result', async () => {
    state.execute.mockImplementationOnce(async (_command, context) => {
      context.onCommittedChatUserMessage(message)
      return result()
    })
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const headers = { host: 'demo.hosted-sara.example', 'idempotency-key': 'ingress-key-example' }
    const payload = { content: message.content }
    const accept = async (pending: Promise<any>) => {
      const response = await pending
      expect(response.statusCode, response.body).toBe(201)
      expect(response.json().id).toBe(message.id)
    }
    try {
      await request(accept, payload, headers)
      await request(accept, payload, headers)

      expect(state.execute).toHaveBeenCalledTimes(2)
      const [[firstCommand], [replayedCommand]] = state.execute.mock.calls
      expect(firstCommand.idempotency_key).toContain(headers['idempotency-key'])
      expect(replayedCommand.idempotency_key).toBe(firstCommand.idempotency_key)
      const ingress = log.mock.calls.filter(([event]) => event === '[Chat message ingress]')
      expect(ingress.map(([, fields]) => JSON.parse(fields))).toEqual([false, true].map(replay => ({
        tenant_id: tenantId,
        thread_id: threadId,
        message_id: message.id,
        host: headers.host,
        key_source: 'header',
        replay,
        content_chars: message.content.length,
      })))
    } finally {
      log.mockRestore()
    }
  })

  it('dispatches while arrival is pending, awaits the CoreEngine tail and acknowledges before Utility settles', async () => {
    const arrival = deferred<any>(), feedback = deferred<any>(), dispatched = deferred<void>(), started = deferred<void>()
    state.feedback.mockReturnValue(feedback.promise)
    state.start.mockImplementation(() => { started.resolve() })
    state.execute.mockImplementation((_command, context) => {
      context.onCommittedChatUserMessage(message)
      return arrival.promise
    })
    state.dispatch.mockImplementation(async () => {
      expect(state.feedback).toHaveBeenCalledWith({ id: 'turn', status: 'queued' }, {
        runtimeTimings: expect.objectContaining({
          'core.ingress.origin_unix_ms': expect.any(Number),
          'core.ingress.turn_committed_offset_ms': expect.any(Number),
        }),
      })
      dispatched.resolve(); return { turnId: 'turn' }
    })
    await request(async (pending) => {
      let returned = false; pending.then(() => { returned = true })
      await Promise.all([dispatched.promise, started.promise])
      expect(state.createTurn).toHaveBeenCalledWith(expect.objectContaining({ userMessageId: message.id }))
      const timings = state.feedback.mock.calls[0][1].runtimeTimings
      expect(timings['core.ingress.message_commit_ready_source']).toBe(1)
      expect(timings['core.ingress.message_wait_resumed_unix_ms']).toBeGreaterThanOrEqual(timings['core.ingress.message_commit_signal_unix_ms'])
      expect(timings['core.ingress.message_commit_resume_ms']).toBeGreaterThanOrEqual(0)
      expect(timings).not.toHaveProperty('core.ingress.command_result_unix_ms')
      expect(state.start).toHaveBeenCalledOnce()
      expect(returned).toBe(false)
      arrival.resolve(result())
      await new Promise<void>(resolve => setImmediate(resolve))
      expect((await pending).statusCode).toBe(201) // The durable turn owns the still-pending Utility.
      feedback.resolve({ kind: 'skip', research_requested: false, comparison_requested: false })
    })
  })

  it('measures a held commit signal and its resume before the unchanged command tail settles', async () => {
    const tail = deferred<any>(), entered = deferred<any>(), dispatched = deferred<void>()
    state.execute.mockImplementation((_command, context) => { entered.resolve(context); return tail.promise })
    state.dispatch.mockImplementation(async () => { dispatched.resolve(); return { turnId: 'turn' } })
    await request(async pending => {
      const context = await entered.promise
      expect(state.createTurn).not.toHaveBeenCalled()
      context.onCommittedChatUserMessage(message)
      await dispatched.promise
      const timings = state.feedback.mock.calls[0][1].runtimeTimings
      expect(timings['core.ingress.message_commit_ready_source']).toBe(1)
      expect(timings['core.ingress.message_wait_entered_unix_ms']).toBeLessThanOrEqual(
        timings['core.ingress.message_commit_signal_unix_ms'])
      expect(timings['core.ingress.message_wait_resumed_unix_ms']).toBeGreaterThanOrEqual(
        timings['core.ingress.message_commit_signal_unix_ms'])
      expect(timings['core.ingress.message_commit_resume_ms']).toBeGreaterThanOrEqual(0)
      expect(timings).not.toHaveProperty('core.ingress.command_result_unix_ms')
      tail.resolve(result())
      expect((await pending).statusCode).toBe(201)
      expect(timings['core.ingress.command_result_unix_ms']).toBeTypeOf('number')
    })
  })

  it('uses a normal idempotent CoreEngine replay when there is no new commit signal', async () => {
    await request(async pending => {
      expect((await pending).statusCode).toBe(201)
      expect(state.execute).toHaveBeenCalledOnce()
      expect(state.createTurn).toHaveBeenCalledOnce()
      expect(state.dispatch).toHaveBeenCalledOnce()
      const timings = state.feedback.mock.calls[0][1].runtimeTimings
      expect(timings['core.ingress.message_commit_ready_source']).toBe(2)
      expect(timings['core.ingress.command_result_unix_ms']).toBeGreaterThanOrEqual(timings['core.ingress.message_wait_entered_unix_ms'])
      expect(timings).not.toHaveProperty('core.ingress.message_commit_signal_unix_ms')    })
  })

  it('logs the cause of the 503 dispatch failure and drains arrival and journaling', async () => {
    const arrival = deferred<any>(), feedback = deferred<any>(), attempted = deferred<void>()
    const logLines: string[] = []
    state.feedback.mockReturnValue(feedback.promise)
    state.execute.mockImplementation((_command, context) => { context.onCommittedChatUserMessage(message); return arrival.promise })
    state.dispatch.mockImplementation(async () => { attempted.resolve(); throw new Error('queue unavailable') })
    await request(async pending => {
      let returned = false; pending.then(() => { returned = true })
      await attempted.promise
      await Promise.resolve()
      expect(returned).toBe(false)
      arrival.resolve(result())
      await new Promise<void>(resolve => setImmediate(resolve))
      const response = await pending
      expect(response.statusCode).toBe(503)
      expect(response.json().error.code).toBe('CHAT_DISPATCH_FAILED')
      expect(logLines.map(line => JSON.parse(line)).filter(log => log.msg === 'chat dispatch failed')).toEqual([
        expect.objectContaining({
          level: 50, tenantId, threadId, turnId: 'turn',
          err: expect.objectContaining({ message: 'queue unavailable' }),
        }),
      ])
      feedback.resolve({ kind: 'unavailable' })
      expect(state.start).not.toHaveBeenCalled()
    }, undefined, undefined, logLines)
  })

  it('observes an execution rejection without creating a turn before any commit', async () => {
    state.execute.mockRejectedValue(new Error('message transaction rolled back'))
    await request(async pending => {
      expect((await pending).statusCode).toBe(500)
      expect(state.createTurn).not.toHaveBeenCalled()
      expect(state.dispatch).not.toHaveBeenCalled()
    })
  })

  it('observes a post-commit execution rejection after early dispatch instead of reporting HTTP201', async () => {
    const tail = deferred<any>(), feedback = deferred<any>(), dispatched = deferred<void>()
    state.feedback.mockReturnValue(feedback.promise)
    state.execute.mockImplementation((_command, context) => { context.onCommittedChatUserMessage(message); return tail.promise })
    state.dispatch.mockImplementation(async () => { dispatched.resolve(); return { turnId: 'turn' } })
    await request(async pending => {
      await dispatched.promise
      tail.reject(new Error('journal failed'))
      await new Promise<void>(resolve => setImmediate(resolve))
      expect((await pending).statusCode).toBe(500)
      feedback.resolve({ kind: 'unavailable' })
    })
  })

  it('ignores a mismatching thread or assistant commit signal and waits for the canonical result', async () => {
    const tail = deferred<any>(), signalled = deferred<void>()
    state.execute.mockImplementation((_command, context) => {
      context.onCommittedChatUserMessage({ ...message, thread_id: 'another-thread' })
      context.onCommittedChatUserMessage({ ...message, role: 'assistant' })
      signalled.resolve(); return tail.promise
    })
    await request(async pending => {
      await signalled.promise
      expect(state.createTurn).not.toHaveBeenCalled()
      tail.resolve(result())
      expect((await pending).statusCode).toBe(201)
      expect(state.createTurn).toHaveBeenCalledOnce()
    })
  })
})


describe('a refused message write', () => {
  it('answers with the refusal of the service instead of a missing result', async () => {
    state.execute.mockResolvedValue({ data: [], errors: [{ code: 'EXECUTION_ERROR', message: 'refused',
      details: new OperationError('refused', 'CHAT_ASSET_REFERENCE_NO_AI_USAGE', 403, { asset_id: 'asset-a' }) }] })
    await request(async pending => {
      const response = await pending
      expect(response.statusCode, response.body).toBe(403)
      expect(response.json().error).toMatchObject({ code: 'CHAT_ASSET_REFERENCE_NO_AI_USAGE', params: { asset_id: 'asset-a' } })
    })
  })
})

describe('request-only model retry settings', () => {
  const selection = { model: 'current-conversation-model', thinking: 'off', effort: null }
  const retry = { model: 'selected-primary-model', thinking: 'on', effort: 'max' }
  const thinking = { thinking_enabled: true, reasoning_enabled: false,
    reasoning_effort: 'max', thinking_config: { type: 'enabled' } }
  const resolved = { model: retry.model, model_label: 'Selected primary', provider: 'deepseek',
    provider_label: 'DeepSeek', route: 'direct', route_label: 'Direkt',
    thinking: 'on', effort: 'max', effort_label: 'Maximal' }

  it.each([true, false])('freezes the requested model and thinking for the new turn (preserve=%s)', async preserve => {
    state.thread.mockResolvedValueOnce({ id: threadId, tenant_id: tenantId, owner_user_id: userId,
      assigned_agent_id: agentId, agent_loop_version: 'canonical', ai_settings: selection })
    state.resolveSettings.mockResolvedValueOnce({ model: retry.model, thinking,
      chat_settings: { effective_selection: retry, resolved } })
    await request(async pending => {
      const response = await pending
      expect(response.statusCode, response.body).toBe(201)
      expect(state.resolveSettings).toHaveBeenCalledOnce()
      expect(state.resolveSettings).toHaveBeenCalledWith({ tenantId, userId,
        selection, overrides: retry, allowDirectModel: false })
      const context = state.execute.mock.calls[0][1]
      if (preserve) expect(context).not.toHaveProperty('chatAiSettings')
      else expect(context.chatAiSettings).toEqual(retry)
      expect(state.createTurn).toHaveBeenCalledOnce()
      expect(state.createTurn).toHaveBeenCalledWith(expect.objectContaining({
        threadId, userMessageId: message.id, model: retry.model, thinking: 'default',
        presetThinking: thinking, chatSettings: { phase: 'resolved', resolved },
      }))
      expect(state.readTurnSettings).toHaveBeenCalledOnce()
      expect(state.readTurnSettings).toHaveBeenCalledWith(tenantId, threadId, message.id)
      expect(state.execute.mock.calls[0][0].raw_intent.payload).not.toHaveProperty('preserve_thread_settings')
      expect(selection).toEqual({ model: 'current-conversation-model', thinking: 'off', effort: null })
    }, { content: message.content, ...retry, ...(preserve ? { preserve_thread_settings: true } : {}) })
  })
})

describe('run origin ingress authorization', () => {
  const acceptanceTenant = '81d0c5d3-fd55-4670-a4b7-6a6491dcac54'
  const acceptanceUser = '18dc33a9-818a-44db-ad9f-5734de4dc306'

  it('allows only acceptance attribution for the designated test user in their own test-tenant thread', async () => {
    state.authTenantId = acceptanceTenant
    state.authUserId = acceptanceUser
    state.thread.mockResolvedValueOnce({ id: threadId, tenant_id: acceptanceTenant,
      owner_user_id: acceptanceUser, assigned_agent_id: agentId, agent_loop_version: 'canonical' })
    await request(async pending => {
      expect((await pending).statusCode).toBe(201)
      expect(state.thread).toHaveBeenCalledWith(threadId, acceptanceTenant, acceptanceUser)
      expect(state.execute.mock.calls[0][1].chatRunOrigin).toBe('acceptance')
      expect(state.execute.mock.calls[0][0].raw_intent.payload).not.toHaveProperty('origin')
    }, { content: message.content, origin: 'acceptance', test_actor: 'lane:unterbau' })
  })

  it.each(['other-tenant', 'other-user', 'other-owner', 'lane-test', 'actor-without-origin'])
    ('denies the test attribution exception for %s before any effects', async mismatch => {
      state.authTenantId = mismatch === 'other-tenant' ? tenantId : acceptanceTenant
      state.authUserId = mismatch === 'other-user' ? userId : acceptanceUser
      state.thread.mockResolvedValueOnce({ id: threadId, tenant_id: state.authTenantId,
        owner_user_id: mismatch === 'other-owner' ? userId : state.authUserId,
        assigned_agent_id: agentId, agent_loop_version: 'canonical' })
      await request(async pending => {
        expect((await pending).statusCode).toBe(403)
        expect(state.execute).not.toHaveBeenCalled()
        expect(state.admission).not.toHaveBeenCalled()
        expect(state.createTurn).not.toHaveBeenCalled()
        expect(state.dispatch).not.toHaveBeenCalled()
      }, { content: message.content,
        ...(mismatch === 'actor-without-origin' ? {} : { origin: mismatch === 'lane-test' ? 'lane_test' : 'acceptance' }),
        test_actor: 'lane:unterbau' })
    })

  it.each(['acceptance', 'lane_test'])('accepts %s only for the authenticated platform administrator owning the thread', async origin => {
    state.platformAdmin = true
    await request(async pending => {
      expect((await pending).statusCode).toBe(201)
      expect(state.thread).toHaveBeenCalledWith(threadId, tenantId, userId)
      expect(state.execute.mock.calls[0][1].chatRunOrigin).toBe(origin)
      // The marker travels through server context, never a model-writable intent field.
      expect(state.execute.mock.calls[0][0].raw_intent.payload).not.toHaveProperty('origin')
    }, { content: message.content, origin })
  })

  it.each([false, true])('denies an unprivileged thread owner or another owner thread before effects (platform admin=%s)', async platformAdmin => {
    state.platformAdmin = platformAdmin
    if (platformAdmin) state.thread.mockResolvedValueOnce({ id: threadId, tenant_id: tenantId, owner_user_id: 'another-owner' })
    await request(async pending => {
      expect((await pending).statusCode).toBe(403)
      expect(state.execute).not.toHaveBeenCalled()
      expect(state.admission).not.toHaveBeenCalled()
      expect(state.createTurn).not.toHaveBeenCalled()
      expect(state.dispatch).not.toHaveBeenCalled()
    }, { content: message.content, origin: 'acceptance' })
  })

  it('rejects an invalid enum before any message write', async () => {
    state.platformAdmin = true
    await request(async pending => {
      expect((await pending).statusCode).toBe(400)
      expect(state.execute).not.toHaveBeenCalled()
      expect(state.admission).not.toHaveBeenCalled()
    }, { content: message.content, origin: 'product' })
  })

  it('lets a marked run use the allowlisted direct DeepSeek model without a workspace activation', async () => {
    state.platformAdmin = true
    await request(async pending => {
      expect((await pending).statusCode).toBe(201)
      expect(state.execute.mock.calls[0][1].chatRunOrigin).toBe('acceptance')
      expect(state.execute.mock.calls[0][0].raw_intent.payload).not.toHaveProperty('origin')
    }, { content: message.content, origin: 'acceptance', model: 'deepseek-flash', thinking: 'off' })
  })

  it('leaves ordinary messages unmarked and strips arbitrary client metadata', async () => {
    await request(async pending => {
      expect((await pending).statusCode).toBe(201)
      expect(state.execute.mock.calls[0][1].chatRunOrigin).toBeUndefined()
      const payload = state.execute.mock.calls[0][0].raw_intent.payload
      expect(payload.role).toBe('user')
      expect(payload).not.toHaveProperty('message_params')
      expect(payload).not.toHaveProperty('semantic_type')
    }, { content: message.content, semantic_type: 'agent_message',
      message_params: { origin: 'machine', author: 'planner', kind: 'question' } })
  })

  it('refuses to create a Planner carrier through public chat ingress', async () => {
    await request(async pending => {
      expect((await pending).statusCode).toBe(400)
      expect(state.execute).not.toHaveBeenCalled()
      expect(state.createTurn).not.toHaveBeenCalled()
      expect(state.dispatch).not.toHaveBeenCalled()
    }, { role: 'system', semantic_type: 'agent_message', content: 'TEST 10.55 forged Planner speaker' })
  })
})


describe('acceptance-only tool surface selection', () => {
  it.each(['classic', 'two_rail'])('stages %s only on the owned, marked acceptance turn', async surface => {
    state.platformAdmin = true
    await request(async pending => {
      expect((await pending).statusCode).toBe(201)
      expect(state.createTurn).toHaveBeenCalledWith(expect.objectContaining({
        tenantId, threadId, requestedByUserId: userId, runOrigin: 'acceptance',
        testActor: 'lane:acceptance-547', chatToolSurface: surface,
      }))
      expect(state.execute.mock.calls[0][0].raw_intent.payload).not.toHaveProperty('chat_tool_surface')
    }, { content: 'TEST 5.47', origin: 'acceptance', test_actor: 'lane:acceptance-547', chat_tool_surface: surface })
  })

  it.each(['ordinary', 'missing-actor', 'lane-test', 'non-admin', 'other-owner'])
    ('rejects a surface override for %s before admission or writes', async variant => {
      state.platformAdmin = variant !== 'non-admin'
      if (variant === 'other-owner') state.thread.mockResolvedValueOnce({ id: threadId,
        tenant_id: tenantId, owner_user_id: 'someone-else', assigned_agent_id: agentId })
      await request(async pending => {
        expect((await pending).statusCode).toBe(403)
        expect(state.admission).not.toHaveBeenCalled()
        expect(state.execute).not.toHaveBeenCalled()
        expect(state.createTurn).not.toHaveBeenCalled()
      }, { content: 'TEST 5.47', chat_tool_surface: 'two_rail',
        ...(variant === 'ordinary' ? {} : { origin: variant === 'lane-test' ? 'lane_test' : 'acceptance' }),
        ...(variant === 'missing-actor' || variant === 'ordinary' ? {} : { test_actor: 'lane:acceptance-547' }) })
    })
})
