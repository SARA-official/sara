import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { ContactScopeError } from '../services/contacts/read/scope/AuthorizedContactScope'
import {
  ContactWaitingService,
  WaitingWriteError,
} from '../services/contacts/attention/ContactWaitingService'

const id = z.string().uuid()
const params = z.strictObject({ id })
const selection = z.strictObject({
  account_ids: z.array(id).optional(),
  address_ids: z.array(id).optional(),
})
const write = z.strictObject({
  thread_id: id,
  account_id: id,
  value: z.enum(['us', 'them', 'none']),
  owner_ref: z.string().min(1).nullable(),
  reason_code: z.string().min(1),
  evidence_message_ids: z.array(id).min(1),
  expected_version: z.number().int().nonnegative(),
  valid_until: z.string().datetime({ offset: true }).nullable(),
  waiting_since: z.string().datetime({ offset: true }).nullable(),
  next_due_at: z.string().datetime({ offset: true }).nullable(),
})

/** Mounted at /api/contacts after the assessment migration is applied. */
export async function contactWaitingRoutes(
  server: FastifyInstance,
  service: ContactWaitingService
) {
  server.get('/:id/waiting-assessments', { preHandler: [requireAuth] }, async (request, reply) => {
    const parsed = params.safeParse(request.params)
    const query = selection.safeParse(request.query)
    if (!parsed.success || !query.success) return reply.code(400).send({ error: 'invalid_query' })
    try {
      return await service.read(request, parsed.data.id, {
        accountIds: query.data.account_ids,
        addressIds: query.data.address_ids,
      })
    } catch (error) {
      if (error instanceof ContactScopeError)
        return reply
          .code(error.code === 'not_found' ? 404 : error.code === 'unauthorized' ? 401 : 403)
          .send({ error: error.code })
      throw error
    }
  })

  server.post('/:id/waiting-assessments', { preHandler: [requireAuth] }, async (request, reply) => {
    const parsed = params.safeParse(request.params)
    const body = write.safeParse(request.body)
    if (
      !parsed.success ||
      !body.success ||
      (body.success &&
        body.data.valid_until !== null &&
        Date.parse(body.data.valid_until) <= Date.now())
    ) {
      return reply.code(400).send({ error: 'invalid_assessment' })
    }
    try {
      const result = await service.writeManual(request, parsed.data.id, {
        threadId: body.data.thread_id,
        accountId: body.data.account_id,
        value: body.data.value,
        ownerRef: body.data.owner_ref,
        reasonCode: body.data.reason_code,
        evidenceMessageIds: body.data.evidence_message_ids,
        expectedVersion: body.data.expected_version,
        validUntil: body.data.valid_until,
        waitingSince: body.data.waiting_since,
        nextDueAt: body.data.next_due_at,
      })
      return reply.code(201).send(result)
    } catch (error) {
      if (error instanceof ContactScopeError)
        return reply
          .code(error.code === 'not_found' ? 404 : error.code === 'unauthorized' ? 401 : 403)
          .send({ error: error.code })
      if (error instanceof WaitingWriteError)
        return reply
          .code(
            error.code === 'version_conflict' ? 409 : error.code === 'thread_not_found' ? 404 : 400
          )
          .send({ error: error.code })
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === '23505'
      ) {
        return reply.code(409).send({ error: 'version_conflict' })
      }
      throw error
    }
  })
}
