import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { DecisionChoiceSchema, todayEditorialFeedbackRequestSchema, todayKeepAsIsSchema } from '@sara/contracts'
import { requireAuth } from '../middleware/auth'
import { decideFeedbackService } from '../services/DecideFeedbackService'
import { OperationError } from '../utils/errors'

const legacyFeedbackSchema = z.object({
  kind: z.enum(['draft', 'proposal', 'question', 'info']), target_id: z.string().uuid(),
  request_id: z.string().uuid(), text: z.string().optional(),
  ...DecisionChoiceSchema.shape, choice: DecisionChoiceSchema.shape.choice.optional(),
  version: z.number().int().positive().optional(), decision: z.literal('discard').optional(),
}).strict().refine(value => value.kind !== 'draft' || value.version !== undefined)
  .refine(value => !value.decision || value.kind === 'draft' || value.kind === 'proposal')
  .refine(value => value.choice ? value.kind === 'draft' || value.kind === 'proposal' : Boolean(value.text?.trim()))

const keepAsIsFeedbackSchema = z.object({
  kind: z.literal('info'), target_id: z.string().uuid(), request_id: z.string().uuid(),
  keep_as_is: todayKeepAsIsSchema,
}).strict()

export const decideFeedbackRequestSchema = z.union([legacyFeedbackSchema, todayEditorialFeedbackRequestSchema, keepAsIsFeedbackSchema])

export async function decideFeedbackRoutes(app: FastifyInstance) {
  app.post('/api/decide/feedback', { preHandler: [requireAuth] }, async (request, reply) => {
    const parsed = decideFeedbackRequestSchema.safeParse(request.body)
    if (!parsed.success) return reply.status(400).send({ error: { code: 'INVALID_FEEDBACK' } })
    try {
      return await decideFeedbackService.record({ tenantId: request.tenantId!, userId: request.user!.id }, parsed.data)
    } catch (error) {
      if (error instanceof OperationError)
        return reply.status(error.statusCode).send({ error: { code: error.code } })
      throw error
    }
  })
}
