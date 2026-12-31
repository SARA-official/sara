import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { getPlatformAdminDatabaseStrict, PlatformAdminPoolUnavailableError } from '../config/platform-admin-pool'
import { requireAuth, requirePlatformAdmin } from '../middleware/auth'
import { onboardingPromptSettingKey, onboardingPromptValue, readOnboardingPromptSettings } from '../onboarding/onboardingPromptSettings'
import { PlatformControlSettingError, PlatformControlSettingsService } from '../settings/PlatformControlSettingsService'

const route = '/api/admin/runtime-settings/onboarding'
const admin = { preHandler: [requireAuth, requirePlatformAdmin] }
const updateSchema = z.object({
  prompt: onboardingPromptValue,
  expected_revision: z.number().int().nonnegative(),
  reason: z.string().trim().min(3).max(500),
}).strict()

export function registerAdminOnboardingPrompt(fastify: FastifyInstance) {
  fastify.get(route, admin, async (_request, reply) => {
    reply.header('Cache-Control', 'private, no-store')
    return readOnboardingPromptSettings()
  })

  fastify.patch(route, admin, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store')
    const parsed = updateSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ code: 'INVALID_ONBOARDING_PROMPT' })
    try {
      const { db } = getPlatformAdminDatabaseStrict()
      const { prompt, expected_revision, reason } = parsed.data
      const result = await new PlatformControlSettingsService(db).update({
        key: onboardingPromptSettingKey,
        value: { prompt },
        expectedRevision: expected_revision,
        reason,
        actorId: request.user!.id,
        requestId: request.id,
      })
      return { prompt: result.value.prompt, revision: result.revision }
    } catch (error) {
      if (error instanceof PlatformAdminPoolUnavailableError) return reply.code(error.statusCode).send({ code: error.code })
      if (error instanceof PlatformControlSettingError && error.code === 'STALE_SETTING_REVISION') {
        return reply.code(409).send({ code: error.code })
      }
      throw error
    }
  })
}
