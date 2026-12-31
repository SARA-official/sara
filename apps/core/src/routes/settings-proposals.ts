import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  PROPOSAL_FEATURE_KEYS,
  PROPOSAL_TYPES,
  proposalGovernanceService,
} from '../services/ProposalGovernanceService'
import { requireAuth } from '../middleware/auth'

const uuidSchema = z
  .string()
  .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/)

const featureRuleSchema = z.object({
  enabled: z.boolean().optional(),
  daily_limit: z.number().int().min(0).max(10000).optional(),
  route_limits: z.record(z.string(), z.number().int().min(0).max(10000)).optional(),
  allowed_agent_ids: z.array(uuidSchema).optional(),
  allowed_proposal_types: z.array(z.enum(PROPOSAL_TYPES)).optional(),
})

const proposalAutomationSettingsSchema = z.object({
  global_daily_limit: z.number().int().min(0).max(100000).optional(),
  enforce_policy_scope: z.boolean().optional(),
  features: z.record(z.string(), featureRuleSchema).optional(),
})

export async function proposalSettingsRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/users/settings/proposals',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['User Settings', 'Proposals'],
        summary: 'Get proposal automation settings',
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.user?.tenant_id || request.tenantId

      if (!userId || !tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const settings = await proposalGovernanceService.getSettings(userId, tenantId)
      return reply.send({
        settings,
        feature_keys: PROPOSAL_FEATURE_KEYS,
        proposal_types: PROPOSAL_TYPES,
      })
    }
  )

  fastify.patch(
    '/api/users/settings/proposals',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['User Settings', 'Proposals'],
        summary: 'Update proposal automation settings',
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.user?.tenant_id || request.tenantId

      if (!userId || !tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const parsed = proposalAutomationSettingsSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid settings payload',
          details: parsed.error.issues,
        })
      }

      const settings = await proposalGovernanceService.updateSettings(userId, tenantId, parsed.data)
      return reply.send({
        success: true,
        settings,
      })
    }
  )
}
