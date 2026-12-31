import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { getRequestActorContext } from '../middleware/request-context'
import { deliveryAcceptanceService } from '../services/DeliveryAcceptanceService'
import { OperationError } from '../utils/errors'

const id = z.string().uuid()
const companyParams = z.object({ id })
const decisionParams = z.object({ id, decisionId: id })
const evidenceParams = z.object({ id, evidenceId: id })
const listQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(25),
})
const decisionBody = z.object({
  subject_type: z.enum(['task', 'deliverable']),
  subject_id: id,
  decision: z.enum(['accepted', 'rejected']),
  reason: z.string().max(4000).optional().nullable(),
  accepted_contact_id: id.optional().nullable(),
})
const reasonBody = z.object({ reason: z.string().max(4000).optional().nullable() })
const evidenceBody = z
  .object({
    evidence_type: z.enum(['text', 'email', 'asset', 'note']),
    text_value: z.string().max(20000).optional().nullable(),
    source_id: id.optional().nullable(),
  })
  .superRefine((value, context) => {
    if (value.evidence_type === 'text' && !value.text_value?.trim()) {
      context.addIssue({ code: 'custom', message: 'text_value is required for text evidence' })
    }
    if (value.evidence_type !== 'text' && !value.source_id) {
      context.addIssue({ code: 'custom', message: 'source_id is required for linked evidence' })
    }
  })

function tenantId(request: { tenantId?: string | null }): string {
  if (!request.tenantId) throw new OperationError('Unauthorized', 'UNAUTHORIZED', 401)
  return request.tenantId
}

export async function companyAcceptanceRoutes(fastify: FastifyInstance) {
  fastify.get('/:id/acceptance', { preHandler: [requireAuth] }, async (request) => {
    const params = companyParams.parse(request.params)
    const query = listQuery.parse(request.query)
    return deliveryAcceptanceService.list({
      tenantId: tenantId(request),
      companyId: params.id,
      page: query.page,
      pageSize: query.page_size,
      actor: getRequestActorContext(request, 'api'),
    })
  })

  fastify.post(
    '/:id/acceptance/decisions',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const params = companyParams.parse(request.params)
      const body = decisionBody.parse(request.body)
      const result = await deliveryAcceptanceService.decide({
        tenantId: tenantId(request),
        companyId: params.id,
        subjectType: body.subject_type,
        subjectId: body.subject_id,
        decision: body.decision,
        reason: body.reason,
        acceptedContactId: body.accepted_contact_id,
        actor: getRequestActorContext(request, 'api'),
      })
      return reply.status(201).send(result)
    }
  )

  fastify.post(
    '/:id/acceptance/decisions/:decisionId/revoke',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const params = decisionParams.parse(request.params)
      const body = reasonBody.parse(request.body ?? {})
      const result = await deliveryAcceptanceService.revoke({
        tenantId: tenantId(request),
        companyId: params.id,
        decisionId: params.decisionId,
        reason: body.reason,
        actor: getRequestActorContext(request, 'api'),
      })
      return reply.status(201).send(result)
    }
  )

  fastify.post(
    '/:id/acceptance/decisions/:decisionId/evidence',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const params = decisionParams.parse(request.params)
      const body = evidenceBody.parse(request.body)
      const result = await deliveryAcceptanceService.addEvidence({
        tenantId: tenantId(request),
        companyId: params.id,
        decisionId: params.decisionId,
        evidenceType: body.evidence_type,
        textValue: body.text_value,
        sourceId: body.source_id,
        actor: getRequestActorContext(request, 'api'),
      })
      return reply.status(201).send(result)
    }
  )

  fastify.post(
    '/:id/acceptance/evidence/:evidenceId/revoke',
    { preHandler: [requireAuth] },
    async (request) => {
      const params = evidenceParams.parse(request.params)
      const body = reasonBody.parse(request.body ?? {})
      return deliveryAcceptanceService.revokeEvidence({
        tenantId: tenantId(request),
        companyId: params.id,
        evidenceId: params.evidenceId,
        reason: body.reason,
        actor: getRequestActorContext(request, 'api'),
      })
    }
  )
}
