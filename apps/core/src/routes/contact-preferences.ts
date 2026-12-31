import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { ContactsV2ViewPreferenceSchema, ContactsV2FavouriteWriteSchema } from '@sara/contracts'
import { requireAuth } from '../middleware/auth'
import { getDatabase } from '../config/database'
import {
  ContactPreferenceError,
  ContactPreferenceService,
} from '../services/contacts/preferences/service'

const id = z.string().uuid()

function failure(error: unknown): { status: number; code: string } | null {
  if (!(error instanceof ContactPreferenceError)) return null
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

export async function contactPreferenceRoutes(
  server: FastifyInstance,
  service = new ContactPreferenceService(getDatabase())
) {
  server.get('/preferences', { preHandler: [requireAuth] }, async (request, reply) => {
    try {
      return await service.read(request)
    } catch (error) {
      const mapped = failure(error)
      if (mapped) return reply.code(mapped.status).send({ error: mapped.code })
      throw error
    }
  })
  server.put('/preferences', { preHandler: [requireAuth] }, async (request, reply) => {
    const body = ContactsV2ViewPreferenceSchema.safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: 'invalid_preference' })
    try {
      return await service.update(request, body.data)
    } catch (error) {
      const mapped = failure(error)
      if (mapped) return reply.code(mapped.status).send({ error: mapped.code })
      throw error
    }
  })
  server.get('/:id/favourite', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = z.strictObject({ id }).safeParse(request.params)
    if (!params.success) return reply.code(400).send({ error: 'invalid_contact' })
    try {
      return await service.favourite(request, params.data.id)
    } catch (error) {
      const mapped = failure(error)
      if (mapped) return reply.code(mapped.status).send({ error: mapped.code })
      throw error
    }
  })
  server.put('/:id/favourite', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = z.strictObject({ id }).safeParse(request.params)
    const body = ContactsV2FavouriteWriteSchema.safeParse(request.body)
    if (!params.success || !body.success)
      return reply.code(400).send({ error: 'invalid_favourite' })
    try {
      return await service.setFavourite(
        request,
        params.data.id,
        body.data.is_favourite,
        body.data.expected_version
      )
    } catch (error) {
      const mapped = failure(error)
      if (mapped) return reply.code(mapped.status).send({ error: mapped.code })
      throw error
    }
  })
}
