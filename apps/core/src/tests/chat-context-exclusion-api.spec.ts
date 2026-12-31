import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const TENANT_ID = '00000000-0000-4000-8000-000000000001'
const USER_ID = '00000000-0000-4000-8000-0000000000aa'
const MESSAGE_ID = '00000000-0000-4000-8000-0000000000bb'

const mocks = vi.hoisted(() => {
  const toggleMessageContext = vi.fn()
  return {
    toggleMessageContext,
    updateMessageContext: toggleMessageContext,
    setMessageContextEnabled: toggleMessageContext,
  }
})

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: any) => {
    request.user = { id: USER_ID, tenant_id: TENANT_ID }
    request.tenantId = TENANT_ID
  },
}))

vi.mock('../services/ChatService', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/ChatService')>(),
  chatService: {
    toggleMessageContext: mocks.toggleMessageContext,
    updateMessageContext: mocks.updateMessageContext,
    setMessageContextEnabled: mocks.setMessageContextEnabled,
  },
}))

vi.mock('../coreengine', () => ({
  coreEngine: {
    execute: vi.fn(),
  },
}))

vi.mock('../queues', () => ({
  getAiEmployeeRunQueue: vi.fn(),
}))

vi.mock('../services/EvidenceResearchRunService', () => ({
  evidenceResearchRunService: {
  },
  shouldStartEvidenceResearchFromChatForTenant: vi.fn(),
}))

import { messageRoutes } from '../routes/chat/messages'

async function buildApp() {
  const app = Fastify()
  await app.register(messageRoutes, { prefix: '/api/chat' })
  await app.ready()
  return app
}

describe('chat message context exclusion API', () => {
  beforeEach(() => {
    mocks.toggleMessageContext.mockReset()
    mocks.updateMessageContext.mockReset()
    mocks.setMessageContextEnabled.mockReset()
  })

  it('returns the updated message with context audit fields', async () => {
    const updatedMessage = {
      id: MESSAGE_ID,
      thread_id: '00000000-0000-4000-8000-0000000000cc',
      role: 'user',
      content: 'Keep this visible but exclude it from future context.',
      reasoning_content: null,
      used_snippets: [],
      sources: [],
      ai_context_enabled: false,
      ai_context_toggled_at: '2026-07-09T10:00:00.000Z',
      ai_context_toggled_by: USER_ID,
      created_at: '2026-07-09T09:00:00.000Z',
    }
    mocks.toggleMessageContext.mockResolvedValueOnce(updatedMessage)

    const app = await buildApp()
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/chat/messages/${MESSAGE_ID}/context?tenant_id=${TENANT_ID}`,
      headers: { authorization: 'Bearer test-token' },
      payload: { ai_context_enabled: false },
    })
    await app.close()

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      id: MESSAGE_ID,
      ai_context_enabled: false,
      ai_context_toggled_at: '2026-07-09T10:00:00.000Z',
      ai_context_toggled_by: USER_ID,
    })
    expect(mocks.toggleMessageContext).toHaveBeenCalled()
  })

  it('rejects inaccessible messages instead of toggling them', async () => {
    mocks.toggleMessageContext.mockRejectedValueOnce({
      code: 'NOT_FOUND',
      message: 'Message not found',
    })

    const app = await buildApp()
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/chat/messages/${MESSAGE_ID}/context?tenant_id=${TENANT_ID}`,
      headers: { authorization: 'Bearer test-token' },
      payload: { ai_context_enabled: true },
    })
    await app.close()

    expect(response.statusCode).toBe(404)
    expect(mocks.toggleMessageContext).toHaveBeenCalled()
  })
})
