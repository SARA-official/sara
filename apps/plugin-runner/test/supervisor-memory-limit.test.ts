import { afterEach, describe, expect, it } from 'vitest'

import { RunnerSupervisor } from '../src/supervisor'
import { drainSupervisorTemporaryPaths, fixtureClaim, harness, supervisorConfig } from './helpers'

// OPS-702: proves the memory-ceiling contract survives one level up from `protocol-memory-limit.
// test.ts`, through the supervisor's own commit path (`outcomes.commit`) -- the same relationship
// `supervisor.test.ts` already has to `protocol.test.ts` for the timeout/output-cap faults. A
// fixed protocol-layer classification could still be lost if the supervisor failed to translate
// `crashed` + `PLUGIN_MEMORY_LIMIT` into a committed completion, or failed to release the
// concurrency lease afterwards.

afterEach(async () => {
  await drainSupervisorTemporaryPaths()
})

describe('runner supervisor configuration', () => {
  it('accepts an omitted memory limit and any valid configured value', () => {
    const harnessPorts = { scratch: { allocateEnforced: async () => ({}) as never } } as never
    expect(() => new RunnerSupervisor(supervisorConfig, harnessPorts)).not.toThrow()
    expect(
      () => new RunnerSupervisor({ ...supervisorConfig, memoryLimitMb: 32 }, harnessPorts)
    ).not.toThrow()
    expect(
      () => new RunnerSupervisor({ ...supervisorConfig, memoryLimitMb: 2048 }, harnessPorts)
    ).not.toThrow()
    expect(
      () => new RunnerSupervisor({ ...supervisorConfig, memoryLimitMb: 256 }, harnessPorts)
    ).not.toThrow()
  })

  it('rejects a memory limit outside [32, 2048] or that is not an integer', () => {
    const harnessPorts = { scratch: { allocateEnforced: async () => ({}) as never } } as never
    for (const invalid of [31, 2049, 0, -1, 32.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        () => new RunnerSupervisor({ ...supervisorConfig, memoryLimitMb: invalid }, harnessPorts),
        `memoryLimitMb=${invalid} should be rejected`
      ).toThrow('Runner plugin memory limit configuration is invalid.')
    }
  })
})

describe('supervisor lifecycle: memory ceiling', () => {
  it('bounds a real V8 heap-limit kill to a durable, non-retryable crashed completion and releases the lease', async () => {
    const claim = await fixtureClaim('memory-hog.mjs', { deadlineMs: 15_000 })
    const test = await harness(claim)
    await new RunnerSupervisor({ ...supervisorConfig, memoryLimitMb: 32 }, test.ports).runOnce()
    expect(test.completion()).toMatchObject({
      attemptState: 'crashed',
      error: { code: 'PLUGIN_MEMORY_LIMIT', retryable: false },
      retryableHint: false,
    })
    // Same backpressure guarantee OPS-702 proves for timeout/output-cap: a capacity-limited runner
    // can pick up other work instead of silently holding the slot on a memory-killed child.
    expect(test.released()).toBe(true)
  }, 20_000)

  it('leaves a plugin comfortably under the configured limit unaffected', async () => {
    const claim = await fixtureClaim('success.mjs')
    const test = await harness(claim)
    await new RunnerSupervisor({ ...supervisorConfig, memoryLimitMb: 32 }, test.ports).runOnce()
    expect(test.completion()).toMatchObject({ attemptState: 'succeeded' })
    expect(test.released()).toBe(true)
  })
})
