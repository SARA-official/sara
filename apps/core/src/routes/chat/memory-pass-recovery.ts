import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { getDatabase } from '../../config/database'
import { requireAuth } from '../../middleware/auth'
import { ChatMemoryPassRecoveryError, recoverChatMemoryPass } from '../../services/chat/memory-pass/ChatMemoryPassRecovery'

export function registerChatMemoryPassRecoveryRoute(fastify: FastifyInstance) {
  fastify.post('/api/chat/turns/:turnId/memory-pass/recovery', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId, userId = request.user?.id
    if (!tenantId || !userId) return reply.code(401).send({ error: 'Unauthorized' })
    const params = z.object({ turnId: z.string().uuid() }).safeParse(request.params)
    const body = z.object({ repair_rule_from_preference_unit_id: z.string().uuid().optional() }).strict().safeParse(request.body ?? {})
    if (!params.success || !body.success) return reply.code(400).send({ code: 'MEMORY_PASS_RECOVERY_INVALID_REQUEST' })
    try {
      // Repeating the same rule repair request can start another attempt after a failure.
      const result = await recoverChatMemoryPass(getDatabase(), { tenantId, userId, turnId: params.data.turnId,
        repairPreferenceUnitId: body.data.repair_rule_from_preference_unit_id })
      return reply.code('rule_unit_id' in result ? 200 : 202).send(result)
    } catch (error) {
      if (error instanceof ChatMemoryPassRecoveryError)
        return reply.code(error.code === 'MEMORY_PASS_RECOVERY_NOT_FOUND' ? 404 : 409)
          .send({ code: error.code, ...(error.reason ? { reason: error.reason } : {}) })
      throw error
    }
  })
}
