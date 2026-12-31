import Fastify from 'fastify'
import { expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'
import { autonomyRuntimeRoutes } from './autonomy-runtime'

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '00000000-0000-4000-8000-000000000002'
const fixture = createRecordingKysely(() => [{ original_text: 'TEST result' }])

vi.mock('../config/database', () => ({ getDatabase: () => fixture.db }))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: { user?: unknown }) => { request.user = { id: userId, tenant_id: tenantId } },
}))
vi.mock('../middleware/request-context', () => ({}))
vi.mock('../services/AutonomyRuntimeService', () => ({}))
vi.mock('../services/PreparedFeedService', () => ({}))
vi.mock('../services/BSenderLearningService', () => ({}))
vi.mock('../services/AutonomyLoopService', () => ({}))
vi.mock('../services/ActionApprovalService', () => ({}))
vi.mock('../services/DecisionObservationService', () => ({}))
vi.mock('../queues', () => ({}))
vi.mock('../db/repositories/agentSession', () => ({}))
vi.mock('../services/ProactivePolicy', () => ({}))

it('scopes autonomy proposal text to readable sources before applying the page limit', async () => {
  const app = Fastify()
  try {
    await app.register(autonomyRuntimeRoutes)
    const result = await app.inject({ method: 'GET', url: '/api/autonomy/proposals?limit=1' })
    expect(result.statusCode).toBe(200)
    expect(result.json()).toEqual({ proposals: [{ original_text: 'TEST result' }] })
    const { sql, parameters } = fixture.queries[0]!
    expect(parameters).toContain(tenantId)
    expect(parameters).toContain(userId)
    const beforeLimit = sql.split('order by "created_at" desc limit')[0]!
    for (const source of ['source_user_id', 'prepared_feed_item', 'email_message', 'chat_threads', 'no_ai_usage']) {
      expect(beforeLimit).toContain(source)
    }
    expect(parameters.at(-1)).toBe(1)
  } finally {
    await app.close()
  }
})
