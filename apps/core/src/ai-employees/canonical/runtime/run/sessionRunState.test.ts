import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../../../config/database'
import { recordStepTiming, timeStepAwait, withStepTimings } from '../stepTimings'
import { updateRunStopState } from './sessionRunState'

const mocks = vi.hoisted(() => ({ writeRunTerminalState: vi.fn(async (_params: unknown) => {}) }))
vi.mock('../../../../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../../../../services/chat/ChatRunStateFence', () => ({ updateAgentSessionForCurrentRun: vi.fn() }))
vi.mock('../SessionWakeInbox', () => ({
  loadOldestPendingSessionWakeCause: vi.fn(), retainPendingSessionWakeCauseInStatePatch: vi.fn(),
}))
vi.mock('../schemaReadiness', () => ({ isAgentRuntimeDurabilityReady: vi.fn(async () => true) }))
vi.mock('../runTerminalGuards', () => mocks)

// Check the caller contract passed to the shared terminal writer; no connection is opened.
const db = new Kysely<Database>({ dialect: {
  createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
  createIntrospector: instance => new PostgresIntrospector(instance),
  createQueryCompiler: () => new PostgresQueryCompiler(),
} })
const terminal = { tenantId: 'tenant-520', db, runId: 'run-520', leaseOwner: 'worker-520', leaseGeneration: 4,
  stopReason: 'chat_message_create', decisionState: 'completed' }

function writtenPatch() {
  return (mocks.writeRunTerminalState.mock.calls[0]![0] as {
    patch: Record<string, unknown>; leaseFence: { owner: string; generation: number }; runtimeTimings: Record<string, number>
  })
}

beforeEach(() => vi.clearAllMocks())

describe('successful run feedback wait diagnostics', () => {
  it.each([0, 2.83])('retains a measured %s ms with the successful terminal write', async value => {
    await withStepTimings({}, async () => {
      recordStepTiming('turn.utility.feedback_wait_ms', value)
      recordStepTiming('unrelated_diagnostic', 99)
      await updateRunStopState(terminal)
    })
    expect(mocks.writeRunTerminalState).toHaveBeenCalledOnce()
    const { patch, leaseFence, runtimeTimings } = writtenPatch()
    expect(patch.error_json).toBeNull()
    expect(patch.stop_reason).toBe('chat_message_create')
    expect(leaseFence).toEqual({ owner: 'worker-520', generation: 4 })
    expect(runtimeTimings['turn.utility.feedback_wait_ms']).toBe(value)
    expect(patch).not.toHaveProperty('tool_scope_snapshot_json') // merged by the common terminal guard
  })

  it('retains the turn measurement when the reply writer has a nested timing scope', async () => {
    await withStepTimings({}, () => timeStepAwait('turn.execution_ms', async () => {
      recordStepTiming('turn.utility.feedback_wait_ms', 0.075)
      await withStepTimings({}, () => updateRunStopState(terminal))
    }))
    expect(writtenPatch().runtimeTimings['turn.utility.feedback_wait_ms']).toBe(0.075)
  })

  it('keeps an unmeasured wait unknown and does not rewrite the run snapshot', async () => {
    await withStepTimings({}, () => updateRunStopState(terminal))
    expect(writtenPatch().patch).not.toHaveProperty('tool_scope_snapshot_json')
    expect(writtenPatch().patch.error_json).toBeNull()
    expect(writtenPatch().runtimeTimings).not.toHaveProperty('turn.utility.feedback_wait_ms')
  })

  it('preserves a real failure receipt while retaining the measured wait', async () => {
    const errorJson = { code: 'PROVIDER_HTTP_ERROR', runtime_timings: { existing: 1 } }
    await withStepTimings({}, async () => {
      recordStepTiming('turn.utility.feedback_wait_ms', 0.075)
      await updateRunStopState({ ...terminal, stopReason: 'failed', decisionState: 'failed', errorJson })
    })
    expect(writtenPatch().patch.error_json).toBe(errorJson)
    expect(writtenPatch().runtimeTimings['turn.utility.feedback_wait_ms']).toBe(0.075)
  })
})
