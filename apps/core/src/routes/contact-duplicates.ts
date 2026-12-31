import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { getDatabase } from '../config/database'
import {
  ContactDuplicateError,
  ContactDuplicateService,
} from '../services/contacts/merge/detection'
import { ContactLabelError } from '../services/contacts/labels/service'

const querySchema = z.strictObject({
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(50),
})
const decisionSchema = z.strictObject({
  contact_ids: z.tuple([z.string().uuid(), z.string().uuid()]),
  input_fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  expected_version: z.number().int().positive().nullable(),
  action: z.enum(['dismiss', 'reopen']),
  reason: z.string().trim().min(1).max(500).optional(),
})

export async function contactDuplicateRoutes(
  server: FastifyInstance,
  options: { service?: ContactDuplicateService } = {}
) {
  const service = options.service ?? new ContactDuplicateService(getDatabase())
  server.get('/duplicates', { preHandler: [requireAuth] }, async (request, reply) => {
    const query = querySchema.safeParse(request.query)
    if (!query.success) return reply.code(400).send({ error: 'invalid_pagination' })
    try {
      const { page, page_size: pageSize } = query.data
      const result = await service.list(request, (page - 1) * pageSize, pageSize)
      return {
        ...result,
        page,
        page_size: pageSize,
        items: result.items.map((item) => ({
          ...item,
          id: item.contact_ids.join(':'),
          input_fingerprint: item.fingerprint,
          confidence: item.confidence >= 0.8 ? 'high' : item.confidence >= 0.5 ? 'medium' : 'low',
          status: item.dismissed ? 'dismissed' : 'pending',
          evidence: item.evidence.map((evidence) => ({
            kind: evidence.rule,
            // Review evidence only: the same address on both, not verified to be one person.
            label:
              evidence.rule === 'external_source'
                ? 'Shared source identity'
                : evidence.rule === 'shared_address'
                  ? 'Same address, not verified'
                  : 'Shared verified channel',
            detail: evidence.ref,
            source_ref: evidence.ref,
          })),
        })),
      }
    } catch (error) {
      if (error instanceof ContactLabelError) {
        return reply.code(error.code === 'unauthorized' ? 401 : 403).send({ error: error.code })
      }
      throw error
    }
  })
  server.post('/duplicates/decisions', { preHandler: [requireAuth] }, async (request, reply) => {
    const body = decisionSchema.safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: 'invalid_request' })
    try {
      return await service.decide(request, {
        contactIds: body.data.contact_ids,
        fingerprint: body.data.input_fingerprint,
        expectedVersion: body.data.expected_version,
        action: body.data.action,
        reason: body.data.reason,
      })
    } catch (error) {
      if (error instanceof ContactLabelError) {
        return reply.code(error.code === 'unauthorized' ? 401 : 403).send({ error: error.code })
      }
      if (error instanceof ContactDuplicateError) {
        return reply.code(error.code === 'conflict' ? 409 : 400).send({ error: error.code })
      }
      throw error
    }
  })
}
