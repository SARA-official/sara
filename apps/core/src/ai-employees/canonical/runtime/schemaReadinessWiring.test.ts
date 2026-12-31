import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  resolveReadiness: vi.fn(),
  recoverSteps: vi.fn(),
  processWaits: vi.fn(),
  processResults: vi.fn(),
  processMailboxDeliveries: vi.fn(),
  getDatabase: vi.fn(),
  getQueue: vi.fn(),
}))

vi.mock('../../../config/database', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), getDatabase: mocks.getDatabase }))
vi.mock('../../../queues', () => ({ getAiEmployeeRunQueue: mocks.getQueue }))
vi.mock('../../registry', () => ({
  listRunnableAgentLoopVersions: () => [{ id: 'canonical' }],
  resolveRunnableAgentLoopVersionId: () => 'canonical',
}))
vi.mock('./schemaReadiness', () => ({
  resolveAgentRuntimeSchemaReadiness: mocks.resolveReadiness,
}))
vi.mock('./stepRecovery', () => ({ recoverInterruptedAgentRunSteps: mocks.recoverSteps }))
vi.mock('./WaitRequestRuntime', () => ({ processDueAgentSessionWaits: mocks.processWaits }))
vi.mock('../subprocess/resultDelivery', () => ({
  processDueSubprocessResultDeliveries: mocks.processResults,
}))
vi.mock('../../../coreengine/mailboxPersistencePorts', () => ({
  processDueMailboxDeliveries: mocks.processMailboxDeliveries,
}))
vi.mock('./runtimeEventDualWrite', () => ({ createRuntimeEventDualWriteFanout: vi.fn() }))
vi.mock('./emitRuntimeEvent', () => ({ createRuntimeEventFanoutErrorReporter: vi.fn() }))

import { processAiEmployeeRuntimeReentry } from '../../agentTrigger'

describe('Agent runtime schema readiness wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    {
      reason: 'activation_disabled',
      activationEnabled: false,
      missingRequirements: [],
    },
    {
      reason: 'schema_incomplete',
      activationEnabled: true,
      missingRequirements: ['column:agent_coordination_message.attempt:integer'],
    },
  ] as const)(
    'does not execute P06, P07, P11, mailbox recovery, or normal dispatch when readiness is $reason',
    async ({ reason, activationEnabled, missingRequirements }) => {
      mocks.resolveReadiness.mockResolvedValueOnce({
        activationEnabled,
        schemaReady: false,
        ready: false,
        reason,
        missingRequirements,
      })

      const result = await processAiEmployeeRuntimeReentry({ limit: 1 })

      expect(mocks.resolveReadiness).toHaveBeenCalledOnce()
      expect(mocks.recoverSteps).not.toHaveBeenCalled()
      expect(mocks.processWaits).not.toHaveBeenCalled()
      expect(mocks.processResults).not.toHaveBeenCalled()
      expect(mocks.processMailboxDeliveries).not.toHaveBeenCalled()
      expect(mocks.getQueue).not.toHaveBeenCalled()
      expect(result).toMatchObject({
        schemaReadiness: { reason, ready: false },
        scanned: 0,
        dispatched: 0,
        errors: 0,
        results: [],
        stepRecovery: { scannedRuns: 0 },
        waitSweep: { scanned: 0 },
        resultDeliverySweep: { scanned: 0 },
      })
    }
  )

  it('processes due mailbox deliveries when the canonical schema census is ready', async () => {
    const query: Record<string, unknown> = {}
    // leftJoin: the retired-task wake scan (issue 1961) joins the bound task; the empty result keeps
    // this wiring test on the dispatcher path it pins.
    for (const method of ['select', 'where', 'orderBy', 'limit', 'leftJoin']) {
      query[method] = vi.fn(() => query)
    }
    query.execute = vi.fn(async () => [])
    const db = { selectFrom: vi.fn(() => query) }
    mocks.getDatabase.mockReturnValue(db)
    mocks.resolveReadiness.mockResolvedValueOnce({
      activationEnabled: true,
      schemaReady: true,
      ready: true,
      reason: 'ready',
      missingRequirements: [],
    })
    mocks.recoverSteps.mockResolvedValueOnce({
      scannedRuns: 0,
      recoveredSteps: 0,
      blockedRuns: [],
      asksRaised: 0,
      outcomes: [],
    })
    mocks.processWaits.mockResolvedValueOnce({
      scanned: 0,
      timersResolved: 0,
      dependenciesResolved: 0,
      expired: 0,
      sessionsWoken: 0,
    })
    mocks.processResults.mockResolvedValueOnce({
      scanned: 0,
      leased: 0,
      delivered: 0,
      deliveryBlocked: 0,
      retried: 0,
      deferred: 0,
      waitsResolved: 0,
      sessionsWoken: 0,
      eventsPersisted: 0,
      errors: 0,
    })
    mocks.processMailboxDeliveries.mockResolvedValueOnce({
      scanned: 1,
      leased: 1,
      delivered: 1,
      deliveryBlocked: 0,
      retried: 0,
      errors: 0,
    })

    const result = await processAiEmployeeRuntimeReentry({
      tenantId: '126cfb53-20dc-4526-a2e6-53f80ed377c9',
      limit: 1,
    })

    expect(mocks.processMailboxDeliveries).toHaveBeenCalledOnce()
    expect(mocks.processMailboxDeliveries).toHaveBeenCalledWith(db, {
      tenantId: '126cfb53-20dc-4526-a2e6-53f80ed377c9',
      limit: 1,
    })
    expect(result).toMatchObject({
      schemaReadiness: { ready: true },
      scanned: 0,
      dispatched: 0,
      errors: 0,
      results: [],
    })
  })
})
