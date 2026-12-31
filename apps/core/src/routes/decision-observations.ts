import type { FastifyInstance } from 'fastify'
import { z } from 'zod'

import { requireAuth } from '../middleware/auth'
import {
  DECISION_OBSERVATION_LIST_SCHEMA,
  decisionObservationService,
  type DecisionObservationService,
} from '../services/DecisionObservationService'

const listQuerySchema = z
  .object({ limit: z.coerce.number().int().min(1).max(100).default(50) })
  .strict()

export interface DecisionObservationRoutesOptions {
  service?: Pick<DecisionObservationService, 'list'>
  authPreHandler?: typeof requireAuth
}

export async function decisionObservationRoutes(
  fastify: FastifyInstance,
  options: DecisionObservationRoutesOptions = {}
): Promise<void> {
  const service = options.service ?? decisionObservationService
  const authPreHandler = options.authPreHandler ?? requireAuth

  fastify.get(
    '/api/decision-observations',
    {
      preHandler: [authPreHandler],
      schema: {
        tags: ['review-center'],
        summary: 'List tenant-scoped decision observations newest first',
      },
    },
    async (request, reply) => {
      if (!request.tenantId || !request.user?.id) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const query = listQuerySchema.parse(request.query ?? {})
      const observations = await service.list({ tenantId: request.tenantId, limit: query.limit })
      return reply.send({
        schema: DECISION_OBSERVATION_LIST_SCHEMA,
        observations: observations.map((observation) => ({
          decision_id: observation.decisionId,
          family: observation.family,
          occurred_at: observation.occurredAt.toISOString(),
          actual_choice: observation.actualChoice,
          object_refs: observation.objectRefs,
        })),
      })
    }
  )
}
