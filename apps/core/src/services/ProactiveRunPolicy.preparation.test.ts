import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ts from 'typescript'
import { proactiveChatPreparationDeadlineAt, startProactivePreparationHeartbeat } from './ProactiveRunPolicy'

const loop = readFileSync(new URL('../ai-employees/canonical/runtime/loop.ts', import.meta.url), 'utf8')

/** Execute the production preparation/lease timer closure, with external persistence doubled.
 * This proves timer wiring, not a model run, chat_message_create, or Demo acceptance. */
async function preparationTimers(binding: object | null) {
  const begin = loop.indexOf('  let leaseFailure:')
  const end = loop.indexOf('  if (preparedProcedureSkills && procedureSkillService)', begin)
  expect(begin).toBeGreaterThan(0)
  expect(end).toBeGreaterThan(begin)
  const renewTimes: number[] = []
  const progressTimes: number[] = []
  const finalize = vi.fn(async (_input: unknown) => {})
  const args = {
    proactiveBinding: binding,
    policy: { proactiveChatPreparationDeadlineAt, startProactivePreparationHeartbeat },
    emitChatWorkingStateEvent: vi.fn(async () => { progressTimes.push(Date.now()) }),
    sourceRuntime: { sourceType: 'chat', sourceEntityId: 'thread' },
    normalizedInput: { chatTurnId: 'turn', tenantId: 'tenant', runtimeDeadlineAt: null },
    run: { id: 'run', session_id: 'session', started_at: new Date(), lease_owner: 'owner', lease_generation: 1, lease_expires_at: new Date(Date.now() + 60_000) },
    sessionBootstrap: { session: { id: 'session' } },
    db: {},
    CanonicalAgentRuntimeDeadlineError: class extends Error {},
    RunLeaseLostError: class extends Error {},
    DatabaseConnectionScope: class { async run(work: () => Promise<unknown>) { return work() }; async close() {} },
    withIdleDatabaseConnectionsReleased: (work: () => Promise<unknown>) => work(),
    isAgentRuntimeDurabilityReady: async () => true,
    RunLeaseService: class { async renew() { renewTimes.push(Date.now()); return { expiresAt: new Date(Date.now() + 60_000) } } },
    AiEmployeeChatRunRecoveryService: class { finalizeChatRun = finalize },
    recordStepTiming: vi.fn(), describeRunFailure: () => ({}), currentStepTimingsSnapshot: () => ({}),
    hashText: (value: string) => value, safeRuntimeFailureName: () => '', safeRuntimeFailureCode: () => '',
  }
  const body = `${loop.slice(begin, end).replace("await import('../../../services/ProactiveRunPolicy')", 'policy')}
    return { completeChatPreparation, stopRuntimeHeartbeat, deadline: chatPreparationDeadlineAt,
      failure: () => preparationFailure, finalized: () => preparationFinalization };
    } catch (error) { throw error }`
  const javascript = ts.transpileModule(`async function test() { ${body} }`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  const execute = new Function(...Object.keys(args), `${javascript}; return test()`)
  const timers = await execute(...Object.values(args))
  return { ...timers, renewTimes, progressTimes, finalize }
}

afterEach(() => { vi.useRealTimers() })

describe('9.15 production preparation timer wiring (local doubles, no Demo)', () => {
  it('allows B preparation to complete at 130 seconds without preparation timeout; lease renews every 20 seconds', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const timer = await preparationTimers({ settings: {} })
    expect(timer.deadline).toBeNull()
    await vi.advanceTimersByTimeAsync(130_000)
    expect(timer.renewTimes).toEqual([20_000, 40_000, 60_000, 80_000, 100_000, 120_000])
    expect(timer.progressTimes).toEqual([15_000, 30_000, 45_000, 60_000, 75_000, 90_000, 105_000, 120_000])
    expect(timer.finalize).not.toHaveBeenCalled()
    expect(timer.failure()).toBeNull()
    expect(() => timer.completeChatPreparation()).not.toThrow()
    timer.stopRuntimeHeartbeat()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('preserves normal chat timeout at 60 seconds during the same 130 second preparation', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const timer = await preparationTimers(null)
    expect(timer.deadline).toBe(60_000)
    await vi.advanceTimersByTimeAsync(61_000)
    await timer.finalized()
    expect(timer.finalize).toHaveBeenCalledOnce()
    expect(timer.finalize).toHaveBeenCalledWith(expect.objectContaining({ reason: 'runtime_timeout' }))
    expect(timer.failure()).toMatchObject({ code: 'CHAT_PREPARATION_TIMEOUT' })
    expect(() => timer.completeChatPreparation()).toThrow()
    expect(vi.getTimerCount()).toBe(0)
  })
})


describe('9.15 preparation heartbeat ownership', () => {
  it('creates no preparation heartbeat for normal Chat', () => {
    vi.useFakeTimers()
    const emit = vi.fn(async () => {})
    expect(startProactivePreparationHeartbeat(null, emit, () => false)).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    expect(emit).not.toHaveBeenCalled()
  })

  it('self-clears after preparation completes and emits no late preparation progress', async () => {
    vi.useFakeTimers()
    let complete = false
    const emit = vi.fn(async () => {})
    startProactivePreparationHeartbeat({}, emit, () => complete)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(emit).toHaveBeenCalledTimes(2)
    complete = true
    await vi.advanceTimersByTimeAsync(30_000)
    expect(emit).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not overlap a pending progress write and resumes after an emission failure', async () => {
    vi.useFakeTimers()
    let reject!: (reason: unknown) => void
    const emit = vi.fn().mockImplementationOnce(() => new Promise((_, failure) => { reject = failure }))
      .mockResolvedValue(undefined)
    let stopped = false
    startProactivePreparationHeartbeat({}, emit, () => stopped)
    await vi.advanceTimersByTimeAsync(45_000)
    expect(emit).toHaveBeenCalledOnce()
    reject(new Error('test-only persistence failure'))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(emit).toHaveBeenCalledTimes(2)
    stopped = true
    await vi.advanceTimersByTimeAsync(15_000)
    expect(vi.getTimerCount()).toBe(0)
    expect(emit).toHaveBeenCalledTimes(2)
  })
})
