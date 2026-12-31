import { describe, expect, it } from 'vitest'

import {
  RunnerServiceLoop,
  type RunnerLoopLogger,
  type RunnerLoopSupervisor,
} from '../../src/service/runner-loop'
import type { RunOnceResult } from '../../src/supervisor'

const logger = (): RunnerLoopLogger & { events: string[] } => {
  const events: string[] = []
  return { events, log: (_level, event) => events.push(event) }
}

const completed = (reason: string | null): RunOnceResult =>
  ({
    status: 'completed',
    dispatchId: 'd',
    attemptId: 'a',
    completion: {
      attemptState: reason === null ? 'succeeded' : 'cancelled',
      cancellationReason: reason,
    },
  }) as unknown as RunOnceResult

/** A supervisor whose attempts run until released or until the shutdown signal cancels them. */
class ScriptedSupervisor implements RunnerLoopSupervisor {
  calls = 0
  maxParallel = 0
  private active = 0
  private readonly releases: Array<() => void> = []

  constructor(private readonly work: number) {}

  async runOnce({ shutdown }: { readonly shutdown?: AbortSignal }): Promise<RunOnceResult> {
    this.calls += 1
    if (this.calls > this.work) return { status: 'idle' }
    this.active += 1
    this.maxParallel = Math.max(this.maxParallel, this.active)
    try {
      const reason = await new Promise<string | null>((resolve) => {
        this.releases.push(() => resolve(null))
        shutdown?.addEventListener('abort', () => resolve('system_shutdown'), { once: true })
      })
      return completed(reason)
    } finally {
      this.active -= 1
    }
  }

  releaseAll(): void {
    for (const release of this.releases.splice(0)) release()
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

describe('runner service loop (TD-046 S3)', () => {
  it('runs at most maxConcurrentInvocations attempts at once', async () => {
    const supervisor = new ScriptedSupervisor(5)
    const log = logger()
    const loop = new RunnerServiceLoop({
      supervisor,
      maxConcurrentInvocations: 2,
      idlePollMs: 10,
      logger: log,
    })
    loop.start()
    await settle()
    expect(loop.inFlight).toBe(2)
    expect(supervisor.maxParallel).toBe(2)
    supervisor.releaseAll()
    await settle()
    supervisor.releaseAll()
    await settle()
    supervisor.releaseAll()
    await settle()
    expect(supervisor.maxParallel).toBe(2)
    const result = await loop.stop({ drainTimeoutMs: 500, cancelGraceMs: 500 })
    expect(result).toEqual({ drained: true, cancelled: false, forced: false })
    expect(log.events.filter((event) => event === 'runner_attempt_committed')).toHaveLength(5)
  })

  it('stops claiming on stop and lets a running attempt finish inside the drain window', async () => {
    const supervisor = new ScriptedSupervisor(1)
    const loop = new RunnerServiceLoop({
      supervisor,
      maxConcurrentInvocations: 1,
      idlePollMs: 10,
      logger: logger(),
    })
    loop.start()
    await settle()
    const stopping = loop.stop({ drainTimeoutMs: 1_000, cancelGraceMs: 500 })
    await settle()
    const callsAtStop = supervisor.calls
    supervisor.releaseAll()
    expect(await stopping).toEqual({ drained: true, cancelled: false, forced: false })
    expect(supervisor.calls).toBe(callsAtStop)
  })

  it('cancels what still runs after the drain window with system_shutdown', async () => {
    const supervisor = new ScriptedSupervisor(1)
    const log = logger()
    const loop = new RunnerServiceLoop({
      supervisor,
      maxConcurrentInvocations: 1,
      idlePollMs: 10,
      logger: log,
    })
    loop.start()
    await settle()
    const result = await loop.stop({ drainTimeoutMs: 50, cancelGraceMs: 500 })
    expect(result).toEqual({ drained: false, cancelled: true, forced: false })
    expect(log.events).toContain('runner_cancelling_for_shutdown')
    expect(log.events).toContain('runner_attempt_committed')
  })

  it('reports forced when an attempt ignores the cancellation', async () => {
    const stuck: RunnerLoopSupervisor = { runOnce: () => new Promise(() => undefined) }
    const loop = new RunnerServiceLoop({
      supervisor: stuck,
      maxConcurrentInvocations: 1,
      idlePollMs: 10,
      logger: logger(),
    })
    loop.start()
    expect(await loop.stop({ drainTimeoutMs: 20, cancelGraceMs: 20 })).toEqual({
      drained: false,
      cancelled: true,
      forced: true,
    })
  })

  it('backs off after a failed pull and logs error names, never messages', async () => {
    let calls = 0
    const failing: RunnerLoopSupervisor = {
      runOnce: async () => {
        calls += 1
        throw Object.assign(new Error('secret-bearing message'), {
          name: 'CoreRpcError',
          status: 503,
        })
      },
    }
    const lines: string[] = []
    const loop = new RunnerServiceLoop({
      supervisor: failing,
      maxConcurrentInvocations: 1,
      idlePollMs: 10,
      errorBackoffMs: 40,
      maxErrorBackoffMs: 40,
      logger: { log: (_level, event, fields) => lines.push(JSON.stringify({ event, ...fields })) },
    })
    loop.start()
    await new Promise((resolve) => setTimeout(resolve, 130))
    await loop.stop({ drainTimeoutMs: 100, cancelGraceMs: 100 })
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(calls).toBeLessThanOrEqual(5)
    expect(lines.join('\n')).toContain('"error":"CoreRpcError"')
    expect(lines.join('\n')).not.toContain('secret-bearing message')
  })

  it('refuses a non-positive concurrency', () => {
    expect(
      () =>
        new RunnerServiceLoop({
          supervisor: new ScriptedSupervisor(0),
          maxConcurrentInvocations: 0,
          idlePollMs: 10,
          logger: logger(),
        })
    ).toThrow(/positive/u)
  })
})
