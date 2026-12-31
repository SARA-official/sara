import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  ContactsV2LabelCreateSchema,
  ContactsV2LabelReorderSchema,
  ContactsV2LabelUpdateSchema,
} from '@sara/contracts'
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

export async function contactLabelRoutes(
  server: FastifyInstance,
  service = new ContactLabelService(getDatabase())
) {
  server.get('/labels', { preHandler: [requireAuth] }, async (request, reply) => {
    try {
      return { items: await service.list(request) }
    } catch (error) {
      const mapped = failure(error)
      if (mapped) return reply.code(mapped.status).send({ error: mapped.code })
      throw error
    }
  })
  server.post('/labels', { preHandler: [requireAuth] }, async (request, reply) => {
    const body = ContactsV2LabelCreateSchema.safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: 'invalid_label' })
    try {
      return reply.code(201).send(
        await service.create(request, {
          name: body.data.name,
          colorKey: body.data.color_key,
          sortOrder: body.data.sort_order,
        })
      )
    } catch (error) {
      const mapped = failure(error)
      if (mapped) return reply.code(mapped.status).send({ error: mapped.code })
      throw error
    }
  })
  // One transaction for the whole order: a failed reorder leaves every label where it was.
  server.put('/labels/order', { preHandler: [requireAuth] }, async (request, reply) => {
    const body = ContactsV2LabelReorderSchema.safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: 'invalid_label' })
    try {
      return { items: await service.reorder(request, body.data.items) }
    } catch (error) {
      const mapped = failure(error)
      if (mapped) return reply.code(mapped.status).send({ error: mapped.code })
      throw error
    }
  })
  server.patch('/labels/:id', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = z.strictObject({ id }).safeParse(request.params)
    const body = ContactsV2LabelUpdateSchema.safeParse(request.body)
    if (!params.success || !body.success) return reply.code(400).send({ error: 'invalid_label' })
    try {
      return await service.update(request, params.data.id, {
        expectedVersion: body.data.expected_version,
        name: body.data.name,
        colorKey: body.data.color_key,
        sortOrder: body.data.sort_order,
        archived: body.data.archived,
      })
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
      return await service.membership(request, params.data.id, params.data.labelId, assigned)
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
