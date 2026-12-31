import { runWithHumanOutboundControl } from '../services/outbound/delivery/HumanSendApproval'
import { requestPresentsServiceRoleKey } from '../security/serviceRoleKey'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  OutboundAttachmentCandidatesQuerySchema,
  OutboundCapabilitiesQuerySchema,
  OutboundSendCommandSchema,
  OutboundSendReconcileSchema,
  OutboundSendRetrySchema,
} from '@sara/contracts'
import { requireAuth } from '../middleware/auth'
import { OutboundSendCommandError } from '../services/OutboundSendService'
import { outboundCapabilityService } from '../services/outbound/capabilities/OutboundCapabilityService'
import { outboundDeliveryCommands } from '../services/outbound/delivery/OutboundDeliveryCommands'

const IdParams = z.object({ id: z.string().uuid() })

export function outboundCommandRouteError(reply: FastifyReply, error: unknown) {
  if (error instanceof OutboundSendCommandError) {
    return reply.status(error.statusCode).send({
      error: { code: error.code, message: error.message, ...error.details },
    })
  }
  throw error
}

function invalid(reply: FastifyReply, code: string) {
  return reply.status(400).send({ error: { code, message: 'Invalid request' } })
}

/**
 * Capability, delivery status and human commands for outbound mail. Tenant and user always come
 * from the authenticated request; nothing here contacts a mail provider.
 */
async function requireHumanCommand(request: FastifyRequest, reply: FastifyReply) {
  const actor = request.actorTypeHeader ?? request.headers['x-actor-type']
  const source = String(request.source ?? request.headers['x-source'] ?? '').toLowerCase()
  if (requestPresentsServiceRoleKey(request) || request.headers['x-service-role-key'] ||
      actor !== undefined && actor !== 'user' || source.includes('canonical-agent') ||
      source.includes('tool-broker') || source.includes('tool_broker'))
    return reply.status(403).send({ error: { code: 'OUTBOUND_HUMAN_COMMAND_REQUIRED', reason_code: 'human_command_required' } })
}

export async function outboundDeliveryRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/api/outbound/capabilities',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const parsed = OutboundCapabilitiesQuerySchema.safeParse(request.query ?? {})
      if (!parsed.success) return invalid(reply, 'INVALID_CAPABILITY_QUERY')
      const actor = { tenantId: request.tenantId!, userId: request.user!.id }
      return outboundCapabilityService.read(actor, {
        contactId: parsed.data.contact_id,
        draftId: parsed.data.draft_id,
      })
    }
  )

  fastify.get(
    '/api/outbound/attachment-candidates',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const parsed = OutboundAttachmentCandidatesQuerySchema.safeParse(request.query ?? {})
      if (!parsed.success) return invalid(reply, 'INVALID_ATTACHMENT_QUERY')
      const actor = { tenantId: request.tenantId!, userId: request.user!.id }
      return outboundCapabilityService.attachmentCandidates(actor, parsed.data)
    }
  )

  fastify.get('/api/outbound/send/:id', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = IdParams.safeParse(request.params)
    if (!params.success) return invalid(reply, 'INVALID_SEND_ID')
    const actor = { tenantId: request.tenantId!, userId: request.user!.id }
    try {
      return await outboundDeliveryCommands.status(actor, params.data.id)
    } catch (error) {
      return outboundCommandRouteError(reply, error)
    }
  })

  fastify.post(
    '/api/outbound/send/:id/cancel',
    { preHandler: [requireAuth, requireHumanCommand] },
    async (request, reply) => {
      const params = IdParams.safeParse(request.params)
      const body = OutboundSendCommandSchema.safeParse(request.body ?? {})
      if (!params.success || !body.success) return invalid(reply, 'INVALID_CANCEL_REQUEST')
      const actor = { tenantId: request.tenantId!, userId: request.user!.id }
      try {
        return await runWithHumanOutboundControl({ ...actor, sendId: params.data.id, action: 'cancel' },
          () => outboundDeliveryCommands.cancel(actor, params.data.id))
      } catch (error) {
        return outboundCommandRouteError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/outbound/send/:id/reconcile',
    { preHandler: [requireAuth, requireHumanCommand] },
    async (request, reply) => {
      const params = IdParams.safeParse(request.params)
      const body = OutboundSendReconcileSchema.safeParse(request.body)
      if (!params.success || !body.success) return invalid(reply, 'INVALID_RECONCILE_REQUEST')
      const actor = { tenantId: request.tenantId!, userId: request.user!.id }
      try {
        return await runWithHumanOutboundControl({ ...actor, sendId: params.data.id, action: 'reconcile' },
          () => outboundDeliveryCommands.reconcile(actor, params.data.id, body.data))
      } catch (error) {
        return outboundCommandRouteError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/outbound/send/:id/retry',
    { preHandler: [requireAuth, requireHumanCommand] },
    async (request, reply) => {
      const params = IdParams.safeParse(request.params)
      const body = OutboundSendRetrySchema.safeParse(request.body ?? {})
      if (!params.success || !body.success) return invalid(reply, 'INVALID_RETRY_REQUEST')
      const actor = { tenantId: request.tenantId!, userId: request.user!.id }
      try {
        return await runWithHumanOutboundControl({ ...actor, sendId: params.data.id, action: 'retry' },
          () => outboundDeliveryCommands.retry(actor, params.data.id, body.data))
      } catch (error) {
        return outboundCommandRouteError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/outbound/send/:id/reopen',
    { preHandler: [requireAuth, requireHumanCommand] },
    async (request, reply) => {
      const params = IdParams.safeParse(request.params)
      const body = OutboundSendCommandSchema.safeParse(request.body ?? {})
      if (!params.success || !body.success) return invalid(reply, 'INVALID_REOPEN_REQUEST')
      const actor = { tenantId: request.tenantId!, userId: request.user!.id }
      try {
        return await runWithHumanOutboundControl({ ...actor, sendId: params.data.id, action: 'reopen' },
          () => outboundDeliveryCommands.reopenDraft(actor, params.data.id))
      } catch (error) {
        return outboundCommandRouteError(reply, error)
      }
    }
  )
}
