import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import {
  ContactsGroupCreateSchema,
  ContactsGroupListQuerySchema,
  ContactsGroupPageQuerySchema,
  ContactsGroupUpdateSchema,
} from '@sara/contracts'
import { requireAuth } from '../middleware/auth'
import {
  ContactGroupError,
  getContactGroupService,
  type ContactGroupService,
} from '../services/contacts/groups/service'

/**
 * Maintained contact groups (owner decision D5, M6).
 *
 * Reads never fail because the migration is missing: they answer `availability: 'schema_pending'`
 * with an unknown count, so nothing here ever shows a group count of 0 that was not counted.
 * Writes are refused with the same named code and HTTP 409, never a 500.
 */

const id = z.string().uuid()
const groupParams = z.strictObject({ groupId: id })
const membershipParams = z.strictObject({ id, groupId: id })
const contactParams = z.strictObject({ id })

function fail(reply: FastifyReply, error: unknown): never | FastifyReply {
  if (error instanceof ContactGroupError)
    return reply.code(error.status).send({ error: { code: error.code, message: error.message } })
  throw error
}

export async function contactGroupRoutes(
  server: FastifyInstance,
  service: ContactGroupService = getContactGroupService()
): Promise<void> {
  server.get('/groups', { preHandler: [requireAuth] }, async (request, reply) => {
    const query = ContactsGroupListQuerySchema.safeParse(request.query)
    if (!query.success) return reply.code(400).send({ error: { code: 'invalid_request' } })
    try {
      return await service.list(request, query.data)
    } catch (error) {
      return fail(reply, error)
    }
  })

  server.post('/groups', { preHandler: [requireAuth] }, async (request, reply) => {
    const body = ContactsGroupCreateSchema.safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: { code: 'invalid_request' } })
    try {
      return reply.code(201).send(await service.create(request, body.data))
    } catch (error) {
      return fail(reply, error)
    }
  })

  server.patch('/groups/:groupId', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = groupParams.safeParse(request.params)
    const body = ContactsGroupUpdateSchema.safeParse(request.body)
    if (!params.success || !body.success)
      return reply.code(400).send({ error: { code: 'invalid_request' } })
    try {
      return await service.update(request, params.data.groupId, body.data)
    } catch (error) {
      return fail(reply, error)
    }
  })

  server.get('/groups/:groupId/members', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = groupParams.safeParse(request.params)
    const query = ContactsGroupPageQuerySchema.safeParse(request.query)
    if (!params.success || !query.success)
      return reply.code(400).send({ error: { code: 'invalid_request' } })
    try {
      return await service.members(request, params.data.groupId, query.data)
    } catch (error) {
      return fail(reply, error)
    }
  })

  server.get('/:id/groups', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = contactParams.safeParse(request.params)
    const query = ContactsGroupPageQuerySchema.safeParse(request.query)
    if (!params.success || !query.success)
      return reply.code(400).send({ error: { code: 'invalid_request' } })
    try {
      return await service.forContact(request, params.data.id, query.data)
    } catch (error) {
      return fail(reply, error)
    }
  })

  server.put('/:id/groups/:groupId', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = membershipParams.safeParse(request.params)
    if (!params.success) return reply.code(400).send({ error: { code: 'invalid_request' } })
    try {
      return await service.setMembership(request, params.data.id, params.data.groupId, true)
    } catch (error) {
      return fail(reply, error)
    }
  })

  server.delete('/:id/groups/:groupId', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = membershipParams.safeParse(request.params)
    if (!params.success) return reply.code(400).send({ error: { code: 'invalid_request' } })
    try {
      return await service.setMembership(request, params.data.id, params.data.groupId, false)
    } catch (error) {
      return fail(reply, error)
    }
  })
}
