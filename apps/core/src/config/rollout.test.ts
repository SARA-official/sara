import { afterEach, describe, expect, test, vi } from 'vitest'

const ORIGINAL_ENV = { ...process.env }

afterEach(() => {
  process.env = { ...ORIGINAL_ENV }
  vi.resetModules()
})

describe('isCoreEngineCanaryEnabled', () => {
  test('returns true when canary control disabled', async () => {
    process.env.CORE_ENGINE_CANARY_ENABLED = 'false'
    const { isCoreEngineCanaryEnabled } = await import('./rollout')
    expect(isCoreEngineCanaryEnabled({ tenantId: 't1', source: 'chat' })).toBe(true)
  })

  test('enforces tenant and source allow lists when enabled', async () => {
    process.env.CORE_ENGINE_CANARY_ENABLED = 'true'
    process.env.CORE_ENGINE_CANARY_TENANT_IDS = 'tenant-a'
    process.env.CORE_ENGINE_CANARY_CHANNELS = 'chat,agent'

    const { isCoreEngineCanaryEnabled } = await import('./rollout')
    expect(isCoreEngineCanaryEnabled({ tenantId: 'tenant-a', source: 'chat' })).toBe(true)
    expect(isCoreEngineCanaryEnabled({ tenantId: 'tenant-a', source: 'ui' })).toBe(false)
    expect(isCoreEngineCanaryEnabled({ tenantId: 'tenant-b', source: 'chat' })).toBe(false)
  })
})
