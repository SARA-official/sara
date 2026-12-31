import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const tenantId = '11111111-1111-4111-8111-111111111111'
const actorId = '22222222-2222-4222-8222-222222222222'
const threadId = '33333333-3333-4333-8333-333333333333'
const foreignTenantId = '44444444-4444-4444-8444-444444444444'
const otherUserId = '55555555-5555-4555-8555-555555555555'

const mocks = vi.hoisted(() => ({
  getThreadById: vi.fn(),
  tenantRole: 'member' as 'member' | 'admin',
}))

vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>()
  return {
    ...actual,
    requireAuth: async (request: {
      tenantId?: string
      user?: { id: string; tenant_id: string; tenant_role: string }
    }) => {
      request.tenantId = tenantId
      request.user = { id: actorId, tenant_id: tenantId, tenant_role: mocks.tenantRole }
    },
  }
})

vi.mock('../../services/ChatService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/ChatService')>()
  return {
    ...actual,
    chatService: { ...actual.chatService, getThreadById: mocks.getThreadById },
  }
})

import { messageRoutes, resolveChatCancellationThread } from './messages'

describe('chat cancel-active tenant-admin scope', () => {
  beforeEach(() => {
    mocks.getThreadById.mockReset()
    mocks.getThreadById.mockResolvedValue(null)
    mocks.tenantRole = 'member'
  })

  it('refuses a shared thread stop by a reader', async () => {
    mocks.getThreadById.mockResolvedValue({
      id: threadId, tenant_id: tenantId, owner_user_id: otherUserId, visibility: 'tenant',
    })
    const app = Fastify()
    await app.register(messageRoutes, { prefix: '/api/chat' })
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/api/chat/threads/${threadId}/cancel-active`,
      })
      expect(response.statusCode).toBe(404)
      expect(mocks.getThreadById).toHaveBeenCalledWith(threadId, tenantId, actorId)
    } finally {
      await app.close()
    }
  })

  it('resolves a shared thread for its owner independently of who started the turn', async () => {
    mocks.getThreadById.mockResolvedValue({
      id: threadId, tenant_id: tenantId, owner_user_id: actorId, visibility: 'tenant',
    })
    await expect(resolveChatCancellationThread({
      threadId, tenantId, userId: actorId, canManageTenantChat: false,
    }, mocks.getThreadById)).resolves.toMatchObject({ id: threadId, owner_user_id: actorId })
  })

  it('uses server-authenticated admin authority but not a client-provided tenant scope', async () => {
    mocks.tenantRole = 'admin'
    const app = Fastify()
    await app.register(messageRoutes, { prefix: '/api/chat' })
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/api/chat/threads/${threadId}/cancel-active?tenant_id=${foreignTenantId}`,
      })
      expect(response.statusCode).toBe(404)
      expect(mocks.getThreadById).toHaveBeenCalledWith(threadId, tenantId, undefined)
    } finally {
      await app.close()
    }
  })

  it('admits only a same-tenant private thread for an admin; a foreign tenant still fails closed', async () => {
    const readThread = vi.fn(async (_threadId: string, lookupTenantId: string) =>
      lookupTenantId === tenantId
        ? { id: threadId, tenant_id: tenantId, owner_user_id: 'foreign-member' }
        : null
    )
    const input = { threadId, tenantId, userId: actorId, canManageTenantChat: true }

    await expect(resolveChatCancellationThread(input, readThread as never)).resolves.toMatchObject({
      id: threadId,
      owner_user_id: 'foreign-member',
    })
    expect(readThread).toHaveBeenCalledWith(threadId, tenantId, undefined)
    await expect(
      resolveChatCancellationThread({ ...input, tenantId: foreignTenantId }, readThread as never)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})
