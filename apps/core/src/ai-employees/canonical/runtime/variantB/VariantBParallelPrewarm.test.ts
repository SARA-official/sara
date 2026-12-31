import { describe, expect, it } from 'vitest'
import { deferred, flushTasks, loadVariantBFixture, loadVariantBModule, withTimeout } from './variantBTestSupport'

const fixture = loadVariantBFixture('variant-b-parallel-prewarm-20261220.json')

describe('Variant B parallel prewarm / early LLM contract (RED on f7d)', () => {
  it('starts the main LLM request immediately and runs prewarm alongside it', async () => {
    const module = await loadVariantBModule('turnStart')
    expect(typeof module.startVariantBParallelTurn).toBe('function')

    const events: string[] = []
    const mainGate = deferred<{ text: string }>()
    const prewarmGate = deferred<{ state: string; revision: string; digest: string }>()
    const turn = module.startVariantBParallelTurn({
      turnId: fixture.turn_id,
      main: () => {
        events.push('main:started')
        return mainGate.promise
      },
      prewarm: () => {
        events.push('prewarm:started')
        return prewarmGate.promise
      },
    })

    await flushTasks()
    expect(events).toEqual(expect.arrayContaining(['main:started', 'prewarm:started']))

    // Main resolves while prewarm is still pending: it did not wait for the warm-up.
    mainGate.resolve({ text: 'answer-from-main' })
    const mainResult = await withTimeout(turn.main, 1_000, 'main LLM request waited for prewarm')
    expect(JSON.stringify(mainResult)).toContain('answer-from-main')

    prewarmGate.resolve({ state: 'ready', revision: 'rev-42', digest: 'digest-42' })
    const prewarmResult = await turn.prewarm
    expect(prewarmResult).toMatchObject({ state: 'ready', revision: 'rev-42', digest: 'digest-42' })
  })

  it('keeps the main turn running when prewarm fails and exposes the outage explicitly', async () => {
    const module = await loadVariantBModule('turnStart')
    const prewarmGate = deferred<unknown>()
    let prewarmCalled = 0
    const turn = module.startVariantBParallelTurn({
      turnId: fixture.turn_id,
      main: async () => ({ text: 'main-still-runs' }),
      prewarm: () => {
        prewarmCalled += 1
        return prewarmGate.promise
      },
    })

    await flushTasks()
    expect(prewarmCalled).toBe(1)
    const mainResult = await withTimeout(turn.main, 1_000, 'main LLM request did not start independently')
    expect(JSON.stringify(mainResult)).toContain('main-still-runs')

    prewarmGate.resolve({
      state: 'outage',
      error: { code: 'VARIANT_B_OUTAGE', message: 'prewarm store unavailable', visible: true },
    })
    const prewarmResult = await turn.prewarm
    expect(prewarmResult.state).toBe('outage')
    expect(prewarmResult.error).toMatchObject({ visible: true, code: expect.any(String) })
  })
})
