import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { requireServiceRoleKey, requestPresentsServiceRoleKey } from '../security/serviceRoleKey'
import { getDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { runWithHumanSendClick } from '../services/outbound/delivery/HumanSendApproval'
import { outboundSendService } from '../services/OutboundSendService'
import { OutboundDraftSendSchema, OutboundSendListQuerySchema } from '@sara/contracts'
import { outboundDraftService } from '../services/outbound/drafts/OutboundDraftService'
import { outboundDeliveryCommands } from '../services/outbound/delivery/OutboundDeliveryCommands'
import { isOutboundDrainActivated } from '../services/outbound/delivery/OutboundSendDrain'
import { OUTBOUND_SEND_PERMISSION } from '../services/outbound/capabilities/senderState'
import { draftRouteError, outboundDraftRoutes } from './outbound-drafts'
import { outboundDeliveryRoutes } from './outbound-delivery'

const ProcessSchema = z.object({
  limit: z.number().int().positive().max(100).optional(),
})

/**
 * Processing the queue sends real mail. Like the heartbeat drain it stays off until delivery is
 * activated for this environment (owner decision D8), so no request can bypass that decision.
 */
function deliveryNotActivated(reply: FastifyReply) {
  return reply.status(409).send({
    error: {
      code: 'OUTBOUND_DELIVERY_NOT_ACTIVATED',
      message: 'Mail delivery is not activated in this environment',
      reason_code: 'drain_not_enabled',
    },
  })
}

export async function outboundSendRoutes(fastify: FastifyInstance) {
  await outboundDraftRoutes(fastify)
  await outboundDeliveryRoutes(fastify)
  // Planned consumer: docs/2026-02-27-telegram-chat-integration-spec.md (outbound delivery).
  fastify.post(
    OUTBOUND_SEND_PERMISSION.path,
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = request.tenantId!
      const userId = request.user!.id
      const parsed = OutboundDraftSendSchema.extend({ draft_id: z.string().uuid() }).safeParse(
        request.body
      )
      if (!parsed.success) {
        return reply.status(400).send({ error: { code: 'INVALID_SEND_REQUEST' } })
      }
      const body = parsed.data
      const source = String(request.source ?? request.headers['x-source'] ?? '').toLowerCase()
      const actor = request.actorTypeHeader ?? request.headers['x-actor-type']
      // Headers can deny, never grant. The identity above comes from requireAuth's verified
      // user session. Canonical agents have no send tool or access to this click scope.
      if (requestPresentsServiceRoleKey(request) || request.headers['x-service-role-key'] ||
          (actor !== undefined && actor !== 'user') || source.includes('canonical-agent') ||
          source.includes('tool_broker') || source.includes('tool-broker') ||
          getDatabaseTenantContext()?.canonicalAgentOperation) {
        request.log.warn({ event: 'outbound.blocked', tenant_id: tenantId, user_id: userId,
          draft_id: body.draft_id, reason_code: 'human_click_required' }, 'User-session send click required')
        return reply.status(403).send({ error: { code: 'OUTBOUND_BLOCKED', reason_code: 'human_click_required' } })
      }
      try {
        const queued = await runWithHumanSendClick(
          { tenantId, userId, draftId: body.draft_id, requestId: body.request_id },
          () => outboundDraftService.send({ tenantId, userId }, body.draft_id, body)
        )
        return reply.status(202).send(queued)
      } catch (error) {
        return draftRouteError(reply, error)
      }
    }
  )

  fastify.get(
    '/api/outbound/send',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = request.tenantId!
      const userId = request.user!.id
      const parsed = OutboundSendListQuerySchema.safeParse(request.query ?? {})
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ error: { code: 'INVALID_SEND_QUERY', message: 'Invalid request' } })
      }
      const query = parsed.data
      if (query.contact_id) {
        // Presented statuses of the sends drafted for this contact, with exact totals.
        return outboundDeliveryCommands.listForContact(
          { tenantId, userId },
          query.contact_id,
          query.limit || 20,
          {
            ...(query.states ? { states: query.states } : {}),
            ...(query.cursor ? { offset: Number(query.cursor) } : {}),
          }
        )
      }
      if (query.states || query.cursor) {
        return reply.status(400).send({
          error: { code: 'INVALID_SEND_QUERY', message: 'states and cursor need a contact_id' },
        })
      }

      const items = await outboundSendService.list(tenantId, userId, query.limit || 100)
      return { items }
    }
  )

  fastify.post(
    '/api/outbound/send/process',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      if (!isOutboundDrainActivated()) return deliveryNotActivated(reply)
      const tenantId = request.tenantId!
      const userId = request.user!.id
      const body = ProcessSchema.parse((request.body || {}) as Record<string, any>)

      return outboundSendService.processQueued({
        tenant_id: tenantId,
        user_id: userId,
        limit: body.limit || 10,
      })
    }
  )

  fastify.post(
    '/api/outbound/send/process-all',
    {
      preHandler: [requireServiceRoleKey],
    },
    async (request, reply) => {
      if (!isOutboundDrainActivated()) return deliveryNotActivated(reply)
      const body = ProcessSchema.parse((request.body || {}) as Record<string, any>)
      return outboundSendService.processQueued({
        limit: body.limit || 25,
      })
    }
  )
}
