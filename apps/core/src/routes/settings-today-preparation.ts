import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { TodayPreparationUpdateSchema } from '@sara/contracts'
import { z } from 'zod'

import { requireAuth, setProtectedResponseNoStore } from '../middleware/auth'
import { getRequestActorContext } from '../middleware/request-context'
import { requireWorkspaceSettingsAdmin } from '../middleware/settingsCapabilities'
import { guestAccessService } from '../services/GuestAccessService'
import { todayPreparationSettingsService } from '../services/lagebild/TodayPreparation'
import { TenantSettingMutationError } from '../services/TenantSettingsService'
import { OperationError } from '../utils/errors'

/** "Heute im Hintergrund vorbereiten": an administrator of the workspace decides for whom. */
export async function settingsTodayPreparationRoutes(fastify: FastifyInstance): Promise<void> {
  const admin = { preHandler: [requireAuth, requireWorkspaceSettingsAdmin], schema: { tags: ['settings'] } }
  const answer = (handle: (tenantId: string, userId: string, request: FastifyRequest) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      setProtectedResponseNoStore(reply)
      const refuse = (status: number, code: string, message: string) => reply.status(status).send({ error: { code, message } })
      try {
        return await handle(request.tenantId!, request.user!.id, request)
      } catch (error) {
        if (error instanceof z.ZodError) return refuse(400, 'VALIDATION_ERROR', 'Invalid request')
        if (error instanceof TenantSettingMutationError && error.code === 'STALE_SETTING_REVISION') return refuse(409, error.code, error.message)
        if (error instanceof OperationError) return refuse(error.statusCode, error.code, error.message)
        throw error
      }
    }
  fastify.get('/api/settings/today-preparation', admin, answer((tenantId) => todayPreparationSettingsService.read(tenantId)))
  fastify.patch('/api/settings/today-preparation', admin, answer(async (tenantId, userId, request) => {
    // The person himself, signed in and present: no guest and no AI employee on his behalf.
    await guestAccessService.assertOwnDecision(userId, 'setting')
    return todayPreparationSettingsService.update(tenantId, userId, TodayPreparationUpdateSchema.parse(request.body), getRequestActorContext(request, 'settings'))
  }))
}
