import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { requireWorkspaceModulesManage } from '../middleware/settingsCapabilities'
import { isModuleKey, moduleSettingsService } from '../services/ModuleSettingsService'
import { OperationError } from '../utils/errors'

const modulePatchSchema = z.object({
  active: z.boolean().optional(),
  show: z.boolean().optional(),
  placement: z.enum(['top', 'more']).optional(),
})

const modulesSettingsPatchSchema = z.object({
  modules: z.record(z.string(), modulePatchSchema).optional(),
  order: z
    .array(z.string())
    .transform((order) => order.filter(isModuleKey))
    .optional(),
})

const getModulesSettingsSchema = {
  tags: ['User Settings'],
  summary: 'Get tenant modules settings',
}

const updateModulesSettingsSchema = {
  tags: ['User Settings'],
  summary: 'Update tenant modules settings',
}

export async function modulesSettingsRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/settings/modules',
    {
      preHandler: [requireAuth],
      schema: getModulesSettingsSchema,
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const tenantId = request.user?.tenant_id || request.tenantId

      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      try {
        const result = await moduleSettingsService.getSettings(tenantId)
        return reply.send(result)
      } catch (error) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({ error: error.message, code: error.code })
        }

        request.log.error({ error }, 'Failed to load modules settings')
        return reply.status(500).send({ error: 'Failed to load modules settings' })
      }
    }
  )

  fastify.patch(
    '/api/settings/modules',
    {
      preHandler: [requireAuth, requireWorkspaceModulesManage],
      schema: updateModulesSettingsSchema,
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const tenantId = request.user?.tenant_id || request.tenantId

      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const parsed = modulesSettingsPatchSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid modules settings payload',
          details: parsed.error.issues,
        })
      }

      try {
        const result = await moduleSettingsService.updateSettings(tenantId, {
          modules: parsed.data.modules,
          order: parsed.data.order,
        })
        return reply.send(result)
      } catch (error) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({ error: error.message, code: error.code })
        }

        request.log.error({ error }, 'Failed to update modules settings')
        return reply.status(500).send({ error: 'Failed to update modules settings' })
      }
    }
  )
}
