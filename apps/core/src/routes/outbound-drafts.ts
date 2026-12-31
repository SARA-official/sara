import { requestPresentsServiceRoleKey } from '../security/serviceRoleKey'
import { MailComposeError } from '../ai-employees/canonical/sources/mail-compose/errors'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import {
  OutboundDraftCreateSchema,
  OutboundDraftDiscardSchema,
  OutboundDraftListQuerySchema,
  OutboundDraftPatchSchema,
} from '@sara/contracts'
import { requireAuth } from '../middleware/auth'
import { DraftError, outboundDraftService } from '../services/outbound/drafts/OutboundDraftService'

const IdParams = z.object({ id: z.string().uuid() })

export function draftRouteError(reply: FastifyReply, error: unknown) {
  if (error instanceof MailComposeError) return reply.status(error.status).send({ error: { code: error.code, message: error.message } })
  if (error instanceof DraftError) {
    return reply.status(error.statusCode).send({
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
    })
  }
  throw error
}

export async function outboundDraftRoutes(fastify: FastifyInstance) {
  const fromMessage = z.object({ message_id: z.string().uuid(),
    kind: z.enum(['reply', 'reply_all', 'forward']), request_id: z.string().uuid() }).strict()
  fastify.post('/api/outbound/drafts/from-message', { preHandler: [requireAuth] }, async (request, reply) => {
    const input = fromMessage.safeParse(request.body)
    if (!input.success) return reply.status(400).send({ error: { code: 'INVALID_REPLY_REQUEST' } })
    try {
      return reply.status(201).send(await outboundDraftService.createFromMessage(
        { tenantId: request.tenantId!, userId: request.user!.id }, input.data))
    } catch (error) { return draftRouteError(reply, error) }
  })

  fastify.post('/api/outbound/drafts', { preHandler: [requireAuth] }, async (request, reply) => {
    const actor = { tenantId: request.tenantId!, userId: request.user!.id }
    const input = OutboundDraftCreateSchema.parse(request.body)
    try {
      return reply.status(201).send(await outboundDraftService.create(actor, input))
    } catch (error) {
      return draftRouteError(reply, error)
    }
  })

  fastify.get('/api/outbound/drafts', { preHandler: [requireAuth] }, async (request, reply) => {
    const actor = { tenantId: request.tenantId!, userId: request.user!.id }
    const parsed = OutboundDraftListQuerySchema.safeParse(request.query ?? {})
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: { code: 'INVALID_DRAFT_QUERY', message: 'Invalid request' } })
    }
    return outboundDraftService.listPage(actor, {
      limit: parsed.data.limit,
      contactId: parsed.data.contact_id,
      cursor: parsed.data.cursor,
    })
  })

  const versionsQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.coerce.number().int().positive().optional() }).strict()
  fastify.get('/api/outbound/drafts/:id/versions', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = IdParams.safeParse(request.params), query = versionsQuery.safeParse(request.query ?? {})
    if (!params.success || !query.success) return reply.status(400).send({ error: { code: 'INVALID_VERSION_REQUEST' } })
    reply.header('Cache-Control', 'no-store')
    try { return await outboundDraftService.versions({ tenantId: request.tenantId!, userId: request.user!.id }, params.data.id, query.data) }
    catch (error) { return draftRouteError(reply, error) }
  })
  const revisionBody = z.object({ expected_version: z.number().int().positive(), request_id: z.string().uuid(),
    instruction: z.string().trim().min(1) }).strict()
  fastify.post('/api/outbound/drafts/:id/revise', { preHandler: [requireAuth] }, async (request, reply) => {
    const source = String(request.source ?? '').toLowerCase()
    if (requestPresentsServiceRoleKey(request) || request.headers['x-service-role-key'] ||
        request.actorTypeHeader && request.actorTypeHeader !== 'user' || source.includes('canonical-agent') || source.includes('tool-broker') || source.includes('tool_broker'))
      return reply.status(403).send({ error: { code: 'REVISION_REQUIRES_HUMAN' } })
    const params = IdParams.safeParse(request.params), body = revisionBody.safeParse(request.body)
    if (!params.success || !body.success) return reply.status(400).send({ error: { code: 'INVALID_REVISION_REQUEST' } })
    reply.header('Cache-Control', 'no-store')
    try { return await outboundDraftService.requestSaraRevision({ tenantId: request.tenantId!, userId: request.user!.id }, params.data.id, body.data) }
    catch (error) { return draftRouteError(reply, error) }
  })

  fastify.get('/api/outbound/drafts/:id', { preHandler: [requireAuth] }, async (request, reply) => {
    const actor = { tenantId: request.tenantId!, userId: request.user!.id }
    const { id } = IdParams.parse(request.params)
    try {
      return await outboundDraftService.get(actor, id)
    } catch (error) {
      return draftRouteError(reply, error)
    }
  })

  fastify.patch(
    '/api/outbound/drafts/:id',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const actor = { tenantId: request.tenantId!, userId: request.user!.id }
      const { id } = IdParams.parse(request.params)
      const input = OutboundDraftPatchSchema.parse(request.body)
      try {
        return await outboundDraftService.patch(actor, id, input)
      } catch (error) {
        return draftRouteError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/outbound/drafts/:id/discard',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const actor = { tenantId: request.tenantId!, userId: request.user!.id }
      const { id } = IdParams.parse(request.params)
      const input = OutboundDraftDiscardSchema.parse(request.body)
      try {
        return await outboundDraftService.discard(actor, id, input)
      } catch (error) {
        return draftRouteError(reply, error)
      }
    }
  )
}
