import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { EmailIndexReleaseSettingsService, emailIndexReleaseSettingsSchema } from '../services/email-index/EmailIndexReleaseSettings'
import {
  inboundEmailExpertSettingsPatchRequestSchema,
  inboundEmailMessagesQuerySchema,
  inboundEmailSimulateRequestSchema,
  inboundEmailSummaryQuerySchema,
} from '@sara/contracts'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'

import { AuthorityDeliveryPolicyService, authorityDeliverySendersSchema } from '../services/AuthorityDeliveryPolicyService'
import { requireAuth } from '../middleware/auth'
import {
  InboundEmailCursorError,
  inboundEmailPresentationService,
} from '../services/InboundEmailPresentationService'
import { inboundEmailExpertSettingsService } from '../services/InboundEmailExpertSettingsService'
import { inboundEmailRulesService } from '../services/InboundEmailRulesService'
import { OperationError } from '../utils/errors'

/**
 * The canonical inbound email rating surface (`docs/email-inbound/specs/ui/inbound-email-rating.md`
 * §7). These endpoints merge the intake check, the topic match and the rating server-side so the
 * UI issues one request per view and never composes the per-lane endpoints — which is what keeps
 * the lane vocabulary, and the pending P3 rename wave, out of the frontend.
 *
 * This is a presentation layer, not a second decision path. Every handler reads stored rows or
 * user settings through the services that own them; none of them decides anything.
 *
 * Authorisation is the mailbox owner's, exactly like the existing settings routes: `requireAuth`
 * plus the tenant from the request context. There is deliberately no admin capability here — the
 * rules are personal (§6.4, §10.4), and the operator surface keeps its own guarded routes.
 */
export async function inboundEmailSettingsRoutes(fastify: FastifyInstance) {
  /**
   * Resolve the mailbox owner. The `request.tenantId || request.user?.tenant_id` order is fixed
   * by a route contract test — the reverse lets a stale token tenant win over the resolved one.
   */
  function identify(
    request: FastifyRequest,
    reply: FastifyReply
  ): { tenantId: string; userId: string } | null {
    const userId = request.user?.id
    const tenantId = request.tenantId || request.user?.tenant_id
    if (!userId || !tenantId) {
      reply.status(401).send({ error: 'Unauthorized' })
      return null
    }
    return { tenantId, userId }
  }

  /**
   * Errors carry their own status and code. A cursor the client cannot have produced is the
   * client's problem (400); anything unlabelled is ours (500) and never leaks its message.
   */
  function fail(reply: FastifyReply, error: unknown, fallback: string): FastifyReply {
    if (error instanceof InboundEmailCursorError) {
      return reply.status(400).send({ error: error.message, code: error.code })
    }
    if (error instanceof OperationError) {
      return reply.status(error.statusCode).send({ error: error.message, code: error.code })
    }
    fastify.log.error({ err: error }, fallback)
    return reply.status(500).send({ error: fallback, code: 'INBOUND_EMAIL_REQUEST_FAILED' })
  }

  const indexReleaseSettings=new EmailIndexReleaseSettingsService()
  fastify.get('/api/users/settings/inbound-email/index-release',{preHandler:[requireAuth]},async(request,reply)=>{
    const owner=identify(request,reply);if(!owner)return reply
    try{return reply.send(await runWithDatabaseTenantContext({...owner,tenantRole:'user',isPlatformAdmin:false},()=>indexReleaseSettings.read(owner)))}catch(error){return fail(reply,error,'Unable to read historical mail release settings.')}
  })
  fastify.put('/api/users/settings/inbound-email/index-release',{preHandler:[requireAuth]},async(request,reply)=>{
    const owner=identify(request,reply);if(!owner)return reply
    const body=z.object({settings:emailIndexReleaseSettingsSchema,expected_revision:z.string().regex(/^[a-f0-9]{64}$/)}).strict().safeParse(request.body)
    if(!body.success)return reply.status(400).send({error:'Invalid historical mail release settings.'})
    try{return reply.send(await runWithDatabaseTenantContext({...owner,tenantRole:'user',isPlatformAdmin:false},()=>indexReleaseSettings.update(owner,body.data.settings,body.data.expected_revision)))}
    catch(error){if(error instanceof Error && error.message==='EMAIL_INDEX_RELEASE_FOLDER_FORBIDDEN')return reply.status(403).send({error:'Mailbox folder access required.'})
      return fail(reply,error,'Unable to save historical mail release settings.')}
  })

  const authorityPolicy = new AuthorityDeliveryPolicyService()
  fastify.get('/api/users/settings/inbound-email/authority-delivery', { preHandler: [requireAuth] }, async (request, reply) => {
    const owner = identify(request, reply)
    if (!owner) return reply
    try { return reply.send(await authorityPolicy.getView(owner)) }
    catch (error) { return fail(reply, error, 'Unable to load authority delivery settings.') }
  })
  fastify.patch('/api/users/settings/inbound-email/authority-delivery', { preHandler: [requireAuth] }, async (request, reply) => {
    const owner = identify(request, reply)
    if (!owner) return reply
    const body = z.object({ senders: authorityDeliverySendersSchema, expected_revision: z.string().regex(/^[a-f0-9]{64}$/) }).strict().safeParse(request.body)
    if (!body.success) return reply.status(400).send({ error: 'Invalid authority delivery settings.' })
    try { return reply.send(await authorityPolicy.update(owner, body.data.senders, body.data.expected_revision)) }
    catch (error) { return fail(reply, error, 'Unable to save authority delivery settings.') }
  })

  const classificationPageSchema = z
    .object({
      limit: z.coerce.number().int().min(1).max(100).default(50),
      offset: z.coerce.number().int().min(0).default(0),
    })
    .strict()
  const classificationReasonPatchSchema = z
    .object({
      label: z.string().trim().min(1).optional(),
      sort_order: z.number().int().optional(),
      archived: z.boolean().optional(),
    })
    .strict()
    .refine((body) => Object.keys(body).length > 0, 'No reason changes supplied')

  fastify.get(
    '/api/users/settings/inbound-email/classification-reasons',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const owner = identify(request, reply)
      if (!owner) return reply
      const query = z
        .object({ include_archived: z.enum(['true', 'false']).optional() })
        .strict()
        .safeParse(request.query ?? {})
      if (!query.success) return reply.status(400).send({ error: 'Invalid reason query' })
      try {
        return reply.send(
          await inboundEmailRulesService.getClassificationReasons({
            ...owner,
            includeArchived: query.data.include_archived === 'true',
          })
        )
      } catch (error) {
        return fail(reply, error, 'Unable to load classification reasons.')
      }
    }
  )
  fastify.post(
    '/api/users/settings/inbound-email/classification-reasons',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const owner = identify(request, reply)
      if (!owner) return reply
      const body = z
        .object({ label: z.string().trim().min(1) })
        .strict()
        .safeParse(request.body)
      if (!body.success) return reply.status(400).send({ error: 'Invalid reason payload' })
      try {
        return reply.send(
          await inboundEmailRulesService.addClassificationReason({ ...owner, ...body.data })
        )
      } catch (error) {
        return fail(reply, error, 'Unable to add classification reason.')
      }
    }
  )
  fastify.patch<{ Params: { id: string } }>(
    '/api/users/settings/inbound-email/classification-reasons/:id',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const owner = identify(request, reply)
      if (!owner) return reply
      const id = z.string().uuid().safeParse(request.params.id)
      const body = classificationReasonPatchSchema.safeParse(request.body)
      if (!id.success || !body.success)
        return reply.status(400).send({ error: 'Invalid reason change' })
      try {
        return reply.send(
          await inboundEmailRulesService.patchClassificationReason({
            ...owner,
            reasonId: id.data,
            patch: body.data,
          })
        )
      } catch (error) {
        return fail(reply, error, 'Unable to update classification reason.')
      }
    }
  )
  fastify.get(
    '/api/users/settings/inbound-email/classification-rules',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const owner = identify(request, reply)
      if (!owner) return reply
      const page = classificationPageSchema.safeParse(request.query ?? {})
      if (!page.success)
        return reply.status(400).send({ error: 'Invalid classification rule query' })
      try {
        return reply.send(
          await inboundEmailRulesService.listClassificationRules({ ...owner, ...page.data })
        )
      } catch (error) {
        return fail(reply, error, 'Unable to load your classifications.')
      }
    }
  )
  fastify.post<{ Params: { id: string } }>(
    '/api/users/settings/inbound-email/classification-rules/:id/undo',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const owner = identify(request, reply)
      if (!owner) return reply
      const id = z.string().uuid().safeParse(request.params.id)
      const body = z
        .object({})
        .strict()
        .safeParse(request.body ?? {})
      if (!id.success || !body.success)
        return reply.status(400).send({ error: 'Invalid undo request' })
      try {
        return reply.send(
          await inboundEmailRulesService.undoClassificationRule({ ...owner, ruleId: id.data })
        )
      } catch (error) {
        return fail(reply, error, 'Unable to undo classification rule.')
      }
    }
  )

  fastify.get(
    '/api/users/settings/inbound-email/summary',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const identity = identify(request, reply)
      if (!identity) return reply

      const query = inboundEmailSummaryQuerySchema.safeParse(request.query ?? {})
      if (!query.success) {
        return reply
          .status(400)
          .send({ error: 'Invalid summary query', details: query.error.issues })
      }

      try {
        return reply.send(
          await inboundEmailPresentationService.getSummary({
            ...identity,
            window: query.data.window,
          })
        )
      } catch (error) {
        return fail(reply, error, 'Unable to load the inbound email summary.')
      }
    }
  )

  fastify.get(
    '/api/users/settings/inbound-email/messages',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const identity = identify(request, reply)
      if (!identity) return reply

      const query = inboundEmailMessagesQuerySchema.safeParse(request.query ?? {})
      if (!query.success) {
        return reply
          .status(400)
          .send({ error: 'Invalid message query', details: query.error.issues })
      }

      try {
        return reply.send(
          await inboundEmailPresentationService.listMessages({ ...identity, ...query.data })
        )
      } catch (error) {
        return fail(reply, error, 'Unable to load recent mail.')
      }
    }
  )

  fastify.get<{ Params: { emailId: string } }>(
    '/api/users/settings/inbound-email/messages/:emailId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const identity = identify(request, reply)
      if (!identity) return reply

      try {
        const detail = await inboundEmailPresentationService.getMessageDetail({
          ...identity,
          emailId: request.params.emailId,
        })
        // A message that does not exist for this mailbox owner is indistinguishable from one that
        // never existed. That is intentional: it tells a caller nothing about another tenant.
        if (!detail) return reply.status(404).send({ error: 'Message not found' })
        return reply.send(detail)
      } catch (error) {
        return fail(reply, error, 'Unable to load this message.')
      }
    }
  )

  fastify.get(
    '/api/users/settings/inbound-email/expert',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const identity = identify(request, reply)
      if (!identity) return reply

      try {
        return reply.send(await inboundEmailExpertSettingsService.getSettings(identity))
      } catch (error) {
        return fail(reply, error, 'Unable to load inbound email expert settings.')
      }
    }
  )

  fastify.patch(
    '/api/users/settings/inbound-email/expert',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const identity = identify(request, reply)
      if (!identity) return reply

      const parsed = inboundEmailExpertSettingsPatchRequestSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ error: 'Invalid expert settings payload', details: parsed.error.issues })
      }

      try {
        return reply.send(
          await inboundEmailExpertSettingsService.patchSettings({
            ...identity,
            request: parsed.data,
          })
        )
      } catch (error) {
        return fail(reply, error, 'Unable to save inbound email expert settings.')
      }
    }
  )

  fastify.get(
    '/api/users/settings/inbound-email/rules',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const identity = identify(request, reply)
      if (!identity) return reply

      try {
        return reply.send(await inboundEmailRulesService.getRules(identity))
      } catch (error) {
        return fail(reply, error, 'Unable to load your rules.')
      }
    }
  )

  fastify.patch(
    '/api/users/settings/inbound-email/rules',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const identity = identify(request, reply)
      if (!identity) return reply

      try {
        // The service parses the patch strictly: an unknown key is rejected rather than ignored,
        // which is what keeps the operational settings this surface exposes read-only.
        return reply.send(
          await inboundEmailRulesService.patchRules({ ...identity, patch: request.body })
        )
      } catch (error) {
        return fail(reply, error, 'Unable to save your rules.')
      }
    }
  )

  fastify.post(
    '/api/users/settings/inbound-email/rules/simulate',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const identity = identify(request, reply)
      if (!identity) return reply

      const parsed = inboundEmailSimulateRequestSchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ error: 'Invalid simulation request', details: parsed.error.issues })
      }

      try {
        // Non-persisting by construction: the service re-runs the stages that support a preview
        // and reports the ones that do not, rather than approximating them.
        return reply.send(
          await inboundEmailRulesService.simulate({
            ...identity,
            patch: parsed.data.rules,
            draftSettings: parsed.data.draft_settings,
            window: parsed.data.window,
            sampleSize: parsed.data.sample_size,
            cursor: parsed.data.cursor,
            draftFingerprint: parsed.data.draft_fingerprint,
          })
        )
      } catch (error) {
        return fail(reply, error, 'Unable to show what would change.')
      }
    }
  )
}
