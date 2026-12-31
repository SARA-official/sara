import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { getRequestActorContext } from '../middleware/request-context'
import { contactService } from '../services/ContactService'
import { companyService } from '../services/CompanyService'
import { requireContactWriter } from '../services/contacts/identity/access'
import { canWriteRelations } from '../services/contacts/relations/ContactRelationshipsReadService'
import { OperationError } from '../utils/errors'

const paramsSchema = z.strictObject({ id: z.string().uuid() })
const bodySchema = z.strictObject({ is_active: z.boolean() })

async function requireCompanyWriter(request: FastifyRequest, reply: FastifyReply) {
  if (!canWriteRelations(request)) {
    return reply.code(403).send({
      error: { code: 'FORBIDDEN', message: 'Your workspace role cannot edit companies' },
    })
  }
}

export async function contactActiveStateRoutes(server: FastifyInstance) {
  for (const [path, service, writer] of [
    ['/api/contacts/:id/active', contactService, requireContactWriter],
    ['/api/companies/:id/active', companyService, requireCompanyWriter],
  ] as const) {
    server.put(path, { preHandler: [requireAuth, writer] }, async (request, reply) => {
      if (!request.tenantId || !request.user?.id) {
        return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } })
      }
      const params = paramsSchema.safeParse(request.params)
      const body = bodySchema.safeParse(request.body)
      if (!params.success || !body.success) {
        return reply.code(400).send({
          error: { code: 'VALIDATION_ERROR', message: 'Invalid activity payload' },
        })
      }
      try {
        return await service.setActive(
          params.data.id,
          request.tenantId,
          body.data.is_active,
          getRequestActorContext(request, 'api')
        )
      } catch (error) {
        if (error instanceof OperationError) {
          return reply.code(error.statusCode).send({
            error: { code: error.code, message: error.message },
          })
        }
        throw error
      }
    })
  }
}
