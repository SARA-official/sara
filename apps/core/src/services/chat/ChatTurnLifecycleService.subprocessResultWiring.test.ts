import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatTurnLifecycleService } from './ChatTurnLifecycleService'

// This file proves ChatTurnLifecycleService.claimRun keeps the canonical result consumer's fully
// validated values for the owning chat loop. Delivery and consumption are mocked so the test covers
// lifecycle wiring/gating, not their separately tested persistence internals.

const isAgentRuntimeDurabilityReady = vi.fn()
vi.mock('../../ai-employees/canonical/runtime/schemaReadiness', () => ({
  isAgentRuntimeDurabilityReady: (...args: unknown[]) => isAgentRuntimeDurabilityReady(...args),
}))

const processDueSubprocessResultDeliveries = vi.fn()
vi.mock('../../ai-employees/canonical/subprocess/resultDelivery', () => ({
  processDueSubprocessResultDeliveries: (...args: unknown[]) =>
    processDueSubprocessResultDeliveries(...args),
}))

const consumeSubprocessResultPendingInputs = vi.fn()
vi.mock('../../ai-employees/canonical/subprocess/resultPendingInput', () => ({
  consumeSubprocessResultPendingInputs: (...args: unknown[]) =>
    consumeSubprocessResultPendingInputs(...args),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const THREAD_ID = '22222222-2222-4222-8222-222222222222'
const USER_MESSAGE_ID = '33333333-3333-4333-8333-333333333333'
const TURN_ID = '44444444-4444-4444-8444-444444444444'
const SESSION_ID = '55555555-5555-4555-8555-555555555555'
const RUN_ID = '66666666-6666-4666-8666-666666666666'
const LEASE_OWNER = '77777777-7777-4777-8777-777777777777'

/**
 * A minimal, stateful fake Kysely handle for `claimRun`'s claim transaction plus the
 * post-commit subprocess-result step. `agent_session` is backed by a single mutable row so a read
 * after the transaction observes the same update the transaction itself made, the way a real
 * database would.
 */
function buildClaimableDb(input: {
  leaseOwner: string | null
  leaseGeneration: number
  turnStatus?: string
  finalMessageId?: string | null
}) {
  const now = new Date('2026-09-19T00:00:00.000Z')
  const turn = {
    id: TURN_ID,
    tenant_id: TENANT_ID,
    thread_id: THREAD_ID,
    user_message_id: USER_MESSAGE_ID,
    requested_by_user_id: null,
    agent_id: '88888888-8888-4888-8888-888888888888',
    agent_loop_version: 'e',
    agent_session_id: null as string | null,
    active_run_id: null as string | null,
    queue_job_id: null,
    final_message_id: input.finalMessageId ?? null,
    status: input.turnStatus ?? ('queued' as string),
    terminal_reason: null,
    cancel_requested_at: null,
    completed_at: null,
    created_at: now,
    updated_at: now,
  }
  let session = {
    id: SESSION_ID,
    active_run_id: null as string | null,
    status: 'idle',
    session_version: 4,
    lock_status: 'idle',
  }
  const run = { lease_owner: input.leaseOwner, lease_generation: input.leaseGeneration }

  const db: any = {
    transaction: () => ({
      execute: async (callback: (trx: unknown) => Promise<unknown>) => callback(db),
    }),
    selectFrom: (table: string) => {
      const builder: any = {
        select: () => builder,
        selectAll: () => builder,
        where: () => builder,
        forUpdate: () => builder,
        forNoKeyUpdate: () => builder,
        executeTakeFirst: async () => {
          if (table === 'chat_turn') return { ...turn }
          if (table === 'agent_session') return { ...session }
          if (table === 'agent_session_run') return { ...run }
          return undefined
        },
      }
      return builder
    },
    updateTable: (table: string) => {
      let patch: Record<string, unknown> = {}
      const builder: any = {
        set: (value: Record<string, unknown>) => {
          patch = value
          return builder
        },
        where: () => builder,
        returningAll: () => builder,
        returning: () => builder,
        execute: async () => {
          if (table === 'agent_session') session = { ...session, ...patch } as typeof session
          return []
        },
        executeTakeFirst: async () => {
          if (table === 'chat_turn') {
            Object.assign(turn, patch)
            return { ...turn }
          }
          if (table === 'agent_session') {
            session = { ...session, ...patch } as typeof session
            return { session_version: session.session_version }
          }
          return { id: 'updated' }
        },
      }
      return builder
    },
  }
  return { db, getSession: () => session }
}

describe('ChatTurnLifecycleService subprocess-result wiring (E09/ACT-04)', () => {
  beforeEach(() => {
    isAgentRuntimeDurabilityReady.mockReset()
    processDueSubprocessResultDeliveries.mockReset()
    consumeSubprocessResultPendingInputs.mockReset()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("negative path: with the readiness gate off (today's default), claiming a chat turn run does not call either subprocess-result function and returns the unchanged claim result", async () => {
    // Today's real default: AGENT_RUNTIME_DURABILITY_ENABLED is set nowhere. Prove the wiring is
    // inert under the *real* gate, not only under a mocked-false stand-in.
    vi.stubEnv('AGENT_RUNTIME_DURABILITY_ENABLED', '')
    isAgentRuntimeDurabilityReady.mockImplementation(
      async (
        opts: Parameters<
          typeof import('../../ai-employees/canonical/runtime/schemaReadiness').isAgentRuntimeDurabilityReady
        >[0]
      ) => {
        const { isAgentRuntimeDurabilityReady: real } = await vi.importActual<
          typeof import('../../ai-employees/canonical/runtime/schemaReadiness')
        >('../../ai-employees/canonical/runtime/schemaReadiness')
        return real(opts)
      }
    )

    const { db } = buildClaimableDb({ leaseOwner: LEASE_OWNER, leaseGeneration: 3 })
    const service = new ChatTurnLifecycleService(db)

    const result = await service.claimRun({
      tenantId: TENANT_ID,
      turnId: TURN_ID,
      sessionId: SESSION_ID,
      runId: RUN_ID,
    })

    expect(result.kind).toBe('claimed')
    expect(result.turn?.status).toBe('running')
    expect(result.turn?.active_run_id).toBe(RUN_ID)
    expect(result.turn?.agent_session_id).toBe(SESSION_ID)
    expect(result).toMatchObject({ sessionVersion: 5 })
    expect(result).not.toHaveProperty('subprocessResultInputs')

    expect(processDueSubprocessResultDeliveries).not.toHaveBeenCalled()
    expect(consumeSubprocessResultPendingInputs).not.toHaveBeenCalled()
  })

  it('positive path: with the readiness gate treated as on, claiming a chat turn run sweeps due subprocess deliveries and consumes pending inputs for the just-claimed run', async () => {
    isAgentRuntimeDurabilityReady.mockResolvedValue(true)
    processDueSubprocessResultDeliveries.mockResolvedValue({
      scanned: 0,
      leased: 0,
      delivered: 0,
      deliveryBlocked: 0,
      retried: 0,
      waitsResolved: 0,
      sessionsWoken: 0,
      eventsPersisted: 0,
      errors: 0,
    })
    const authorizedInput = {
      contextBlockId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      pendingEventId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      subprocessId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      resultId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      terminalStatus: 'completed',
      resultJson: { answer_ref: 'object:answer:1' },
      evidenceRefs: [],
      artifactRefs: [],
      createdRefs: [],
      unresolved: [],
      nextActions: [],
      createdAt: new Date('2026-10-04T00:00:00.000Z'),
    }
    consumeSubprocessResultPendingInputs.mockResolvedValue({
      outcome: 'ready',
      inputs: [authorizedInput],
      newlyProcessed: 0,
    })

    const { db, getSession } = buildClaimableDb({ leaseOwner: LEASE_OWNER, leaseGeneration: 3 })
    const service = new ChatTurnLifecycleService(db)

    const result = await service.claimRun({
      tenantId: TENANT_ID,
      turnId: TURN_ID,
      sessionId: SESSION_ID,
      runId: RUN_ID,
    })

    expect(result).toMatchObject({
      kind: 'claimed',
      sessionVersion: 5,
      subprocessResultInputs: [authorizedInput],
    })

    expect(processDueSubprocessResultDeliveries).toHaveBeenCalledTimes(1)
    expect(processDueSubprocessResultDeliveries).toHaveBeenCalledWith(db, {
      tenantId: TENANT_ID,
    })

    const postClaimSession = getSession()
    expect(postClaimSession.lock_status).toBe('processing')
    expect(postClaimSession.active_run_id).toBe(RUN_ID)

    expect(consumeSubprocessResultPendingInputs).toHaveBeenCalledTimes(1)
    expect(consumeSubprocessResultPendingInputs).toHaveBeenCalledWith({
      db,
      tenantId: TENANT_ID,
      sessionId: SESSION_ID,
      runId: RUN_ID,
      runLeaseOwner: LEASE_OWNER,
      runLeaseGeneration: 3,
      expectedSessionVersion: postClaimSession.session_version,
    })
  })

  it('skips subprocess-result consumption when the run has no lease yet, even with the gate on', async () => {
    isAgentRuntimeDurabilityReady.mockResolvedValue(true)
    processDueSubprocessResultDeliveries.mockResolvedValue({
      scanned: 0,
      leased: 0,
      delivered: 0,
      deliveryBlocked: 0,
      retried: 0,
      waitsResolved: 0,
      sessionsWoken: 0,
      eventsPersisted: 0,
      errors: 0,
    })

    const { db } = buildClaimableDb({ leaseOwner: null, leaseGeneration: 0 })
    const service = new ChatTurnLifecycleService(db)

    const result = await service.claimRun({
      tenantId: TENANT_ID,
      turnId: TURN_ID,
      sessionId: SESSION_ID,
      runId: RUN_ID,
    })

    expect(result.kind).toBe('claimed')
    expect(result).not.toHaveProperty('subprocessResultInputs')
    expect(processDueSubprocessResultDeliveries).toHaveBeenCalledTimes(1)
    expect(consumeSubprocessResultPendingInputs).not.toHaveBeenCalled()
  })

  it('does not attach result inputs when the canonical consumer loses the run fence', async () => {
    isAgentRuntimeDurabilityReady.mockResolvedValue(true)
    processDueSubprocessResultDeliveries.mockResolvedValue({
      scanned: 0,
      leased: 0,
      delivered: 0,
      deliveryBlocked: 0,
      retried: 0,
      waitsResolved: 0,
      sessionsWoken: 0,
      eventsPersisted: 0,
      errors: 0,
    })
    consumeSubprocessResultPendingInputs.mockResolvedValue({ outcome: 'fenced', inputs: [] })

    const { db } = buildClaimableDb({ leaseOwner: LEASE_OWNER, leaseGeneration: 3 })
    const service = new ChatTurnLifecycleService(db)
    const result = await service.claimRun({
      tenantId: TENANT_ID,
      turnId: TURN_ID,
      sessionId: SESSION_ID,
      runId: RUN_ID,
    })

    expect(result.kind).toBe('claimed')
    expect(result).not.toHaveProperty('subprocessResultInputs')
  })

  it('keeps the chat claim successful when result delivery fails after the claim', async () => {
    isAgentRuntimeDurabilityReady.mockResolvedValue(true)
    processDueSubprocessResultDeliveries.mockRejectedValue(new Error('delivery unavailable'))

    const { db } = buildClaimableDb({ leaseOwner: LEASE_OWNER, leaseGeneration: 3 })
    const service = new ChatTurnLifecycleService(db)

    const result = await service.claimRun({
      tenantId: TENANT_ID,
      turnId: TURN_ID,
      sessionId: SESSION_ID,
      runId: RUN_ID,
    })

    expect(result.kind).toBe('claimed')
    expect(result.turn?.active_run_id).toBe(RUN_ID)
    expect(result).not.toHaveProperty('subprocessResultInputs')
    expect(consumeSubprocessResultPendingInputs).not.toHaveBeenCalled()
  })

  it.each(['completed', 'cancelled'])(
    'does not attempt late-result delivery for a terminal %s parent',
    async (turnStatus) => {
      isAgentRuntimeDurabilityReady.mockResolvedValue(true)

      const { db } = buildClaimableDb({
        leaseOwner: LEASE_OWNER,
        leaseGeneration: 3,
        turnStatus,
        finalMessageId: '99999999-9999-4999-8999-999999999999',
      })
      const service = new ChatTurnLifecycleService(db)

      const result = await service.claimRun({
        tenantId: TENANT_ID,
        turnId: TURN_ID,
        sessionId: SESSION_ID,
        runId: RUN_ID,
      })

      expect(result.kind).toBe('terminal')
      expect(result.turn?.final_message_id).toBe('99999999-9999-4999-8999-999999999999')
      expect(processDueSubprocessResultDeliveries).not.toHaveBeenCalled()
      expect(consumeSubprocessResultPendingInputs).not.toHaveBeenCalled()
    }
  )
})
