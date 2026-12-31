import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { requireWorkspaceSettingsAdmin } from '../middleware/settingsCapabilities'
import { updateChatBehavior } from '../ai-employees/canonical/chatBehavior'
import { TenantSettingMutationError } from '../services/TenantSettingsService'

const updateSchema = z.discriminatedUnion('operation', [
  z
    .object({
      expected_revision: z.number().int().nonnegative(),
      operation: z.literal('set'),
      instruction: z.string().trim().min(1).max(12_000),
      sources: z.object({}).strict(),
      writes: z.object({}).strict(),
    })
    .strict(),
  z
    .object({ expected_revision: z.number().int().nonnegative(), operation: z.literal('reset') })
    .strict(),
])
export async function settingsChatBehaviorRoutes(
  fastify: FastifyInstance,
  options: { update?: typeof updateChatBehavior } = {}
): Promise<void> {
  fastify.put(
    '/api/settings/chat-behavior',
    { preHandler: [requireAuth, requireWorkspaceSettingsAdmin] },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId)
        return reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
      const parsed = updateSchema.safeParse(request.body)
      if (!parsed.success)
        return reply
          .status(400)
          .send({ error: 'Invalid Chat behavior payload', code: 'VALIDATION_ERROR' })
      try {
        return reply.send(
          await (options.update ?? updateChatBehavior)({
            tenantId,
            userId,
            expectedRevision: parsed.data.expected_revision,
            operation: parsed.data.operation,
            ...('instruction' in parsed.data ? { instruction: parsed.data.instruction } : {}),
          })
        )
      } catch (error) {
        if (
          error instanceof TenantSettingMutationError &&
          error.code === 'STALE_SETTING_REVISION'
        ) {
          return reply
            .status(409)
            .send({ error: 'Chat behavior changed', code: 'CHAT_BEHAVIOR_REVISION_CONFLICT' })
        }
        throw error
      }
    }
  )
}
