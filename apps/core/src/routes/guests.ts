import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { GUEST_SESSION_ENDPOINT, GuestCreateSchema, GuestUpdateSchema } from '@sara/contracts'
import { z } from 'zod'

import { requireAuth, setProtectedResponseNoStore } from '../middleware/auth'
import { getRequestActorContext } from '../middleware/request-context'
import { requireWorkspaceSettingsAdmin } from '../middleware/settingsCapabilities'
import { GUEST_KEY_TRIES, guestKeyCaller, identifyGuestKey, presentedGuestKey, requestOrigin } from '../services/guestAccess/guestKey'
import { guestAccessService } from '../services/GuestAccessService'
import { OperationError } from '../utils/errors'

/**
 * Tries of a key, with the limiter of the sign-in, counted per address the proxy saw.
 */
export const guestKeyRateLimit = {
  timeWindow: 60_000,
  max: (request: FastifyRequest) => GUEST_KEY_TRIES[requestOrigin(request).kind],
  keyGenerator: (request: FastifyRequest) => guestKeyCaller(requestOrigin(request)),
}

const idParams = z.object({ id: z.string().uuid() })

export async function guestRoutes(fastify: FastifyInstance): Promise<void> {
  // The key for a session: the same address on the server and from outside.
  fastify.post(GUEST_SESSION_ENDPOINT, { config: { rateLimit: guestKeyRateLimit }, schema: { hide: true } }, async (request, reply) => {
    setProtectedResponseNoStore(reply)
    const origin = requestOrigin(request)
    const identify = () => identifyGuestKey(presentedGuestKey(request), origin)
    const refuse = () => {
      request.log.warn({ event: 'guest.key_refused', origin: origin.kind, address: origin.address }, 'Guest key refused')
      return reply.status(401).send({ error: { code: 'GUEST_KEY_REFUSED', message: 'Dieser Schlüssel gilt hier nicht.' } })
    }
    const holder = await identify()
    if (!holder) return refuse()
    try {
      const session = await guestAccessService.issueSession(holder, origin, request.headers['user-agent'] ?? null)
      // The key may have been taken away while the auth server answered.
      return await identify() ? session : refuse()
    } catch (error) {
      if (!(error instanceof OperationError)) throw error
      return reply.status(error.statusCode).send({ error: { code: error.code, message: error.message } })
    }
  })

  const admin = { preHandler: [requireAuth, requireWorkspaceSettingsAdmin], schema: { tags: ['guests'] } }
  const handler = (handle: (request: FastifyRequest, reply: FastifyReply, tenantId: string, userId: string) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      setProtectedResponseNoStore(reply)
      try {
        return await handle(request, reply, request.tenantId!, request.user!.id)
      } catch (error) {
        if (error instanceof z.ZodError) return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request' } })
        if (!(error instanceof OperationError)) throw error
        return reply.status(error.statusCode).send({ error: { code: error.code, message: error.message, params: error.params } })
      }
    }
  const idOf = (request: FastifyRequest) => idParams.parse(request.params).id
  const actor = (request: FastifyRequest) => getRequestActorContext(request, 'settings')

  fastify.get('/api/guests', admin, handler((_request, _reply, tenantId, userId) => guestAccessService.list(tenantId, userId)))
  fastify.post('/api/guests', admin, handler(async (request, reply, tenantId, userId) => reply.status(201)
    .send(await guestAccessService.create(tenantId, userId, GuestCreateSchema.parse(request.body).agent_id, actor(request)))))
  fastify.patch('/api/guests/:id', admin, handler((request, _reply, tenantId, userId) =>
    guestAccessService.update(tenantId, userId, idOf(request), GuestUpdateSchema.parse(request.body), actor(request))))
  fastify.post('/api/guests/:id/key', admin, handler((request, _reply, tenantId, userId) =>
    guestAccessService.renewKey(tenantId, userId, idOf(request), actor(request))))
  fastify.delete('/api/guests/:id/key', admin, handler((request, _reply, tenantId, userId) =>
    guestAccessService.revokeKey(tenantId, userId, idOf(request), actor(request))))
  fastify.get('/api/guests/:id/content', admin, handler((request, _reply, tenantId, userId) =>
    guestAccessService.content(tenantId, userId, idOf(request),
      z.object({ cursor: z.string().max(64).optional() }).parse(request.query).cursor ?? null)))
}
