import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { policyAssignmentService } from '../services/PolicyAssignmentService'
import { OperationError } from '../utils/errors'

const createAssignmentSchema = z.object({
  principal_type: z.enum(['human', 'agent']),
  principal_id: z.string().uuid(),
  policy_id: z.string().uuid(),
  scope_hat_id: z.string().uuid().nullable().optional(),
})

export async function policyAssignmentRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['policy-assignments'],
        description: 'List policy assignments for tenant',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      return reply.send(await policyAssignmentService.listForTenant(tenantId))
    }
  )

  fastify.post(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['policy-assignments'],
        description: 'Create or update policy assignment for principal',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const body = createAssignmentSchema.parse(request.body || {})

      try {
        const assignment = await policyAssignmentService.upsert({
          tenant_id: tenantId,
          principal_type: body.principal_type,
          principal_id: body.principal_id,
          policy_id: body.policy_id,
          scope_hat_id: body.scope_hat_id ?? null,
        })

        return reply.status(201).send(assignment)
      } catch (error) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              code: error.code,
              message: error.message,
            },
          })
        }
        throw error
      }
    }
  )
}
