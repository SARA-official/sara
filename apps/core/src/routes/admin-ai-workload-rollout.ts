import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth, requirePlatformAdmin } from '../middleware/auth'
import { aiWorkloadRolloutControlService } from '../ai-runtime/workloads/AIWorkloadRolloutControlService'
import { PlatformControlSettingError } from '../settings/PlatformControlSettingsService'

const updateSchema = z
  .object({
    mode: z.enum(['legacy', 'shadow', 'canonical']),
    expected_revision: z.number().int().nonnegative(),
    reason: z.string().trim().min(3).max(500),
  })
  .strict()

export async function adminAIWorkloadRolloutRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/admin/settings/ai/workload-rollout',
    { preHandler: [requireAuth, requirePlatformAdmin] },
    async (_request, reply) => reply.send(await aiWorkloadRolloutControlService.getState())
  )

  fastify.patch(
    '/api/admin/settings/ai/workload-rollout',
    { preHandler: [requireAuth, requirePlatformAdmin] },
    async (request, reply) => {
      const parsed = updateSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid workload rollout update',
          details: parsed.error.flatten(),
        })
      }
      try {
        return reply.send(
          await aiWorkloadRolloutControlService.update({
            mode: parsed.data.mode,
            expectedRevision: parsed.data.expected_revision,
            reason: parsed.data.reason,
            actorId: request.user!.id,
            requestId: request.id,
          })
        )
      } catch (error) {
        const code =
          error && typeof error === 'object' && 'code' in error
            ? String((error as { code?: unknown }).code)
            : null
        if (error instanceof PlatformControlSettingError) {
          return reply.status(409).send({ error: error.message, code: error.code })
        }
        if (code === 'AI_WORKLOAD_SHADOW_PARITY_REQUIRED') {
          return reply.status(409).send({
            error: error instanceof Error ? error.message : 'Shadow parity required',
            code,
            readiness:
              error && typeof error === 'object' && 'readiness' in error
                ? (error as { readiness?: unknown }).readiness
                : undefined,
          })
        }
        throw error
      }
    }
  )
}
