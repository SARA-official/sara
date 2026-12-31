import { describe, expect, it } from 'vitest'
import { BrokerRunAbortRegistry } from './BrokerRunAbortRegistry'

describe('BrokerRunAbortRegistry', () => {
  it('aborts an active run and releases its process-local entry', () => {
    const registry = new BrokerRunAbortRegistry()
    const signal = registry.register('run-1')

    expect(registry.isActive('run-1')).toBe(true)
    expect(registry.abort('run-1', 'Stop the provider request.')).toBe(true)
    expect(signal.aborted).toBe(true)
    expect(signal.reason).toBeInstanceOf(Error)
    expect((signal.reason as Error).message).toBe('Stop the provider request.')

    registry.release('run-1')
    expect(registry.isActive('run-1')).toBe(false)
    expect(registry.abort('run-1')).toBe(false)
  })

  it('propagates a parent cancellation without retaining stale listeners', () => {
    const registry = new BrokerRunAbortRegistry()
    const parent = new AbortController()
    const signal = registry.register('run-2', parent.signal)

    parent.abort(new Error('Parent cancelled.'))

    expect(signal.aborted).toBe(true)
    expect((signal.reason as Error).message).toBe('Parent cancelled.')
    registry.release('run-2')
    expect(registry.isActive('run-2')).toBe(false)
  })
})
