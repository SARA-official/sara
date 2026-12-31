import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { laneA, laneB, laneC, scope } = vi.hoisted(() => ({
  laneA: {
    getSettings: vi.fn(),
    getEffectiveSettings: vi.fn(),
    getConfigHash: vi.fn(),
    getItemDetail: vi.fn(),
    persistQualification: vi.fn(),
  },
  laneB: {
    getSettings: vi.fn(),
    getEffectiveSettings: vi.fn(),
    getConfigHash: vi.fn(),
    getItemDetail: vi.fn(),
    persistSemantic: vi.fn(),
  },
  laneC: {
    getSettings: vi.fn(),
    getConfigHash: vi.fn(),
    getReadiness: vi.fn(),
  },
  scope: {
    getScope: vi.fn(),
    getScopedMessages: vi.fn(),
  },
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    request.user = { id: 'user-1', tenant_id: 'tenant-1' } as FastifyRequest['user']
    request.tenantId = 'tenant-1'
  },
}))

vi.mock('../middleware/settingsCapabilities', () => ({
  requireWorkspaceEmailGateAdmin: async () => undefined,
}))

// importOriginal, not a hand-listed surface. The previous form enumerated the module's exports and
// re-declared `PROCESSING_LOOKBACK_MAX_DAYS: 3650` as a copy, so it broke the moment a new export
// was added (`ABANDONED_LEASE_RECOVERY_MAX_DAYS`) and its copied constant could silently drift from
// the real one. Spreading the real module and overriding only the service keeps the mock about
// transport - the thing this suite actually needs faked - instead of about the export list.
vi.mock('../services/EmailGateLaneAService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/EmailGateLaneAService')>()),
  emailGateLaneAService: laneA,
}))

vi.mock('../services/EmailGateLaneBService', () => ({
  emailGateLaneBService: laneB,
  isSemanticFailureStatus: (status: unknown) =>
    status === 'unavailable' || status === 'pending_retry',
}))

vi.mock('../services/EmailGateLaneCService', () => ({
  emailGateLaneCService: laneC,
}))

vi.mock('../services/EmailGateLaneDService', () => ({
  emailGateLaneDService: {},
}))

vi.mock('../services/EmailGateScopeService', () => ({
  emailGateScopeService: scope,
}))

vi.mock('../services/EmailGateRunService', () => ({
  emailGateRunService: {},
}))

vi.mock('../heartbeat/executors/emailSpamExecutor', () => ({
  executeEmailSpamScan: vi.fn(),
}))

import { emailGateSettingsRoutes } from './settings-email-gate'

async function buildApp() {
  const app = Fastify()
  app.decorateRequest('user', undefined)
  app.decorateRequest('tenantId', undefined)
  await app.register(emailGateSettingsRoutes)
  return app
}

describe('emailGateSettingsRoutes full-run Lane B staleness', () => {
  let app: Awaited<ReturnType<typeof buildApp>>

  beforeEach(async () => {
    vi.clearAllMocks()
    scope.getScope.mockResolvedValue({ only_stale: true })
    scope.getScopedMessages.mockResolvedValue([{ id: 'message-1', spam_state: 'done' }])
    laneA.getSettings.mockResolvedValue({})
    laneA.getEffectiveSettings.mockReturnValue({})
    laneA.getConfigHash.mockReturnValue('lane-a-current')
    laneA.getItemDetail.mockResolvedValue({
      qualification: { config_hash: 'lane-a-current', gate_decision: 'keep_normal' },
    })
    laneB.getSettings.mockResolvedValue({})
    laneB.getEffectiveSettings.mockReturnValue({})
    laneB.getConfigHash.mockReturnValue('lane-b-current')
    laneC.getSettings.mockResolvedValue({})
    laneC.getConfigHash.mockReturnValue('lane-c-current')
    laneC.getReadiness.mockResolvedValue({ ready: false })
    app = await buildApp()
  })

  afterEach(async () => {
    await app.close()
  })

  it.each(['unavailable', 'pending_retry'])(
    'replays a current-hash %s semantic failure in only-stale mode',
    async (semanticStatus) => {
      laneB.getItemDetail.mockResolvedValue({
        semantic: { config_hash: 'lane-b-current', semantic_status: semanticStatus },
      })

      const response = await app.inject({
        method: 'POST',
        url: '/api/users/settings/email-gate/full-run',
      })

      expect(response.statusCode).toBe(200)
      expect(laneB.persistSemantic).toHaveBeenCalledWith({
        tenantId: 'tenant-1',
        userId: 'user-1',
        messageId: 'message-1',
      })
      expect(response.json().totals).toMatchObject({
        lane_b_replayed: 1,
        lane_b_skipped: 0,
      })
    }
  )
})
