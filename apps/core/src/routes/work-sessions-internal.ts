import type { FastifyInstance } from 'fastify'

import { registerInternalServiceGuard } from '../plugins/internal-service/guard'
import { readServiceTokenSha256 } from '../plugins/internal-service/service-token'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { resolveDoorTenant } from '../services/work/doorTenant'
import { recordWorkSessions, WorkSessionReportSchema } from '../services/work/WorkSessionService'

/**
 * Where `scripts/agent-lanes/collect.py` reports the development agents of this server. Same guard,
 * credential and service actor as the knowledge door: loopback only, and the tenant is the one of
 * that actor, never a value of the report.
 */
export async function workSessionsInternalRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.addHook('onRequest', async (_request, reply) => { reply.header('cache-control', 'no-store') })
  const token = process.env.SARA_KNOWLEDGE_DOOR_TOKEN
  registerInternalServiceGuard(fastify, {
    configuredTokenSha256: token?.length === 43 ? readServiceTokenSha256(token) : null,
    onUnconfigured: () => {},
  })
  fastify.post('/internal/work/v1/sessions', { bodyLimit: 1_048_576, schema: { hide: true } }, async (request, reply) => {
    const report = WorkSessionReportSchema.safeParse(request.body)
    if (!report.success) {
      const issue = report.error.issues[0]
      return reply.status(400).send({ error: 'SCHEMA_INVALID', path: issue?.path.join('.'), reason: issue?.code })
    }
    const tenant = await resolveDoorTenant()
    if (!tenant) return reply.status(503).send({ error: 'WORK_SESSIONS_ACTOR_UNAVAILABLE' })
    return runWithDatabaseTenantContext(
      { tenantId: tenant.tenantId, userId: tenant.userId, tenantRole: tenant.role },
      () => recordWorkSessions(tenant.tenantId, report.data))
  })
}
