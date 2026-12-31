import { describe, expect, it } from 'vitest'
import {
  activeProviderDiscoveryCountForTests,
  ProviderDiscoveryBusyError,
  withProviderDiscoverySlot,
} from './ProviderDiscoveryLimiter'

describe('provider discovery concurrency limiter', () => {
  it('limits per tenant while isolating other tenants and releases slots', async () => {
    let release!: () => void
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    const first = withProviderDiscoverySlot('tenant-a', async () => wait)
    const second = withProviderDiscoverySlot('tenant-a', async () => wait)
    expect(activeProviderDiscoveryCountForTests('tenant-a')).toBe(2)
    await expect(
      withProviderDiscoverySlot('tenant-a', async () => undefined)
    ).rejects.toBeInstanceOf(ProviderDiscoveryBusyError)
    await expect(withProviderDiscoverySlot('tenant-b', async () => 'ok')).resolves.toBe('ok')
    release()
    await Promise.all([first, second])
    expect(activeProviderDiscoveryCountForTests('tenant-a')).toBe(0)
  })
})
