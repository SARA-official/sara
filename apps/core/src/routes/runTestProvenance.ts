import type { FastifyRequest } from 'fastify'
import { getDatabase } from '../config/database'
import { CHAT_TEST_ACTOR_PATTERN } from '../ai-employees/types'
import { isPlatformAdmin } from '../middleware/auth'
import { runWithTestProvenance } from '../services/logging/AuditLogService'
import { OperationError } from '../utils/errors'

/** Server-controlled authorization shared by chat and request provenance. */
export async function canMarkTestProvenance(request: FastifyRequest): Promise<boolean> {
  if (!request.user?.id || !request.tenantId) return false
  if (isPlatformAdmin(request.user)) return true
  const setting = await getDatabase().selectFrom('platform_runtime_settings')
    .select('value').where('key', '=', 'chat.test_principals').executeTakeFirst()
  return Array.isArray(setting?.value) && setting.value.includes(request.user.id)
}

/** Same attribution and lane syntax as Chat, without model/route overrides. */
export async function withRequestRunTestProvenance<T>(request: FastifyRequest, work: () => T): Promise<Awaited<T>> {
  const origin = request.headers['x-sara-origin']
  const testActor = request.headers['x-sara-test-actor']
  if (origin === undefined && testActor === undefined) return await runWithTestProvenance(null, work)
  if ((origin !== undefined && origin !== 'acceptance' && origin !== 'lane_test') ||
      (testActor !== undefined && (typeof testActor !== 'string' ||
        testActor.length > 53 || !CHAT_TEST_ACTOR_PATTERN.test(testActor)))) {
    throw new OperationError('Invalid acceptance attribution.', 'VALIDATION_ERROR', 400)
  }
  if (!await canMarkTestProvenance(request) || !request.user?.id || !request.tenantId) {
    throw new OperationError('Only authorized users may mark their own runs.', 'POLICY_VIOLATION', 403)
  }
  return await runWithTestProvenance({
    tenantId: request.tenantId,
    userId: request.user.id,
    run_origin: origin ?? 'acceptance',
    ...(testActor ? { test_actor: testActor } : {}),
  }, work)
}
