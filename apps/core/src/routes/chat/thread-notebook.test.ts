import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
const { read, retire } = vi.hoisted(() => ({ read: vi.fn(), retire: vi.fn() }))
vi.mock('../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../middleware/auth', () => ({ requireAuth: async (request: any, reply: any) => {
  if (!request.headers.authorization) return reply.code(401).send({ error: 'Unauthorized' })
  request.user = { id: 'server-user' }; request.tenantId = 'server-tenant'
} }))
vi.mock('../../services/atomic-units/ChatNoteService', () => ({
  ChatNoteService: class { readCurrent = read; deleteLine = retire },
  ChatNoteAccessError: class extends Error { code = 'CHAT_NOTE_NOT_FOUND' },
}))
import { ChatNoteAccessError } from '../../services/atomic-units/ChatNoteService'
import { registerChatNotebookRoutes } from './thread-notebook'
const thread = '11111111-1111-4111-8111-111111111111'
beforeEach(() => { vi.clearAllMocks(); read.mockResolvedValue({ notes: [], complete: true }) })
describe('chat notebook transport scope', () => {
  it('requires authentication before invoking the notebook reader', async () => {
    const app = Fastify(); registerChatNotebookRoutes(app)
    try { expect((await app.inject(`/` + thread + '/notebook')).statusCode).toBe(401); expect(read).not.toHaveBeenCalled() }
    finally { await app.close() }
  })
  it('uses server-owned identity even when query parameters forge a tenant and actor', async () => {
    const app = Fastify(); registerChatNotebookRoutes(app)
    try {
      const result = await app.inject({ url: `/${thread}/notebook?tenantId=foreign&userId=foreign`, headers: { authorization: 'fixture' } })
      expect(result.statusCode).toBe(200)
      expect(read).toHaveBeenCalledWith({ tenantId: 'server-tenant', userId: 'server-user', threadId: thread })
      read.mockRejectedValueOnce(new ChatNoteAccessError())
      const denied = await app.inject({ url: `/${thread}/notebook`, headers: { authorization: 'fixture' } })
      expect(denied.statusCode).toBe(404); expect(denied.json()).toEqual({ error: 'Not found', code: 'CHAT_NOTE_NOT_FOUND' })
    } finally { await app.close() }
  })
  it('binds deletion to the authenticated actor and exact notebook/line instead of payload identities', async () => {
    const app = Fastify(); registerChatNotebookRoutes(app)
    const unitId = '22222222-2222-4222-8222-222222222222', requestId = '33333333-3333-4333-8333-333333333333'
    retire.mockResolvedValue({ unit_id: unitId, deleted: true })
    try {
      const denied = await app.inject({ method: 'DELETE', url: `/${thread}/notebook/${unitId}` })
      expect(denied.statusCode).toBe(401); expect(retire).not.toHaveBeenCalled()
      const result = await app.inject({ method: 'DELETE', url: `/${thread}/notebook/${unitId}`, headers: { authorization: 'fixture' },
        payload: { request_id: requestId, tenantId: 'foreign', userId: 'foreign' } })
      expect(result.statusCode).toBe(200)
      expect(retire).toHaveBeenCalledWith({ tenantId: 'server-tenant', userId: 'server-user', threadId: thread, unitId, requestId })
    } finally { await app.close() }
  })

})
