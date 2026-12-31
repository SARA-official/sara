import { afterEach, expect, it, vi } from 'vitest'
// Use the same entry point as the terminal registration integration tests.
import '../../routes/chat/messages'
import { ChatTurnLifecycleService } from './ChatTurnLifecycleService'
import * as readiness from '../../ai-employees/canonical/runtime/schemaReadiness'
import * as deliveries from '../../ai-employees/canonical/subprocess/resultDelivery'
import * as pending from '../../ai-employees/canonical/subprocess/resultPendingInput'
import * as sessions from '../../db/repositories/agentSession'

afterEach(() => { vi.restoreAllMocks() })

it.each([true, false])('reads both claim rows in one tenant transaction and keeps the owner fence, owned=%s', async owned => {
  const trx = { isTransaction: true }
  const execute = vi.fn(async (work: (tx: typeof trx) => Promise<unknown>) => work(trx))
  const db = { transaction: () => ({ execute }) }
  const service = new ChatTurnLifecycleService(db as never, null, {} as never, null, false)
  vi.spyOn(readiness, 'isAgentRuntimeDurabilityReady').mockResolvedValue(true)
  vi.spyOn(deliveries, 'processDueSubprocessResultDeliveries').mockResolvedValue({} as never)
  const session = vi.spyOn(sessions, 'getAgentSession').mockResolvedValue({
    active_run_id: owned ? 'run' : 'different', lock_status: 'processing', session_version: 7,
  } as never)
  const run = vi.spyOn(sessions, 'getAgentSessionRun').mockResolvedValue({
    lease_owner: 'owner', lease_generation: 3,
  } as never)
  const consume = vi.spyOn(pending, 'consumeSubprocessResultPendingInputs')
    .mockResolvedValue({ outcome: 'none', inputs: [], newlyProcessed: 0 })
  const ids = { tenantId: 'tenant', sessionId: 'session', runId: 'run' }
  const result = await service['deliverDueSubprocessResultsForClaimedRun'](ids)
  expect(execute).toHaveBeenCalledOnce()
  expect(session).toHaveBeenCalledWith({ tenantId: 'tenant', trx }, 'session')
  expect(run).toHaveBeenCalledWith({ tenantId: 'tenant', trx }, 'run')
  if (owned) {
    expect(result).toEqual([])
    expect(consume).toHaveBeenCalledWith({ ...ids, db, runLeaseOwner: 'owner', runLeaseGeneration: 3, expectedSessionVersion: 7 })
  } else {
    expect(result).toBeUndefined()
    expect(consume).not.toHaveBeenCalled()
  }
})
