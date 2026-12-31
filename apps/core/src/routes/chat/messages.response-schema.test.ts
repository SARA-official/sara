import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import { OperationError } from '../../utils/errors'

const mocks = vi.hoisted(() => ({
  listMessages: vi.fn(),
  getThreadById: vi.fn(),
  execute: vi.fn(),
  preflight: vi.fn(),
  selectFrom: vi.fn(),
  readDelegateSession: vi.fn(),
  readTestProfile: vi.fn(),
  authenticatedSessionId: vi.fn(),
  startTelemetrySession: vi.fn(),
}))

vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>()
  return {
    ...actual,
    requireAuth: async (request: {
      tenantId?: string
      user?: { id: string; session_id?: string }
    }): Promise<void> => {
      request.tenantId = '00000000-0000-4000-8000-000000000001'
      request.user = {
        id: '00000000-0000-4000-8000-000000000002',
        session_id: mocks.authenticatedSessionId(),
      }
    },
  }
})

vi.mock('../../services/ChatService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/ChatService')>()
  return {
    ...actual,
    chatService: {
      ...actual.chatService,
      listMessages: mocks.listMessages,
      getThreadById: mocks.getThreadById,
    },
  }
})

vi.mock('../../coreengine', () => ({ coreEngine: { execute: mocks.execute } }))
vi.mock('../../middleware/resolveTools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../middleware/resolveTools')>()),
  resolveInjectedTools: vi.fn().mockResolvedValue(null),
}))
vi.mock('../../services/chat/ChatAdmissionService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/chat/ChatAdmissionService')>()),
  chatAdmissionService: { preflight: mocks.preflight },
}))
vi.mock('../../config/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config/database')>()),
  getDatabase: () => ({
    selectFrom: (table: string) => {
      if (table === 'chat_delegate_session' || table === 'user_profiles') {
        return {
          select: vi.fn().mockReturnThis(),
          where: vi.fn().mockReturnThis(),
          executeTakeFirst: table === 'chat_delegate_session'
            ? mocks.readDelegateSession : mocks.readTestProfile,
        }
      }
      return mocks.selectFrom(table)
    },
  }),
}))
vi.mock('../../services/logging/TelemetryService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/logging/TelemetryService')>()
  return {
    ...actual,
    telemetryService: {
      ...actual.telemetryService,
      startSession: mocks.startTelemetrySession,
    },
  }
})

import { messageRoutes } from './messages'
import { chatCommandRoutes } from './command'
import { chatStreamRoutes } from './stream'
import { aiModelRuntimeResolver } from '../../services/AIModelRuntimeResolver'
import { chatTurnLifecycleService } from '../../services/chat/ChatTurnLifecycleService'
import { getDefaultNewChatAgentLoopVersionId } from '../../ai-employees/registry'

describe('authenticated chat message sender', () => {
  it.each([
    { path: 'direct', forwarded: false, isTest: false, registered: false, sender: 'owner_delegate' },
    { path: 'Caddy', forwarded: true, isTest: false, registered: false, sender: 'owner' },
    { path: 'direct test user', forwarded: false, isTest: true, registered: false, sender: 'owner' },
    { path: 'registered test user via Caddy', forwarded: true, isTest: true, registered: true, sender: 'owner_delegate' },
  ])('passes the server decision through both message entry points for $path', async ({
    forwarded, isTest, registered, sender,
  }) => {
    const threadId = '00000000-0000-4000-8000-000000000003'
    const sessionId = '00000000-0000-4000-8000-000000000005'
    const message = {
      id: '00000000-0000-4000-8000-000000000010',
      thread_id: threadId, role: 'user', content: 'TEST 1.84 S12',
      created_at: '2026-12-01T20:00:00.000Z',
    }
    mocks.authenticatedSessionId.mockReturnValue(sessionId)
    mocks.readDelegateSession.mockReset().mockResolvedValue(registered ? { session_id: sessionId } : undefined)
    mocks.readTestProfile.mockReset().mockResolvedValue({ is_test: isTest })
    mocks.getThreadById.mockResolvedValue({
      id: threadId, tenant_id: '00000000-0000-4000-8000-000000000001',
    })
    mocks.preflight.mockResolvedValue(null)
    mocks.selectFrom.mockReturnValue({
      innerJoin: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(), orderBy: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn().mockResolvedValue(undefined),
    })
    mocks.execute.mockReset().mockResolvedValue({
      anchors: [],
      data: [{ type: 'chat.message.create.result', message }],
    })

    const app = Fastify()
    try {
      await app.register(messageRoutes, { prefix: '/api/chat' })
      await app.register(chatCommandRoutes)
      const headers = forwarded ? { 'x-forwarded-for': '192.0.2.10' } : undefined
      const chatResponse = await app.inject({
        method: 'POST', url: `/api/chat/threads/${threadId}/messages`,
        remoteAddress: '127.0.0.1', headers, payload: { content: message.content },
      })
      expect(chatResponse.statusCode).toBe(201)
      expect(mocks.execute).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
        chatUserSenderClass: sender,
      }))
      const commandResponse = await app.inject({
        method: 'POST', url: '/api/chat/command', remoteAddress: '127.0.0.1', headers,
        payload: {
          source: 'ui',
          command: { type: 'tool_call', intent: {
            intent: 'chat.message.create',
            payload: { thread_id: threadId, role: 'user', content: message.content },
          } },
        },
      })
      expect(commandResponse.statusCode).toBe(200)
      expect(mocks.execute).toHaveBeenLastCalledWith(
        expect.objectContaining({ source: 'ui' }),
        expect.objectContaining({ chatUserSenderClass: sender }),
      )
      expect(mocks.readDelegateSession).toHaveBeenCalledTimes(2)
      expect(mocks.readTestProfile).toHaveBeenCalledTimes(forwarded || registered ? 0 : 2)
    } finally {
      mocks.authenticatedSessionId.mockReset()
      mocks.readDelegateSession.mockReset()
      mocks.readTestProfile.mockReset()
      await app.close()
    }
  })
})

describe('chat message response serialization', () => {
  it.each(['redis unavailable', 'CHAT_DISPATCH_ACTIVE_RUN_MISSING', null])(
    'returns a visible retryable dispatch error, or accepts a turn behind its live owner (%s)',
    async (failure) => {
      const tenantId = '00000000-0000-4000-8000-000000000001'
      const userId = '00000000-0000-4000-8000-000000000002'
      const threadId = '00000000-0000-4000-8000-000000000003'
      const agentId = '00000000-0000-4000-8000-000000000004'
      const sessionId = '00000000-0000-4000-8000-000000000005'
      const message = {
        id: '00000000-0000-4000-8000-000000000010', thread_id: threadId,
        role: 'user', content: 'Follow up', created_at: '2026-10-12T18:00:00.000Z',
      }
      const version = getDefaultNewChatAgentLoopVersionId()
      mocks.getThreadById.mockResolvedValue({
        id: threadId, tenant_id: tenantId, assigned_agent_id: agentId, agent_loop_version: version,
      })
      mocks.preflight.mockResolvedValue({ agentId })
      mocks.execute.mockReset()
      mocks.execute.mockResolvedValue({ data: [{ type: 'chat.message.create.result', message }] })
      const query = {
        selectAll: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(), executeTakeFirst: vi.fn().mockResolvedValue({
          id: sessionId, status: 'active', decision_state: null,
        }),
      }
      mocks.selectFrom.mockReturnValue(query)
      const createTurn = vi.spyOn(chatTurnLifecycleService, 'createOrGet')
        .mockResolvedValue({ id: 'saved-turn', status: 'queued', terminal_reason: null } as never)
      const dispatch = vi.spyOn(chatTurnLifecycleService, 'dispatchNext')
      if (failure) dispatch.mockRejectedValue(new Error(failure))
      else dispatch.mockResolvedValue(null)
      const requestDispatch = vi.spyOn(chatTurnLifecycleService, 'getRequestDispatchForTurn')
        .mockResolvedValue(null)
      const app = Fastify()
      try {
        await app.register(messageRoutes, { prefix: '/api/chat' })
        const response = await app.inject({
          method: 'POST', url: `/api/chat/threads/${threadId}/messages`,
          headers: { 'idempotency-key': 'saved-follow-up-key' },
          payload: { content: message.content, tenant_id: 'untrusted-other-tenant' },
        })
        expect(mocks.preflight).toHaveBeenLastCalledWith(expect.objectContaining({
          tenantId, userId, assignedAgentId: agentId, allowUnavailableWorker: true,
        }))
        expect(mocks.execute).toHaveBeenCalledOnce()
        expect(createTurn).toHaveBeenCalledWith(expect.objectContaining({
          tenantId, requestedByUserId: userId, userMessageId: message.id, agentSessionId: sessionId,
        }))
        expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ tenantId, threadId, sessionId }))
        expect(response.statusCode).toBe(failure ? 503 : 201)
        if (failure) {
          expect(response.json().error.code).toBe('CHAT_DISPATCH_FAILED')
          expect(response.json().error.message).toContain('message was saved')
          expect(response.json().error.message).toContain('same Idempotency-Key')
          expect(response.body).not.toContain(failure)
        } else expect(response.json().id).toBe(message.id)
      } finally {
        createTurn.mockRestore()
        dispatch.mockRestore()
        requestDispatch.mockRestore()
        await app.close()
      }
    }
  )

  it('acknowledges the durable message without waiting for its owned feedback', async () => {
    const tenantId = '00000000-0000-4000-8000-000000000001'
    const userId = '00000000-0000-4000-8000-000000000002'
    const threadId = '00000000-0000-4000-8000-000000000003'
    const agentId = '00000000-0000-4000-8000-000000000004'
    const sessionId = '00000000-0000-4000-8000-000000000005'
    const version = getDefaultNewChatAgentLoopVersionId()
    const message = { id: '00000000-0000-4000-8000-000000000010', thread_id: threadId,
      role: 'user', content: 'Hello', created_at: '2026-10-24T21:00:00.000Z' }
    mocks.getThreadById.mockResolvedValue({ id: threadId, tenant_id: tenantId,
      assigned_agent_id: agentId, agent_loop_version: version })
    mocks.preflight.mockResolvedValue({ agentId })
    mocks.execute.mockResolvedValue({ data: [{ type: 'chat.message.create.result', message }] })
    const query = { selectAll: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(), executeTakeFirst: vi.fn().mockResolvedValue({
        id: sessionId, status: 'active', decision_state: null }) }
    mocks.selectFrom.mockReturnValue(query)
    const createTurn = vi.spyOn(chatTurnLifecycleService, 'createOrGet').mockResolvedValue({
      id: 'saved-turn', status: 'queued', terminal_reason: null } as any)
    const dispatch = vi.spyOn(chatTurnLifecycleService, 'dispatchNext').mockResolvedValue(null)
    const requestDispatch = vi.spyOn(chatTurnLifecycleService, 'getRequestDispatchForTurn').mockResolvedValue(null)
    let releaseFeedback!: () => void
    const pendingFeedback = new Promise<void>(resolve => { releaseFeedback = resolve })
    const feedback = vi.spyOn(chatTurnLifecycleService, 'runTurnFeedback').mockReturnValue(pendingFeedback as any)
    const app = Fastify()
    try {
      await app.register(messageRoutes, { prefix: '/api/chat' })
      const response = await app.inject({ method: 'POST', url: `/api/chat/threads/${threadId}/messages`,
        headers: { 'idempotency-key': 'early-ack-feedback' }, payload: { content: 'Hello' } })
      expect(response.statusCode).toBe(201)
      expect(response.json().id).toBe(message.id)
      expect(feedback).toHaveBeenCalledOnce()
      expect(createTurn).toHaveBeenCalledWith(expect.objectContaining({ tenantId,
        requestedByUserId: userId, userMessageId: message.id }))
      expect(dispatch).toHaveBeenCalledOnce()
    } finally {
      releaseFeedback()
      feedback.mockRestore(); createTurn.mockRestore(); dispatch.mockRestore(); requestDispatch.mockRestore()
      await app.close()
    }
  })

  it('preserves only sanitized runtime resolver diagnostics in the full chat error envelope', async () => {
    const tenantId = '00000000-0000-4000-8000-000000000001'
    const threadId = '00000000-0000-4000-8000-000000000003'
    mocks.getThreadById.mockResolvedValue({
      id: threadId,
      tenant_id: tenantId,
      assigned_agent_id: null,
    })
    mocks.preflight.mockRejectedValue(
      new OperationError(
        'Chat has no usable AI model and tenant provider credential. Configure Workspace AI before sending a message.',
        'CHAT_RUNTIME_NOT_CONFIGURED',
        409,
        {
          reason: 'catalog',
          config_key: 'ai.workload_rollout',
          private_provider_key: 'must-not-escape',
          request_id: 'must-not-escape-either',
        }
      )
    )

    const app = Fastify()
    await app.register(messageRoutes, { prefix: '/api/chat' })
    const response = await app.inject({
      method: 'POST',
      url: `/api/chat/threads/${threadId}/messages`,
      payload: { content: 'Hello' },
    })

    expect(response.statusCode).toBe(409)
    expect(response.json().error).toMatchObject({
      code: 'CHAT_RUNTIME_NOT_CONFIGURED',
      params: { reason: 'catalog', config_key: 'ai.workload_rollout' },
    })
    expect(response.json().error.params).toEqual({
      reason: 'catalog',
      config_key: 'ai.workload_rollout',
    })
    expect(response.body).not.toContain('must-not-escape')
    expect(response.json().error.params).not.toHaveProperty('reason_class')
    await app.close()
  })

  it.each([true, false])(
    'validates model choice against the authenticated tenant before persistence (available=%s)',
    async (available) => {
      const tenantId = '00000000-0000-4000-8000-000000000001'
      const threadId = '00000000-0000-4000-8000-000000000003'
      mocks.getThreadById.mockResolvedValue({
        id: threadId,
        tenant_id: tenantId,
        assigned_agent_id: null,
      })
      mocks.preflight.mockResolvedValue(null)
      mocks.execute.mockReset()
      mocks.execute.mockResolvedValue({
        data: [
          {
            type: 'chat.message.create.result',
            message: {
              id: '00000000-0000-4000-8000-000000000010',
              thread_id: threadId,
              role: 'user',
              content: 'Hello',
            },
          },
        ],
      })
      const choices = vi
        .spyOn(aiModelRuntimeResolver, 'listAvailableChatModels')
        .mockResolvedValue(
          available ? [{ model: 'tenant-model', label: 'Tenant model', provider: 'openai' }] : []
        )
      const app = Fastify()
      await app.register(messageRoutes, { prefix: '/api/chat' })
      const response = await app.inject({
        method: 'POST',
        url: `/api/chat/threads/${threadId}/messages`,
        payload: { content: 'Hello', model: 'tenant-model', tenant_id: 'other-tenant' },
      })
      expect(choices).toHaveBeenCalledWith(
        tenantId,
        '00000000-0000-4000-8000-000000000002',
        undefined
      )
      expect(response.statusCode).toBe(available ? 201 : 400)
      if (available) expect(mocks.execute).toHaveBeenCalledOnce()
      else {
        expect(response.json().error.code).toBe('CHAT_MODEL_UNAVAILABLE')
        expect(mocks.execute).not.toHaveBeenCalled()
      }
      choices.mockRestore()
      await app.close()
    }
  )

  it('reports an unavailable canonical runtime while ordinary authenticated chat remains usable', async () => {
    const tenantId = '00000000-0000-4000-8000-000000000001'
    const threadId = '00000000-0000-4000-8000-000000000003'
    const userId = '00000000-0000-4000-8000-000000000002'
    mocks.getThreadById.mockResolvedValue({
      id: threadId,
      tenant_id: tenantId,
      assigned_agent_id: null,
    })
    mocks.preflight.mockResolvedValue(null)
    mocks.execute.mockReset()
    mocks.execute.mockResolvedValue({
      data: [
        {
          type: 'chat.message.create.result',
          message: {
            id: '00000000-0000-4000-8000-000000000010',
            thread_id: threadId,
            role: 'user',
            content: 'Hello',
            created_at: '2026-10-03T09:00:00.000Z',
          },
        },
      ],
    })
    mocks.startTelemetrySession.mockResolvedValue(null)
    const unavailableSessionQuery = {
      select: vi.fn(function (this: unknown) {
        return this
      }),
      where: vi.fn(function (this: unknown) {
        return this
      }),
      orderBy: vi.fn(function (this: unknown) {
        return this
      }),
      executeTakeFirst: vi.fn().mockResolvedValue(undefined),
    }
    mocks.selectFrom.mockReturnValue(unavailableSessionQuery)

    const app = Fastify()
    await app.register(messageRoutes, { prefix: '/api/chat' })
    await app.register(chatStreamRoutes)

    const ordinaryMessage = await app.inject({
      method: 'POST',
      url: `/api/chat/threads/${threadId}/messages`,
      payload: { content: 'Hello', tenant_id: 'client-supplied-other-tenant' },
    })

    expect(ordinaryMessage.statusCode).toBe(201)
    expect(mocks.getThreadById).toHaveBeenNthCalledWith(1, threadId, tenantId, userId)
    expect(mocks.execute).toHaveBeenCalledOnce()

    const unavailableStream = await app.inject({
      method: 'POST',
      url: '/api/chat/stream',
      payload: {
        thread_id: threadId,
        messages: [{ role: 'user', content: 'Hello' }],
        tenant_id: 'client-supplied-other-tenant',
      },
    })

    expect(unavailableStream.statusCode).toBe(200)
    expect(unavailableStream.headers['content-type']).toContain('text/event-stream')
    expect(unavailableStream.body).toContain('event: error')
    expect(unavailableStream.body).toContain('"error_code":"CHAT_CANONICAL_RUNTIME_NOT_AVAILABLE"')
    expect(unavailableStream.body).toContain('"state":"canonical_runtime_not_available"')
    expect(unavailableStream.body).toContain('"retryable":true')
    expect(mocks.getThreadById).toHaveBeenNthCalledWith(2, threadId, tenantId, userId)
    await app.close()
  })

  it('preserves runtime presentation scope through the real messages route', async () => {
    mocks.listMessages.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000010',
        runtime_trace: {
          status: 'complete',
          log: [
            {
              status_key: 'tool_completed',
              presentation_scope: 'primary',
              phase: 'completed',
            },
          ],
        },
      },
    ])
    const app = Fastify()
    await app.register(messageRoutes, { prefix: '/api/chat' })

    const response = await app.inject({
      method: 'GET',
      url: '/api/chat/threads/00000000-0000-4000-8000-000000000003/messages',
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()[0].runtime_trace.log[0].presentation_scope).toBe('primary')
    await app.close()
  })

  it('carries web_browse captures through the real messages route', async () => {
    const capture = {
      kind: 'screenshot',
      asset_id: '00000000-0000-4000-8000-000000000020',
      asset_version_id: '00000000-0000-4000-8000-000000000021',
      mime: 'image/png',
      size_bytes: 1024,
      title: 'Example article',
      requested_url: 'https://example.org/start',
      final_url: 'https://example.org/article',
      fetched_at: '2026-10-05T10:00:00.000Z',
    }
    mocks.listMessages.mockResolvedValue([
      { id: '00000000-0000-4000-8000-000000000010', web_captures: [capture] },
    ])
    const app = Fastify()
    await app.register(messageRoutes, { prefix: '/api/chat' })

    const response = await app.inject({
      method: 'GET',
      url: '/api/chat/threads/00000000-0000-4000-8000-000000000003/messages',
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()[0].web_captures).toEqual([capture])
    await app.close()
  })
})
