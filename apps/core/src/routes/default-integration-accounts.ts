import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'

import { requireAuth } from '../middleware/auth'
import {
  defaultIntegrationAccountService,
  DefaultIntegrationAccountPreferenceError,
  type DefaultIntegrationAccountService,
} from '../services/DefaultIntegrationAccountService'

const AccountSettingsPatch = z
  .object({
    calendar_account_id: z.string().uuid().nullable().optional(),
    mail_account_id: z.string().uuid().nullable().optional(),
    default_board_id: z.string().uuid().nullable().optional(),
  })
  .strict()
  .refine((patch) => Object.keys(patch).length > 0)

function actor(request: FastifyRequest) {
  const tenantId = request.tenantId || request.user?.tenant_id
  const userId = request.user?.id
  if (!tenantId || !userId) throw new Error('Authenticated integration-account owner is missing')
  return { tenantId, userId }
}

function sendPreferenceError(reply: FastifyReply, error: unknown) {
  if (error instanceof DefaultIntegrationAccountPreferenceError) {
    return reply
      .status(error.statusCode)
      .send({ error: { code: error.code, message: error.message } })
  }
  throw error
}

export async function defaultIntegrationAccountRoutes(
  fastify: FastifyInstance,
  options: { service?: DefaultIntegrationAccountService } = {}
) {
  const service = options.service ?? defaultIntegrationAccountService

  fastify.get(
    '/api/integrations/default-accounts',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const owner = actor(request)
        return await service.getSettings(owner.tenantId, owner.userId)
      } catch (error) {
        return sendPreferenceError(reply, error)
      }
    }
  )

  fastify.patch(
    '/api/integrations/default-accounts',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const parsed = AccountSettingsPatch.safeParse(request.body)
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ error: { code: 'INVALID_DEFAULT_ACCOUNT_PATCH', message: 'Invalid request' } })
      }
      try {
        const owner = actor(request)
        return await service.updateSettings(owner.tenantId, owner.userId, parsed.data)
      } catch (error) {
        return sendPreferenceError(reply, error)
      }
    }
  )
}
