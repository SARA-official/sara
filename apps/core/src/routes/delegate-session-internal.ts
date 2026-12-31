import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { AuthError, extractTenantId, verifyToken } from '../middleware/auth'
import { registerInternalServiceGuard } from '../plugins/internal-service/guard'
import { readServiceTokenSha256 } from '../plugins/internal-service/service-token'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { TenantAccessError, tenantAccessService } from '../services/TenantAccessService'

export async function delegateSessionInternalRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.addHook('onRequest', async (_request, reply) => { reply.header('cache-control', 'no-store') })
  const token = process.env.SARA_KNOWLEDGE_DOOR_TOKEN
  registerInternalServiceGuard(fastify, {
    configuredTokenSha256: token?.length === 43 ? readServiceTokenSha256(token) : null,
    onUnconfigured: () => {},
  })
  fastify.post('/internal/delegate-session/v1/register', { bodyLimit: 65536, schema: { hide: true } }, async (request, reply) => {
    const body = z.object({ access_token: z.string().min(1) }).strict().safeParse(request.body)
    if (!body.success) return reply.status(400).send({ error: 'INVALID_REQUEST' })
    try {
      const user = await verifyToken(body.data.access_token)
      const session = z.string().uuid().safeParse(user.session_id)
      if (!session.success) return reply.status(401).send({ error: 'INVALID_SESSION' })
      const context = await runWithDatabaseTenantContext({ userId: user.id, tenantId: extractTenantId(user) },
        () => tenantAccessService.resolveTenantContextFresh({ userId: user.id, fallbackTenantId: extractTenantId(user) }))
      await runWithDatabaseTenantContext({ tenantId: context.tenantId, userId: user.id, tenantRole: context.tenantRole },
        () => getDatabase().insertInto('chat_delegate_session').values({ session_id: session.data, tenant_id: context.tenantId, user_id: user.id })
          .onConflict((conflict) => conflict.column('session_id').doNothing()).execute())
      return reply.send({ registered: true })
    } catch (error) {
      if (error instanceof AuthError || error instanceof TenantAccessError) return reply.status(error.statusCode).send({ error: 'INVALID_ACCESS_TOKEN' })
      request.log.error({ err: error }, 'Delegate session registration failed')
      return reply.status(500).send({ error: 'DELEGATE_SESSION_REGISTRATION_FAILED' })
    }
  })
}
