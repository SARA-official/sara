import Fastify from 'fastify'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ authenticated: true, claim: vi.fn() }))
vi.mock('../../middleware/auth', () => ({ requireAuth: async (req: any, reply: any) => {
  if (!state.authenticated) return reply.status(401).send({ error: 'Unauthorized' })
  req.tenantId = '00000000-0000-4000-8000-000000000001'
  req.user = { id: '84485db2-0c69-411a-bb35-39eeb31349f1' }
} }))
vi.mock('../../services/NotificationService', () => ({ notificationService: { claimToasts: state.claim } }))
import { notificationRoutes } from '../notifications'
let server: ReturnType<typeof Fastify>
const claimedVisit = { notifications: [], visible_since: '2026-11-07T08:00:00.000Z', missed_count: 2 }
beforeEach(async () => {
  state.authenticated = true
  state.claim.mockReset().mockResolvedValue(claimedVisit)
  server = Fastify(); await server.register(notificationRoutes, { prefix: '/api/user/notifications' })
})
afterEach(async () => { await server.close() })
it('claims in the authenticated actor scope and returns the visit and catch-up count', async () => {
  const result = await server.inject({ method: 'POST', url: '/api/user/notifications/toast-claim', payload: { visible_since: null } })
  expect(result.statusCode).toBe(200)
  expect(result.json()).toEqual(claimedVisit)
  expect(state.claim).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001', '84485db2-0c69-411a-bb35-39eeb31349f1', null)
})
it('rejects caller-supplied scope, IDs, malformed boundaries and missing auth before claiming', async () => {
  for (const payload of [{ visible_since: null, tenantId: 'foreign' }, { visible_since: null, ids: [] }, { visible_since: 'bad' }, {}]) {
    expect((await server.inject({ method: 'POST', url: '/api/user/notifications/toast-claim', payload })).statusCode).toBe(400)
  }
  state.authenticated = false
  expect((await server.inject({ method: 'POST', url: '/api/user/notifications/toast-claim', payload: { visible_since: null } })).statusCode).toBe(401)
  expect(state.claim).not.toHaveBeenCalled()
})
