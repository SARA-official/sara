import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { getDatabase } from '../config/database'
import { ContactLabelError, ContactLabelService } from '../services/contacts/labels/service'

const id = z.string().uuid()

function failure(error: unknown): { status: number; code: string } | null {
  if (!(error instanceof ContactLabelError)) return null
  return {
    status:
      error.code === 'unauthorized'
        ? 401
        : error.code === 'forbidden'
          ? 403
          : error.code === 'not_found'
            ? 404
            : 409,
    code: error.code,
  }
}

export async function companyLabelRoutes(
  server: FastifyInstance,
  service = new ContactLabelService(getDatabase())
) {
  server.get('/:id/labels', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = z.strictObject({ id }).safeParse(request.params)
    if (!params.success) return reply.code(400).send({ error: 'invalid_label' })
    try {
      return await service.companyMemberships(request, params.data.id)
    } catch (error) {
      const mapped = failure(error)
      if (mapped) return reply.code(mapped.status).send({ error: mapped.code })
      throw error
    }
  })

  const membership = async (request: FastifyRequest, reply: FastifyReply, assigned: boolean) => {
    const params = z.strictObject({ id, labelId: id }).safeParse(request.params)
    if (!params.success) return reply.code(400).send({ error: 'invalid_label' })
    try {
      return await service.companyMembership(
        request,
        params.data.id,
        params.data.labelId,
        assigned
      )
    } catch (error) {
      const mapped = failure(error)
      if (mapped) return reply.code(mapped.status).send({ error: mapped.code })
      throw error
    }
  }

  server.put('/:id/labels/:labelId', { preHandler: [requireAuth] }, (request, reply) =>
    membership(request, reply, true)
  )
  server.delete('/:id/labels/:labelId', { preHandler: [requireAuth] }, (request, reply) =>
    membership(request, reply, false)
  )
}
